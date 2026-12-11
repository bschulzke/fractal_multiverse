using FractalMultiverse.Api.Data;
using FractalMultiverse.Api.Domain;
using FractalMultiverse.Api.Trees;
using Microsoft.EntityFrameworkCore;

namespace FractalMultiverse.Api.Generation;

/// <summary>What a start, expand or retry would add: the 202 body.</summary>
public sealed record Projection(long ProjectedNodes, long ProjectedCalls);

public enum GenerationOutcome
{
    Accepted,
    NotFound,
    NoKey,
    OverCap,
    /// <summary>The node is already at the tree's depth (400).</summary>
    TooDeep,
    /// <summary>Refused in the tree's or node's current state (409, with a message).</summary>
    Conflict,
}

public sealed record GenerationResult(
    GenerationOutcome Outcome,
    Projection? Projection = null,
    string? Message = null,
    int Requested = 0,
    int Remaining = 0,
    int Depth = 0);

/// <summary>
/// Starts, expands and retries generation (tests/acceptance/README.md, "Generation"). Each runs in one
/// transaction that first locks the user's row, like every node write (see <see cref="TreeService"/>). So
/// the quota check counts every other start and every save, and simultaneous requests at the boundary let
/// exactly one through. A refused request writes nothing.
/// </summary>
public sealed class GenerationService(AppDbContext db, TimeProvider clock, GenerationSignal signal)
{
    public const int MaxIdempotencyKeyLength = 100;

    public const string AlreadyGenerating = "This tree is already being generated.";
    public const string AlreadyGenerated = "This tree has already been generated. Expand or retry its nodes instead.";
    public const string FullModeExpand = "Only nodes of lazy trees can be expanded; this tree is generated in full.";
    public const string HasChildren = "This node already has generated children.";
    public const string NotReady = "This node is still being generated. Wait for it to finish.";
    public const string NotFailed = "Only a node whose generation failed can be retried.";

    public async Task<GenerationResult> StartAsync(Guid userId, Guid treeId, string? idempotencyKey, CancellationToken ct)
    {
        if (!await db.ApiKeys.AnyAsync(k => k.UserId == userId, ct))
        {
            return new(GenerationOutcome.NoKey);
        }
        await using var tx = await db.Database.BeginTransactionAsync(ct);
        if (await LockUserAsync(userId, ct) is not { } count)
        {
            return new(GenerationOutcome.NotFound);
        }
        var tree = await db.Trees.SingleOrDefaultAsync(t => t.Id == treeId && t.UserId == userId, ct);
        if (tree is null)
        {
            return new(GenerationOutcome.NotFound);
        }
        var (nodes, calls) = TreeSize.FirstStep(tree.Breadth, tree.Depth, tree.GenerationMode);
        var projection = new Projection(nodes, calls);
        if (idempotencyKey is not null && idempotencyKey == tree.GenerationKey)
        {
            // A repeat of an accepted start: the same answer, and nothing new.
            return new(GenerationOutcome.Accepted, projection);
        }
        if (await db.GenerationJobs.AnyAsync(j => j.TreeId == treeId && (j.Status == JobStatus.Queued || j.Status == JobStatus.Running), ct))
        {
            return new(GenerationOutcome.Conflict, Message: AlreadyGenerating);
        }
        // Edited nodes were generated too (RegenerationPlan.CountsTowardBreadth); only custom nodes don't count.
        if (await db.Nodes.AnyAsync(n => n.TreeId == treeId && n.Origin != NodeOrigin.Custom, ct))
        {
            return new(GenerationOutcome.Conflict, Message: AlreadyGenerated);
        }
        var seed = await db.Nodes.SingleAsync(n => n.TreeId == treeId && n.ParentId == null, ct);
        var levels = tree.GenerationMode == GenerationMode.Lazy ? Math.Min(2, tree.Depth) : tree.Depth;
        if (await QuotaRefusalAsync(userId, count, projection, ct) is { } refusal)
        {
            return refusal;
        }
        tree.GenerationKey = idempotencyKey;
        return await QueueAsync(tree, seed, levels, projection, tx, ct);
    }

    public async Task<GenerationResult> ExpandAsync(Guid userId, Guid treeId, Guid nodeId, CancellationToken ct)
    {
        if (!await db.ApiKeys.AnyAsync(k => k.UserId == userId, ct))
        {
            return new(GenerationOutcome.NoKey);
        }
        await using var tx = await db.Database.BeginTransactionAsync(ct);
        if (await LockUserAsync(userId, ct) is not { } count
            || await FindAsync(userId, treeId, nodeId, ct) is not ({ } tree, { } node))
        {
            return new(GenerationOutcome.NotFound);
        }
        if (tree.GenerationMode != GenerationMode.Lazy)
        {
            return new(GenerationOutcome.Conflict, Message: FullModeExpand);
        }
        var depth = await DepthOfAsync(node.Id, ct);
        if (depth >= tree.Depth)
        {
            return new(GenerationOutcome.TooDeep, Depth: tree.Depth);
        }
        // A generated child that was later edited still fills the breadth, so it counts here too.
        if (await db.Nodes.AnyAsync(n => n.ParentId == node.Id && n.Origin != NodeOrigin.Custom, ct))
        {
            return new(GenerationOutcome.Conflict, Message: HasChildren);
        }
        if (node.Status != NodeStatus.Ready)
        {
            return new(GenerationOutcome.Conflict, Message: node.Status == NodeStatus.Error ? NotFailedToExpand : NotReady);
        }
        var projection = new Projection(tree.Breadth, 1);
        if (await QuotaRefusalAsync(userId, count, projection, ct) is { } refusal)
        {
            return refusal;
        }
        return await QueueAsync(tree, node, 1, projection, tx, ct);
    }

    public const string NotFailedToExpand = "This node's generation failed. Retry it instead.";

    public async Task<GenerationResult> RetryAsync(Guid userId, Guid treeId, Guid nodeId, CancellationToken ct)
    {
        if (!await db.ApiKeys.AnyAsync(k => k.UserId == userId, ct))
        {
            return new(GenerationOutcome.NoKey);
        }
        await using var tx = await db.Database.BeginTransactionAsync(ct);
        if (await LockUserAsync(userId, ct) is not { } count
            || await FindAsync(userId, treeId, nodeId, ct) is not ({ } tree, { } node))
        {
            return new(GenerationOutcome.NotFound);
        }
        if (node.Status != NodeStatus.Error)
        {
            return new(GenerationOutcome.Conflict, Message: NotFailed);
        }
        if (node.RegenerationKind is { } kind)
        {
            // A failed edit or reroll: run its regeneration again, from the tree as it is now.
            await tx.RollbackAsync(ct);
            return EditingService.ToGeneration(
                await new EditingService(db, clock, signal).RetryAsync(userId, treeId, nodeId, kind, ct));
        }
        var depth = await DepthOfAsync(node.Id, ct);
        var levels = RetryLevels(tree.GenerationMode, tree.Depth, depth);
        if (levels < 1)
        {
            return new(GenerationOutcome.TooDeep, Depth: tree.Depth);
        }
        var projection = new Projection(TreeSize.Nodes(tree.Breadth, levels), TreeSize.Calls(tree.Breadth, levels));
        if (await QuotaRefusalAsync(userId, count, projection, ct) is { } refusal)
        {
            return refusal;
        }
        return await QueueAsync(tree, node, levels, projection, tx, ct);
    }

    /// <summary>
    /// Levels a retry generates: in full mode, everything below the node down to the tree's depth; in lazy
    /// mode, the node's children, or for the seed the first step's levels.
    /// </summary>
    public static int RetryLevels(GenerationMode mode, int treeDepth, int nodeDepth) =>
        mode == GenerationMode.Full ? treeDepth - nodeDepth
        : nodeDepth == 0 ? Math.Min(2, treeDepth)
        : nodeDepth < treeDepth ? 1 : 0;

    /// <summary>The idempotency key from a start's body: null when absent; Error when it isn't a string of up to 100 characters.</summary>
    public static Parsed<string> ParseStart(System.Text.Json.JsonElement? body)
    {
        if (body is not { } b || b.ValueKind == System.Text.Json.JsonValueKind.Null)
        {
            return new(null, null);
        }
        if (b.ValueKind != System.Text.Json.JsonValueKind.Object)
        {
            return new(null, "Send the request as a JSON object.");
        }
        if (!b.TryGetProperty("idempotencyKey", out var key) || key.ValueKind == System.Text.Json.JsonValueKind.Null)
        {
            return new(null, null);
        }
        return key.ValueKind == System.Text.Json.JsonValueKind.String && key.GetString()!.Length is > 0 and <= MaxIdempotencyKeyLength
            ? new(key.GetString(), null)
            : new(null, $"idempotencyKey must be a string of 1 to {MaxIdempotencyKeyLength} characters.");
    }

    private async Task<GenerationResult?> QuotaRefusalAsync(Guid userId, int count, Projection projection, CancellationToken ct)
    {
        var reserved = await GenerationQuota.ReservedAsync(db, userId, ct);
        var remaining = NodeQuota.Remaining(count + reserved);
        return projection.ProjectedNodes <= remaining
            ? null
            : new(GenerationOutcome.OverCap, Requested: (int)Math.Min(int.MaxValue, projection.ProjectedNodes), Remaining: remaining);
    }

    /// <summary>Queues the job for the node's children and marks the node pending, then commits and wakes the worker.</summary>
    private async Task<GenerationResult> QueueAsync(Tree tree, Node node, int levels, Projection projection,
        Microsoft.EntityFrameworkCore.Storage.IDbContextTransaction tx, CancellationToken ct)
    {
        var now = clock.GetUtcNow();
        db.GenerationJobs.Add(new GenerationJob
        {
            Id = Guid.NewGuid(),
            TreeId = tree.Id,
            ParentNodeId = node.Id,
            ParentVersion = node.Version,
            Status = JobStatus.Queued,
            Attempts = 0,
            Levels = levels,
            CreatedAt = now,
        });
        node.Status = NodeStatus.Pending;
        node.Error = null;
        tree.UpdatedAt = now;
        await db.SaveChangesAsync(ct);
        await TreeEvents.NotifyAsync(db, tree.Id, [node.Id], ct);
        await tx.CommitAsync(ct);
        signal.Wake();
        return new(GenerationOutcome.Accepted, projection);
    }

    private async Task<(Tree, Node)?> FindAsync(Guid userId, Guid treeId, Guid nodeId, CancellationToken ct)
    {
        var tree = await db.Trees.SingleOrDefaultAsync(t => t.Id == treeId && t.UserId == userId, ct);
        var node = tree is null ? null : await db.Nodes.SingleOrDefaultAsync(n => n.Id == nodeId && n.TreeId == treeId, ct);
        return tree is not null && node is not null ? (tree, node) : null;
    }

    private async Task<int?> LockUserAsync(Guid userId, CancellationToken ct)
    {
        var rows = await db.Database
            .SqlQuery<int>($"""SELECT "NodeCount" AS "Value" FROM users WHERE "Id" = {userId} FOR UPDATE""")
            .ToListAsync(ct);
        return rows.Count == 1 ? rows[0] : null;
    }

    private async Task<int> DepthOfAsync(Guid nodeId, CancellationToken ct)
    {
        var rows = await db.Database.SqlQuery<int>($"""
            WITH RECURSIVE up AS (
                SELECT "ParentId", 0 AS d FROM nodes WHERE "Id" = {nodeId}
                UNION ALL
                SELECT n."ParentId", up.d + 1 FROM nodes n JOIN up ON n."Id" = up."ParentId"
            )
            SELECT max(d) AS "Value" FROM up
            """).ToListAsync(ct);
        return rows[0];
    }
}
