using FractalMultiverse.Api.Data;
using FractalMultiverse.Api.Domain;
using FractalMultiverse.Api.Trees;
using Microsoft.EntityFrameworkCore;

namespace FractalMultiverse.Api.Generation;

/// <summary>
/// Regenerations below an edited or rerolled node (tests/acceptance/README.md, "Editing and regeneration").
/// The new branch is generated beside the old one: the nodes its jobs save are staged (Node.StagedFor), and no
/// read shows them. Once the last job has saved, the regeneration takes effect in one transaction: the removed
/// nodes go, the staged ones become part of the tree, and after an edit the kept nodes are marked stale. If any
/// job fails, the staged nodes are deleted, the root shows the error, and nothing else has changed.
/// Every method runs in the caller's transaction, which has locked the user's row.
/// </summary>
public static class Regenerations
{
    /// <summary>The tree's nodes as a plan reads them: what every read shows, with depths.</summary>
    public static async Task<List<PlanNode>> PlanNodesAsync(AppDbContext db, Guid treeId, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(db);
        var nodes = await db.Nodes.AsNoTracking().Where(n => n.TreeId == treeId).ToListAsync(ct);
        var depths = TreeService.Depths(nodes);
        return [.. nodes.Select(n => new PlanNode(n.Id, n.ParentId, depths.GetValueOrDefault(n.Id), n.Origin, n.Status, n.Pinned))];
    }

    public static PlanShape ShapeOf(Tree tree)
    {
        ArgumentNullException.ThrowIfNull(tree);
        return new(tree.Breadth, tree.Depth, tree.GenerationMode);
    }

    private sealed record CancelledJob(Guid? RegenerationId);

    /// <summary>
    /// Cancels every queued and running job for the node or a node below it, staged ones included, so a worker
    /// still running one can no longer save it. A regeneration that loses a job this way ends: one rooted at or
    /// below the node is replaced by the caller's, so its staged nodes are deleted and nothing else changes; one
    /// rooted above it fails, and its root shows that it was interrupted.
    /// </summary>
    public static async Task CancelAtOrBelowAsync(AppDbContext db, Guid userId, Guid treeId, Guid nodeId, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(db);
        var cancelled = await db.Database.SqlQuery<CancelledJob>($"""
            WITH RECURSIVE sub AS (
                SELECT "Id" FROM nodes WHERE "Id" = {nodeId} AND "TreeId" = {treeId}
                UNION ALL
                SELECT n."Id" FROM nodes n JOIN sub ON n."ParentId" = sub."Id"
            )
            UPDATE generation_jobs SET "Status" = 'Cancelled', "ClaimToken" = NULL, "LeaseExpiresAt" = NULL
            WHERE "ParentNodeId" IN (SELECT "Id" FROM sub) AND "Status" IN ('Queued', 'Running')
            RETURNING "RegenerationId"
            """).ToListAsync(ct);
        foreach (var id in cancelled.Select(c => c.RegenerationId).OfType<Guid>().Distinct())
        {
            var root = await db.Nodes.AsNoTracking().SingleOrDefaultAsync(n => n.RegenerationId == id, ct);
            if (root is null || await IsAtOrBelowAsync(db, root.Id, nodeId, ct))
            {
                await DiscardAsync(db, userId, id, ct);
                await db.Nodes.Where(n => n.RegenerationId == id)
                    .ExecuteUpdateAsync(s => s.SetProperty(n => n.RegenerationId, (Guid?)null).SetProperty(n => n.RegenerationKind, (RegenerationKind?)null), ct);
            }
            else
            {
                await FailAsync(db, userId, treeId, id, GenerationMessages.Interrupted, ct);
            }
        }
    }

    /// <summary>
    /// Starts the regeneration the plan describes below <paramref name="root"/> (tracked, with its new text and
    /// version already set): one job per refilled node, and the root pending until it takes effect. With nothing
    /// to generate, it takes effect at once. Returns the nodes whose events to send.
    /// </summary>
    public static async Task<List<Guid>> StartAsync(AppDbContext db, Guid userId, Tree tree, Node root, RegenerationPlan plan,
        RegenerationKind kind, DateTimeOffset now, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(db);
        ArgumentNullException.ThrowIfNull(tree);
        ArgumentNullException.ThrowIfNull(root);
        ArgumentNullException.ThrowIfNull(plan);
        root.RegenerationId = null;
        root.RegenerationKind = null;
        if (plan.Refills.Count == 0)
        {
            await db.SaveChangesAsync(ct);
            return await TakeEffectAsync(db, userId, tree, root, kind, null, ct);
        }

        var id = Guid.NewGuid();
        var refilled = plan.Refills.Keys.ToList();
        var versions = await db.Nodes.AsNoTracking()
            .Where(n => n.TreeId == tree.Id && refilled.Contains(n.Id))
            .ToDictionaryAsync(n => n.Id, n => n.Version, ct);
        versions[root.Id] = root.Version;
        foreach (var (nodeId, count) in plan.Refills)
        {
            db.GenerationJobs.Add(new GenerationJob
            {
                Id = Guid.NewGuid(),
                TreeId = tree.Id,
                ParentNodeId = nodeId,
                ParentVersion = versions[nodeId],
                Status = JobStatus.Queued,
                Attempts = 0,
                Levels = plan.Levels[nodeId],
                Count = count,
                RegenerationId = id,
                CreatedAt = now,
            });
        }
        root.RegenerationId = id;
        root.RegenerationKind = kind;
        root.Status = NodeStatus.Pending;
        root.Error = null;
        await db.SaveChangesAsync(ct);
        return [root.Id];
    }

    /// <summary>Takes the regeneration into effect once its last job has saved. Returns the nodes whose events to send.</summary>
    public static async Task<List<Guid>> CompleteAsync(AppDbContext db, Guid userId, Guid treeId, Guid regenerationId, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(db);
        var root = await db.Nodes.SingleOrDefaultAsync(n => n.RegenerationId == regenerationId && n.TreeId == treeId, ct);
        var tree = await db.Trees.AsNoTracking().SingleOrDefaultAsync(t => t.Id == treeId, ct);
        if (root is null || tree is null)
        {
            // Its root went away (deleted): the staged nodes went with it, or have nothing to join.
            await DiscardAsync(db, userId, regenerationId, ct);
            return [];
        }
        var kind = root.RegenerationKind ?? RegenerationKind.Reroll;
        return await TakeEffectAsync(db, userId, tree, root, kind, regenerationId, ct);
    }

    /// <summary>
    /// Ends the regeneration as failed: its other jobs are cancelled, its staged nodes deleted, and its root shows
    /// <paramref name="message"/>, with Retry. The root keeps the regeneration's ID and kind, so Retry runs it again.
    /// </summary>
    public static async Task FailAsync(AppDbContext db, Guid userId, Guid treeId, Guid regenerationId, string message, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(db);
        await db.GenerationJobs
            .Where(j => j.RegenerationId == regenerationId && (j.Status == JobStatus.Queued || j.Status == JobStatus.Running))
            .ExecuteUpdateAsync(s => s.SetProperty(j => j.Status, JobStatus.Cancelled).SetProperty(j => j.ClaimToken, (Guid?)null).SetProperty(j => j.LeaseExpiresAt, (DateTimeOffset?)null), ct);
        await DiscardAsync(db, userId, regenerationId, ct);
        var roots = await db.Nodes
            .Where(n => n.RegenerationId == regenerationId && n.TreeId == treeId && (n.Status == NodeStatus.Pending || n.Status == NodeStatus.Generating))
            .ExecuteUpdateAsync(s => s.SetProperty(n => n.Status, NodeStatus.Error).SetProperty(n => n.Error, message), ct);
        if (roots > 0)
        {
            var rootId = await db.Nodes.Where(n => n.RegenerationId == regenerationId).Select(n => n.Id).SingleAsync(ct);
            await TreeEvents.NotifyAsync(db, treeId, [rootId], ct);
        }
    }

    /// <summary>Whether any of the regeneration's jobs is still queued or running.</summary>
    public static Task<bool> IsRunningAsync(AppDbContext db, Guid regenerationId, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(db);
        return db.GenerationJobs.AnyAsync(j => j.RegenerationId == regenerationId && (j.Status == JobStatus.Queued || j.Status == JobStatus.Running), ct);
    }

    /// <summary>Deletes the regeneration's staged nodes, and takes them off NodeCount.</summary>
    private static async Task DiscardAsync(AppDbContext db, Guid userId, Guid regenerationId, CancellationToken ct)
    {
        var staged = db.Nodes.IgnoreQueryFilters().Where(n => n.StagedFor == regenerationId);
        var count = await staged.CountAsync(ct);
        if (count > 0)
        {
            await staged.ExecuteDeleteAsync(ct);
            await AdjustCountAsync(db, userId, -count, ct);
        }
    }

    private static async Task<List<Guid>> TakeEffectAsync(AppDbContext db, Guid userId, Tree tree, Node root, RegenerationKind kind, Guid? regenerationId, CancellationToken ct)
    {
        var plan = RegenerationPlan.For(await PlanNodesAsync(db, tree.Id, ct), ShapeOf(tree), root.Id);
        var all = db.Nodes.IgnoreQueryFilters().Where(n => n.TreeId == tree.Id);
        if (plan.Removed.Count > 0)
        {
            var removed = plan.Removed.ToList();
            var before = await all.CountAsync(ct);
            await db.Nodes.Where(n => n.TreeId == tree.Id && removed.Contains(n.Id)).ExecuteDeleteAsync(ct);
            await AdjustCountAsync(db, userId, (await all.CountAsync(ct)) - before, ct);
        }

        var added = new List<Guid>();
        if (regenerationId is { } id)
        {
            added = await all.Where(n => n.StagedFor == id).Select(n => n.Id).ToListAsync(ct);
            await all.Where(n => n.StagedFor == id).ExecuteUpdateAsync(s => s.SetProperty(n => n.StagedFor, (Guid?)null), ct);
        }
        var keptIds = plan.Kept.ToList();
        if (keptIds.Count > 0)
        {
            var kept = db.Nodes.Where(n => keptIds.Contains(n.Id));
            if (kind == RegenerationKind.Edit)
            {
                await kept.ExecuteUpdateAsync(s => s.SetProperty(n => n.Stale, true), ct);
            }
            // A kept node whose children were being generated (the jobs were cancelled when the regeneration
            // started) or had failed has its children now: the regeneration refilled it, or it was full already.
            await kept.Where(n => n.Status != NodeStatus.Ready
                    && !db.GenerationJobs.Any(j => j.ParentNodeId == n.Id && (j.Status == JobStatus.Queued || j.Status == JobStatus.Running)))
                .ExecuteUpdateAsync(s => s.SetProperty(n => n.Status, NodeStatus.Ready).SetProperty(n => n.Error, (string?)null), ct);
            // Regenerations of kept nodes that failed earlier are done with: this one refilled them.
            await kept.Where(n => n.RegenerationId != null)
                .ExecuteUpdateAsync(s => s.SetProperty(n => n.RegenerationId, (Guid?)null).SetProperty(n => n.RegenerationKind, (RegenerationKind?)null), ct);
        }
        if (regenerationId is not null)
        {
            root.Status = NodeStatus.Ready;
            root.Error = null;
        }
        root.RegenerationId = null;
        root.RegenerationKind = null;
        await db.SaveChangesAsync(ct);
        return [root.Id, .. keptIds, .. added];
    }

    private static async Task<bool> IsAtOrBelowAsync(AppDbContext db, Guid nodeId, Guid ancestorId, CancellationToken ct)
    {
        var rows = await db.Database.SqlQuery<Guid>($"""
            WITH RECURSIVE up AS (
                SELECT "Id", "ParentId" FROM nodes WHERE "Id" = {nodeId}
                UNION ALL
                SELECT n."Id", n."ParentId" FROM nodes n JOIN up ON n."Id" = up."ParentId"
            )
            SELECT "Id" AS "Value" FROM up WHERE "Id" = {ancestorId}
            """).ToListAsync(ct);
        return rows.Count > 0;
    }

    private static Task<int> AdjustCountAsync(AppDbContext db, Guid userId, int delta, CancellationToken ct) =>
        db.Database.ExecuteSqlInterpolatedAsync($"""UPDATE users SET "NodeCount" = "NodeCount" + {delta} WHERE "Id" = {userId}""", ct);
}
