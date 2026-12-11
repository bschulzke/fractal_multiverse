using FractalMultiverse.Api.Data;
using FractalMultiverse.Api.Domain;
using Microsoft.EntityFrameworkCore;

namespace FractalMultiverse.Api.Generation;

/// <summary>A job the worker holds: its claim token proves it, and only the holder can save or fail it.</summary>
public sealed record ClaimedJob(Guid Id, Guid TreeId, Guid ParentNodeId, int ParentVersion, int Attempts, int Levels, Guid UserId, Guid Token,
    Guid? RegenerationId = null, int? Count = null);

/// <summary>What a job's call needs: the prompt context, the tree's model family and the owner's encrypted key.</summary>
public sealed record JobInput(GenerationContext Context, ModelFamily Family, string EncryptedKey);

/// <summary>How a save ended.</summary>
public enum SaveOutcome
{
    Saved,
    /// <summary>The job is no longer this worker's (cancelled, or abandoned and taken back): the result is discarded.</summary>
    Lost,
    /// <summary>The parent changed or went away since the job was queued: the result is discarded and the job fails.</summary>
    Stale,
}

/// <summary>
/// The generation_jobs queue (tests/acceptance/README.md, "Jobs"). Every method runs in its own short
/// transaction. A job is claimed with FOR UPDATE SKIP LOCKED, oldest first, and only for users with fewer
/// than <see cref="MaxRunningPerUser"/> jobs running. A running job holds a lease that its worker renews;
/// once the lease runs out (the app died), <see cref="SweepAbandonedAsync"/> puts the job back in the queue,
/// or fails it if it has used its calls.
/// </summary>
public sealed class JobStore(IServiceScopeFactory scopes, TimeProvider clock)
{
    public const int MaxRunningPerUser = 4;
    public const int MaxCallsPerJob = 2;
    public static readonly TimeSpan Lease = TimeSpan.FromSeconds(20);

    /// <summary>Serializes claims, so the per-user count of running jobs is read and raised by one claimer at a time.</summary>
    private const long ClaimLockId = 0x4672_6163_4A6F_6273; // "FracJobs"

    private sealed record ClaimRow(Guid Id, Guid TreeId, Guid ParentNodeId, int ParentVersion, int Attempts, int Levels, Guid UserId, Guid? RegenerationId, int? Count);

    public async Task<ClaimedJob?> ClaimAsync(CancellationToken ct)
    {
        await using var scope = scopes.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        await using var tx = await db.Database.BeginTransactionAsync(ct);
        await db.Database.ExecuteSqlInterpolatedAsync($"SELECT pg_advisory_xact_lock({ClaimLockId})", ct);
        var token = Guid.NewGuid();
        var leaseSeconds = Lease.TotalSeconds;
        var rows = await db.Database.SqlQuery<ClaimRow>($"""
            WITH pick AS (
                SELECT j."Id" FROM generation_jobs j JOIN trees t ON t."Id" = j."TreeId"
                WHERE j."Status" = 'Queued'
                  AND (SELECT count(*) FROM generation_jobs r JOIN trees rt ON rt."Id" = r."TreeId"
                       WHERE r."Status" = 'Running' AND rt."UserId" = t."UserId") < {MaxRunningPerUser}
                ORDER BY j."CreatedAt", j."Id"
                LIMIT 1
                FOR UPDATE OF j SKIP LOCKED
            )
            UPDATE generation_jobs g
            SET "Status" = 'Running', "ClaimToken" = {token}, "LeaseExpiresAt" = now() + make_interval(secs => {leaseSeconds})
            FROM pick, trees t
            WHERE g."Id" = pick."Id" AND t."Id" = g."TreeId"
            RETURNING g."Id", g."TreeId", g."ParentNodeId", g."ParentVersion", g."Attempts", g."Levels", t."UserId", g."RegenerationId", g."Count"
            """).ToListAsync(ct);
        if (rows.Count == 0)
        {
            await tx.CommitAsync(ct);
            return null;
        }
        var row = rows[0];
        if (await SetParentStatusAsync(db, row.ParentNodeId, row.RegenerationId, NodeStatus.Generating, null, [NodeStatus.Pending], ct) > 0)
        {
            await TreeEvents.NotifyAsync(db, row.TreeId, [row.ParentNodeId], ct);
        }
        await tx.CommitAsync(ct);
        return new ClaimedJob(row.Id, row.TreeId, row.ParentNodeId, row.ParentVersion, row.Attempts, row.Levels, row.UserId, token, row.RegenerationId, row.Count);
    }

    /// <summary>
    /// Counts a call before it is made: Attempts + 1, if the job is still this worker's and has a call left.
    /// Returns the new count, or null if the call must not be made.
    /// </summary>
    public async Task<int?> BeginAttemptAsync(ClaimedJob job, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(job);
        await using var scope = scopes.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var leaseSeconds = Lease.TotalSeconds;
        var rows = await db.Database.SqlQuery<int>($"""
            UPDATE generation_jobs
            SET "Attempts" = "Attempts" + 1, "LeaseExpiresAt" = now() + make_interval(secs => {leaseSeconds})
            WHERE "Id" = {job.Id} AND "Status" = 'Running' AND "ClaimToken" = {job.Token} AND "Attempts" < {MaxCallsPerJob}
            RETURNING "Attempts" AS "Value"
            """).ToListAsync(ct);
        return rows.Count == 1 ? rows[0] : null;
    }

    /// <summary>Renews the lease. False if the job is no longer this worker's (cancelled or taken back).</summary>
    public async Task<bool> RenewAsync(ClaimedJob job, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(job);
        await using var scope = scopes.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var leaseSeconds = Lease.TotalSeconds;
        return await db.Database.ExecuteSqlInterpolatedAsync($"""
            UPDATE generation_jobs SET "LeaseExpiresAt" = now() + make_interval(secs => {leaseSeconds})
            WHERE "Id" = {job.Id} AND "Status" = 'Running' AND "ClaimToken" = {job.Token}
            """, ct) == 1;
    }

    /// <summary>The prompt context for the job, or null if its parent changed or went away since it was queued.</summary>
    public async Task<JobInput?> LoadInputAsync(ClaimedJob job, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(job);
        await using var scope = scopes.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var tree = await db.Trees.AsNoTracking().SingleOrDefaultAsync(t => t.Id == job.TreeId, ct);
        var key = await db.ApiKeys.AsNoTracking().Where(k => k.UserId == job.UserId).Select(k => k.EncryptedKey).SingleOrDefaultAsync(ct);
        if (tree is null || key is null)
        {
            return null;
        }
        var nodes = await db.Nodes.AsNoTracking().Where(n => n.TreeId == job.TreeId).ToListAsync(ct);
        if (job.RegenerationId is { } regeneration)
        {
            // The tree as it will be once the regeneration takes effect: without the nodes it removes, and
            // with the nodes it has generated so far.
            if (nodes.SingleOrDefault(n => n.RegenerationId == regeneration) is not { } root)
            {
                return null;
            }
            var depths = Trees.TreeService.Depths(nodes);
            var plan = RegenerationPlan.For(
                [.. nodes.Select(n => new PlanNode(n.Id, n.ParentId, depths.GetValueOrDefault(n.Id), n.Origin, n.Status, n.Pinned))],
                Regenerations.ShapeOf(tree), root.Id);
            var staged = await db.Nodes.IgnoreQueryFilters().AsNoTracking().Where(n => n.StagedFor == regeneration).ToListAsync(ct);
            nodes = [.. nodes.Where(n => !plan.Removed.Contains(n.Id)), .. staged];
        }
        var context = BuildContext(tree, nodes, job.ParentNodeId, job.ParentVersion, job.Count);
        return context is null ? null : new JobInput(context, tree.Model, key);
    }

    /// <summary>The context for generating the parent's children, from the tree's nodes; null if the parent isn't there at that version.</summary>
    public static GenerationContext? BuildContext(Tree tree, IReadOnlyCollection<Node> nodes, Guid parentId, int parentVersion, int? count = null)
    {
        ArgumentNullException.ThrowIfNull(tree);
        ArgumentNullException.ThrowIfNull(nodes);
        var byId = nodes.ToDictionary(n => n.Id);
        if (!byId.TryGetValue(parentId, out var parent) || parent.Version != parentVersion)
        {
            return null;
        }
        var seed = nodes.SingleOrDefault(n => n.ParentId is null);
        if (seed is null)
        {
            return null;
        }
        // The parent and its ancestors below the seed, oldest first.
        var branch = new List<PromptNode>();
        for (var node = parent; node.ParentId is { } up;)
        {
            // A parent outside the tree, or a loop, breaks the branch.
            if (branch.Count == nodes.Count || !byId.TryGetValue(up, out var next))
            {
                return null;
            }
            branch.Add(new PromptNode(node.Title, node.Summary, node.Divergence));
            node = next;
        }
        branch.Reverse();
        var children = nodes.Where(n => n.ParentId == parentId)
            .OrderBy(n => n.SortOrder)
            .Select(n => new PromptNode(n.Title, n.Summary, n.Divergence))
            .ToList();
        return new GenerationContext(
            seed.Title, seed.Summary, tree.TimeMode, tree.TimeStep, tree.MinJump, tree.MaxJump, tree.Tone,
            branch, children, count ?? tree.Breadth);
    }

    /// <summary>
    /// Saves the call's children in one transaction with the NodeCount change, the job's end, the child jobs
    /// (when the job generates more than one level) and the parent's status. All or nothing.
    /// </summary>
    public async Task<SaveOutcome> SaveAsync(ClaimedJob job, IReadOnlyList<GeneratedChild> children, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(job);
        ArgumentNullException.ThrowIfNull(children);
        await using var scope = scopes.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        await using var tx = await db.Database.BeginTransactionAsync(ct);
        // The user's row first, as every node write does, so starts and saves see each other's counts.
        await db.Database.ExecuteSqlInterpolatedAsync($"""SELECT 1 FROM users WHERE "Id" = {job.UserId} FOR UPDATE""", ct);
        if (!await LockOwnJobAsync(db, job, ct))
        {
            return SaveOutcome.Lost;
        }
        // A regeneration's job may be for a node it generated itself, which no read shows yet.
        var parent = await db.Nodes.IgnoreQueryFilters().SingleOrDefaultAsync(n => n.Id == job.ParentNodeId && n.TreeId == job.TreeId, ct);
        var counted = parent is not null && parent.Version == job.ParentVersion
            && await db.Database.ExecuteSqlInterpolatedAsync($"""
                UPDATE users SET "NodeCount" = "NodeCount" + {children.Count}
                WHERE "Id" = {job.UserId} AND "NodeCount" + {children.Count} <= {Limits.NodesPerUser}
                """, ct) == 1;
        if (!counted)
        {
            await EndJobAsync(db, job.Id, JobStatus.Failed, "the parent changed or the node cap was reached before the save", ct);
            if (job.RegenerationId is { } failed)
            {
                await Regenerations.FailAsync(db, job.UserId, job.TreeId, failed, GenerationMessages.Failed, ct);
            }
            else if (parent is not null)
            {
                await SetNodeStatusAsync(db, parent.Id, NodeStatus.Error, GenerationMessages.Failed, [NodeStatus.Pending, NodeStatus.Generating], ct);
                await TreeEvents.NotifyAsync(db, job.TreeId, [parent.Id], ct);
            }
            await tx.CommitAsync(ct);
            return SaveOutcome.Stale;
        }

        var now = clock.GetUtcNow();
        var lastSibling = await db.Nodes.IgnoreQueryFilters().Where(n => n.ParentId == parent!.Id).MaxAsync(n => (int?)n.SortOrder, ct) ?? -1;
        var moreLevels = job.Levels > 1;
        var added = children.Select((c, i) => new Node
        {
            Id = Guid.NewGuid(),
            TreeId = job.TreeId,
            ParentId = parent!.Id,
            Title = c.Title,
            Summary = c.Summary,
            TimeLabel = c.TimeLabel,
            TimeOffset = c.TimeOffset,
            Divergence = c.Divergence,
            Origin = NodeOrigin.Generated,
            Status = moreLevels ? NodeStatus.Pending : NodeStatus.Ready,
            Pinned = false,
            Version = 1,
            SortOrder = lastSibling + 1 + i,
            CreatedAt = now,
            StagedFor = job.RegenerationId,
        }).ToList();
        db.Nodes.AddRange(added);
        if (moreLevels)
        {
            db.GenerationJobs.AddRange(added.Select(n => new GenerationJob
            {
                Id = Guid.NewGuid(),
                TreeId = job.TreeId,
                ParentNodeId = n.Id,
                ParentVersion = n.Version,
                Status = JobStatus.Queued,
                Attempts = 0,
                Levels = job.Levels - 1,
                RegenerationId = job.RegenerationId,
                CreatedAt = now,
            }));
        }
        if (job.RegenerationId is { } regeneration)
        {
            // Nothing the tree shows changes until the whole regeneration is done: only a staged parent is ready now.
            if (parent!.StagedFor is not null)
            {
                parent.Status = NodeStatus.Ready;
            }
            await db.SaveChangesAsync(ct);
            await EndJobAsync(db, job.Id, JobStatus.Done, null, ct);
            if (!await Regenerations.IsRunningAsync(db, regeneration, ct))
            {
                var changed = await Regenerations.CompleteAsync(db, job.UserId, job.TreeId, regeneration, ct);
                await db.Trees.Where(t => t.Id == job.TreeId).ExecuteUpdateAsync(s => s.SetProperty(t => t.UpdatedAt, now), ct);
                await TreeEvents.NotifyAsync(db, job.TreeId, changed, ct);
            }
            await tx.CommitAsync(ct);
            return SaveOutcome.Saved;
        }
        parent!.Status = NodeStatus.Ready;
        parent.Error = null;
        await db.SaveChangesAsync(ct);
        await EndJobAsync(db, job.Id, JobStatus.Done, null, ct);
        await db.Trees.Where(t => t.Id == job.TreeId).ExecuteUpdateAsync(s => s.SetProperty(t => t.UpdatedAt, now), ct);
        await TreeEvents.NotifyAsync(db, job.TreeId, [parent.Id, .. added.Select(n => n.Id)], ct);
        await tx.CommitAsync(ct);
        return SaveOutcome.Saved;
    }

    /// <summary>
    /// Ends the job as Failed and shows <paramref name="message"/> on its parent. <paramref name="reason"/> is
    /// stored in generation_jobs."Error": a status or problem, never a response body or a key.
    /// False if the job was no longer this worker's.
    /// </summary>
    public async Task<bool> FailAsync(ClaimedJob job, string reason, string message, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(job);
        await using var scope = scopes.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        await using var tx = await db.Database.BeginTransactionAsync(ct);
        // The user's row first, as every node write does (a failed regeneration takes its staged nodes off NodeCount).
        await db.Database.ExecuteSqlInterpolatedAsync($"""SELECT 1 FROM users WHERE "Id" = {job.UserId} FOR UPDATE""", ct);
        if (!await LockOwnJobAsync(db, job, ct))
        {
            return false;
        }
        await EndJobAsync(db, job.Id, JobStatus.Failed, reason, ct);
        if (job.RegenerationId is { } regeneration)
        {
            await Regenerations.FailAsync(db, job.UserId, job.TreeId, regeneration, message, ct);
        }
        else
        {
            await SetNodeStatusAsync(db, job.ParentNodeId, NodeStatus.Error, message, [NodeStatus.Pending, NodeStatus.Generating], ct);
            await TreeEvents.NotifyAsync(db, job.TreeId, [job.ParentNodeId], ct);
        }
        await tx.CommitAsync(ct);
        return true;
    }

    private sealed record AbandonedRow(Guid TreeId, Guid ParentNodeId, string Status, Guid? RegenerationId, Guid UserId);

    /// <summary>
    /// Running jobs whose lease ran out belong to no worker. Each goes back in the queue if it has a call left,
    /// or fails (its parent shows an error, with retry). Returns how many were found.
    /// </summary>
    public async Task<int> SweepAbandonedAsync(CancellationToken ct)
    {
        await using var scope = scopes.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        await using var tx = await db.Database.BeginTransactionAsync(ct);
        var rows = await db.Database.SqlQuery<AbandonedRow>($"""
            UPDATE generation_jobs g
            SET "Status" = CASE WHEN g."Attempts" < {MaxCallsPerJob} THEN 'Queued' ELSE 'Failed' END,
                "Error" = CASE WHEN g."Attempts" < {MaxCallsPerJob} THEN g."Error" ELSE 'abandoned: the worker stopped' END,
                "ClaimToken" = NULL, "LeaseExpiresAt" = NULL
            FROM trees t
            WHERE t."Id" = g."TreeId" AND g."Status" = 'Running' AND coalesce(g."LeaseExpiresAt", '-infinity') < now()
            RETURNING g."TreeId", g."ParentNodeId", g."Status", g."RegenerationId", t."UserId"
            """).ToListAsync(ct);
        foreach (var row in rows)
        {
            var requeued = row.Status == nameof(JobStatus.Queued);
            if (!requeued && row.RegenerationId is { } regeneration)
            {
                await Regenerations.FailAsync(db, row.UserId, row.TreeId, regeneration, GenerationMessages.Interrupted, ct);
                continue;
            }
            if (await SetParentStatusAsync(db, row.ParentNodeId, row.RegenerationId,
                requeued ? NodeStatus.Pending : NodeStatus.Error,
                requeued ? null : GenerationMessages.Interrupted,
                [NodeStatus.Pending, NodeStatus.Generating], ct) > 0)
            {
                await TreeEvents.NotifyAsync(db, row.TreeId, [row.ParentNodeId], ct);
            }
        }
        await tx.CommitAsync(ct);
        return rows.Count;
    }

    private sealed record CancelledRow(Guid TreeId, Guid ParentNodeId, Guid? RegenerationId);

    /// <summary>
    /// Cancels every queued and running job of the user, in the caller's transaction, and shows why on their
    /// parents. A worker still holding one of them can no longer save or fail it, or start another call.
    /// </summary>
    public static async Task CancelUserJobsAsync(AppDbContext db, Guid userId, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(db);
        var rows = await db.Database.SqlQuery<CancelledRow>($"""
            UPDATE generation_jobs j
            SET "Status" = 'Cancelled', "ClaimToken" = NULL, "LeaseExpiresAt" = NULL
            FROM trees t
            WHERE t."Id" = j."TreeId" AND t."UserId" = {userId} AND j."Status" IN ('Queued', 'Running')
            RETURNING j."TreeId", j."ParentNodeId", j."RegenerationId"
            """).ToListAsync(ct);
        foreach (var (treeId, regeneration) in rows.Where(r => r.RegenerationId is not null).Select(r => (r.TreeId, r.RegenerationId!.Value)).Distinct())
        {
            await Regenerations.FailAsync(db, userId, treeId, regeneration, GenerationMessages.KeyDeleted, ct);
        }
        foreach (var row in rows.Where(r => r.RegenerationId is null))
        {
            await SetNodeStatusAsync(db, row.ParentNodeId, NodeStatus.Error, GenerationMessages.KeyDeleted, [NodeStatus.Pending, NodeStatus.Generating], ct);
            await TreeEvents.NotifyAsync(db, row.TreeId, [row.ParentNodeId], ct);
        }
    }

    /// <summary>Locks the job if it is still running under this worker's claim.</summary>
    private static async Task<bool> LockOwnJobAsync(AppDbContext db, ClaimedJob job, CancellationToken ct)
    {
        var rows = await db.Database.SqlQuery<Guid>($"""
            SELECT "Id" AS "Value" FROM generation_jobs
            WHERE "Id" = {job.Id} AND "Status" = 'Running' AND "ClaimToken" = {job.Token}
            FOR UPDATE
            """).ToListAsync(ct);
        return rows.Count == 1;
    }

    private static Task<int> EndJobAsync(AppDbContext db, Guid jobId, JobStatus status, string? reason, CancellationToken ct)
    {
        var name = status.ToString();
        return db.Database.ExecuteSqlInterpolatedAsync($"""
            UPDATE generation_jobs SET "Status" = {name}, "Error" = {reason}, "ClaimToken" = NULL, "LeaseExpiresAt" = NULL
            WHERE "Id" = {jobId}
            """, ct);
    }

    /// <summary>
    /// Sets the status of a job's parent, as <see cref="SetNodeStatusAsync"/> does. For a regeneration's job, only if the
    /// parent is the regeneration's root or a node it generated: the nodes it keeps show no change until it is done.
    /// </summary>
    private static Task<int> SetParentStatusAsync(AppDbContext db, Guid nodeId, Guid? regenerationId, NodeStatus status, string? error, NodeStatus[] from, CancellationToken ct) =>
        regenerationId is null
            ? SetNodeStatusAsync(db, nodeId, status, error, from, ct)
            : db.Nodes.IgnoreQueryFilters()
                .Where(n => n.Id == nodeId && from.Contains(n.Status) && (n.StagedFor != null || n.RegenerationId == regenerationId))
                .ExecuteUpdateAsync(s => s.SetProperty(n => n.Status, status).SetProperty(n => n.Error, error), ct);

    /// <summary>Sets a node's status and message, if its status is one of <paramref name="from"/>.</summary>
    private static Task<int> SetNodeStatusAsync(AppDbContext db, Guid nodeId, NodeStatus status, string? error, NodeStatus[] from, CancellationToken ct) =>
        db.Nodes.Where(n => n.Id == nodeId && from.Contains(n.Status))
            .ExecuteUpdateAsync(s => s.SetProperty(n => n.Status, status).SetProperty(n => n.Error, error), ct);
}
