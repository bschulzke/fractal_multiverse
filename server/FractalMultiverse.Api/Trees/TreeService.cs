using FractalMultiverse.Api.Data;
using FractalMultiverse.Api.Domain;
using FractalMultiverse.Api.Generation;
using Microsoft.EntityFrameworkCore;

namespace FractalMultiverse.Api.Trees;

public sealed record NodeDto(
    Guid Id,
    Guid? ParentId,
    int Depth,
    string Title,
    string Summary,
    string TimeLabel,
    double TimeOffset,
    string Divergence,
    string Origin,
    string Status,
    bool Pinned,
    int Version,
    int SortOrder,
    DateTimeOffset CreatedAt,
    string? Error,
    bool Stale);

public sealed record TreeDto(
    Guid Id,
    string Title,
    int Breadth,
    int Depth,
    string TimeMode,
    double TimeStep,
    double MinJump,
    double MaxJump,
    int Tone,
    string GenerationMode,
    string Model,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt,
    IReadOnlyList<NodeDto> Nodes);

public sealed record TreeSummaryDto(Guid Id, string Title, DateTimeOffset CreatedAt, DateTimeOffset UpdatedAt);

public enum TreeOutcome
{
    Ok,
    /// <summary>No such tree or node for this user: theirs doesn't exist, or it belongs to someone else.</summary>
    NotFound,
    /// <summary>The account has no API key, so it can't create anything.</summary>
    NoKey,
    /// <summary>The operation would take the user over the node cap.</summary>
    OverCap,
    /// <summary>The parent is already at the tree's depth.</summary>
    TooDeep,
    /// <summary>The seed node can't be deleted on its own.</summary>
    IsSeed,
}

public sealed record TreeResult<T>(TreeOutcome Outcome, T? Value = default, int Requested = 0, int Remaining = 0, int Depth = 0);

/// <summary>
/// Trees and custom nodes (SPEC.md, "Features", "Data model", "Limits").
///
/// Every operation that adds or removes nodes runs in one transaction that starts by locking
/// the user's row (SELECT … FOR UPDATE). So one user's node writes never interleave, and
/// users.NodeCount changes in the same transaction as the rows it counts. The cap itself is a
/// conditional update (NodeCount + n &lt;= cap), backed by a CHECK constraint on the column.
/// Other users' trees and nodes are reported as NotFound, exactly like ones that don't exist.
/// </summary>
public sealed class TreeService(AppDbContext db, TimeProvider clock)
{
    public async Task<List<TreeSummaryDto>> ListAsync(Guid userId, CancellationToken ct) =>
        await db.Trees.AsNoTracking()
            .Where(t => t.UserId == userId)
            .OrderByDescending(t => t.UpdatedAt)
            .Select(t => new TreeSummaryDto(t.Id, t.Title, t.CreatedAt, t.UpdatedAt))
            .ToListAsync(ct);

    public async Task<TreeDto?> GetAsync(Guid userId, Guid treeId, CancellationToken ct)
    {
        var tree = await db.Trees.AsNoTracking().SingleOrDefaultAsync(t => t.Id == treeId && t.UserId == userId, ct);
        if (tree is null)
        {
            return null;
        }
        var nodes = await db.Nodes.AsNoTracking().Where(n => n.TreeId == treeId).ToListAsync(ct);
        return ToDto(tree, nodes);
    }

    public async Task<TreeResult<TreeDto>> CreateAsync(Guid userId, NewTree settings, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(settings);
        if (!await HasKeyAsync(userId, ct))
        {
            return new TreeResult<TreeDto>(TreeOutcome.NoKey);
        }

        await using var tx = await db.Database.BeginTransactionAsync(ct);
        if (await LockUserAsync(userId, ct) is not { } count)
        {
            return new TreeResult<TreeDto>(TreeOutcome.NotFound);
        }
        // Nodes that accepted generation will still add count against the cap too.
        var reserved = await GenerationQuota.ReservedAsync(db, userId, ct);
        if (!await TryReserveAsync(userId, 1, reserved, ct))
        {
            return new(TreeOutcome.OverCap, Requested: 1, Remaining: NodeQuota.Remaining(count + reserved));
        }

        var now = clock.GetUtcNow();
        var tree = new Tree
        {
            Id = Guid.NewGuid(),
            UserId = userId,
            Title = settings.Title,
            Breadth = settings.Breadth,
            Depth = settings.Depth,
            TimeMode = settings.TimeMode,
            TimeStep = settings.TimeStep,
            MinJump = settings.MinJump,
            MaxJump = settings.MaxJump,
            Tone = settings.Tone,
            GenerationMode = settings.GenerationMode,
            Model = settings.Model,
            CreatedAt = now,
            UpdatedAt = now,
        };
        var seed = new Node
        {
            Id = Guid.NewGuid(),
            TreeId = tree.Id,
            ParentId = null,
            Title = settings.Title,
            Summary = settings.Seed,
            TimeLabel = "",
            TimeOffset = 0,
            Divergence = "",
            Origin = NodeOrigin.Custom,
            Status = NodeStatus.Ready,
            Pinned = false,
            Version = 1,
            SortOrder = 0,
            CreatedAt = now,
        };
        db.Trees.Add(tree);
        db.Nodes.Add(seed);
        await db.SaveChangesAsync(ct);
        await tx.CommitAsync(ct);
        return new(TreeOutcome.Ok, ToDto(tree, [seed]));
    }

    public async Task<TreeResult<TreeDto>> RenameAsync(Guid userId, Guid treeId, string title, CancellationToken ct)
    {
        var now = clock.GetUtcNow();
        var updated = await db.Trees
            .Where(t => t.Id == treeId && t.UserId == userId)
            .ExecuteUpdateAsync(s => s.SetProperty(t => t.Title, title).SetProperty(t => t.UpdatedAt, now), ct);
        if (updated == 0)
        {
            return new TreeResult<TreeDto>(TreeOutcome.NotFound);
        }
        return new(TreeOutcome.Ok, await GetAsync(userId, treeId, ct));
    }

    public async Task<TreeOutcome> DeleteTreeAsync(Guid userId, Guid treeId, CancellationToken ct)
    {
        await using var tx = await db.Database.BeginTransactionAsync(ct);
        if (await LockUserAsync(userId, ct) is null || !await OwnsTreeAsync(userId, treeId, ct))
        {
            return TreeOutcome.NotFound;
        }
        // The user's row is locked, so no node can be added to this tree between the count and the delete.
        var nodes = await db.Nodes.IgnoreQueryFilters().CountAsync(n => n.TreeId == treeId, ct);
        // Nodes and generation jobs go with the tree (ON DELETE CASCADE).
        await db.Trees.Where(t => t.Id == treeId).ExecuteDeleteAsync(ct);
        await AdjustCountAsync(userId, -nodes, ct);
        await tx.CommitAsync(ct);
        return TreeOutcome.Ok;
    }

    public async Task<TreeResult<NodeDto>> AddCustomChildAsync(Guid userId, Guid treeId, Guid parentId, NewCustomNode input, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(input);
        if (!await HasKeyAsync(userId, ct))
        {
            return new TreeResult<NodeDto>(TreeOutcome.NoKey);
        }

        await using var tx = await db.Database.BeginTransactionAsync(ct);
        if (await LockUserAsync(userId, ct) is not { } count)
        {
            return new TreeResult<NodeDto>(TreeOutcome.NotFound);
        }
        var tree = await db.Trees.AsNoTracking().SingleOrDefaultAsync(t => t.Id == treeId && t.UserId == userId, ct);
        if (tree is null)
        {
            return new TreeResult<NodeDto>(TreeOutcome.NotFound);
        }
        var parent = await db.Nodes.AsNoTracking().SingleOrDefaultAsync(n => n.Id == parentId && n.TreeId == treeId, ct);
        if (parent is null)
        {
            return new TreeResult<NodeDto>(TreeOutcome.NotFound);
        }
        var parentDepth = await DepthOfAsync(parentId, ct);
        if (parentDepth >= tree.Depth)
        {
            return new(TreeOutcome.TooDeep, Depth: tree.Depth);
        }
        // Nodes that accepted generation will still add count against the cap too.
        var reserved = await GenerationQuota.ReservedAsync(db, userId, ct);
        if (!await TryReserveAsync(userId, 1, reserved, ct))
        {
            return new(TreeOutcome.OverCap, Requested: 1, Remaining: NodeQuota.Remaining(count + reserved));
        }

        var now = clock.GetUtcNow();
        var lastSibling = await db.Nodes.Where(n => n.ParentId == parentId).MaxAsync(n => (int?)n.SortOrder, ct);
        var node = new Node
        {
            Id = Guid.NewGuid(),
            TreeId = treeId,
            ParentId = parentId,
            Title = input.Title,
            Summary = input.Summary,
            TimeLabel = input.TimeLabel,
            TimeOffset = input.TimeOffset ?? parent.TimeOffset,
            Divergence = input.Divergence,
            Origin = NodeOrigin.Custom,
            Status = NodeStatus.Ready,
            Pinned = false,
            Version = 1,
            SortOrder = (lastSibling ?? -1) + 1,
            CreatedAt = now,
        };
        db.Nodes.Add(node);
        await db.SaveChangesAsync(ct);
        await TouchAsync(treeId, now, ct);
        await tx.CommitAsync(ct);
        return new(TreeOutcome.Ok, ToDto(node, parentDepth + 1));
    }

    /// <summary>Deletes a node and its whole subtree. Returns how many nodes were removed.</summary>
    public async Task<TreeResult<int?>> DeleteNodeAsync(Guid userId, Guid treeId, Guid nodeId, CancellationToken ct)
    {
        await using var tx = await db.Database.BeginTransactionAsync(ct);
        if (await LockUserAsync(userId, ct) is null || !await OwnsTreeAsync(userId, treeId, ct))
        {
            return new TreeResult<int?>(TreeOutcome.NotFound);
        }
        var node = await db.Nodes.AsNoTracking().SingleOrDefaultAsync(n => n.Id == nodeId && n.TreeId == treeId, ct);
        if (node is null)
        {
            return new TreeResult<int?>(TreeOutcome.NotFound);
        }
        if (node.ParentId is null)
        {
            return new TreeResult<int?>(TreeOutcome.IsSeed);
        }

        // Every node of the subtree is named in this one statement, so the row count is the subtree's size.
        var removed = await db.Database.ExecuteSqlInterpolatedAsync($"""
            WITH RECURSIVE subtree AS (
                SELECT "Id" FROM nodes WHERE "Id" = {nodeId} AND "TreeId" = {treeId}
                UNION ALL
                SELECT n."Id" FROM nodes n JOIN subtree s ON n."ParentId" = s."Id"
            )
            DELETE FROM nodes WHERE "Id" IN (SELECT "Id" FROM subtree)
            """, ct);
        await AdjustCountAsync(userId, -removed, ct);
        await TouchAsync(treeId, clock.GetUtcNow(), ct);
        await tx.CommitAsync(ct);
        return new(TreeOutcome.Ok, removed);
    }

    /// <summary>One node of the tree as GET /api/trees/{treeId} shows it, or null if it isn't there.</summary>
    public async Task<NodeDto?> GetNodeAsync(Guid treeId, Guid nodeId, CancellationToken ct)
    {
        var node = await db.Nodes.AsNoTracking().SingleOrDefaultAsync(n => n.Id == nodeId && n.TreeId == treeId, ct);
        return node is null ? null : ToDto(node, await DepthOfAsync(nodeId, ct));
    }

    private Task<bool> HasKeyAsync(Guid userId, CancellationToken ct) => db.ApiKeys.AnyAsync(k => k.UserId == userId, ct);

    private Task<bool> OwnsTreeAsync(Guid userId, Guid treeId, CancellationToken ct) =>
        db.Trees.AnyAsync(t => t.Id == treeId && t.UserId == userId, ct);

    /// <summary>Locks the user's row for the rest of the transaction; returns their NodeCount, or null if there's no such user.</summary>
    private async Task<int?> LockUserAsync(Guid userId, CancellationToken ct)
    {
        var rows = await db.Database
            .SqlQuery<int>($"""SELECT "NodeCount" AS "Value" FROM users WHERE "Id" = {userId} FOR UPDATE""")
            .ToListAsync(ct);
        return rows.Count == 1 ? rows[0] : null;
    }

    /// <summary>
    /// Raises NodeCount by n only if that, with the nodes <paramref name="reserved"/> by generation under way,
    /// stays within the cap. False, and nothing changed, if it wouldn't.
    /// </summary>
    private async Task<bool> TryReserveAsync(Guid userId, int n, int reserved, CancellationToken ct) =>
        await db.Database.ExecuteSqlInterpolatedAsync(
            $"""UPDATE users SET "NodeCount" = "NodeCount" + {n} WHERE "Id" = {userId} AND "NodeCount" + {n} + {reserved} <= {Limits.NodesPerUser}""", ct) == 1;

    private Task<int> AdjustCountAsync(Guid userId, int delta, CancellationToken ct) =>
        db.Database.ExecuteSqlInterpolatedAsync($"""UPDATE users SET "NodeCount" = "NodeCount" + {delta} WHERE "Id" = {userId}""", ct);

    private Task<int> TouchAsync(Guid treeId, DateTimeOffset now, CancellationToken ct) =>
        db.Trees.Where(t => t.Id == treeId).ExecuteUpdateAsync(s => s.SetProperty(t => t.UpdatedAt, now), ct);

    /// <summary>A node's depth: 0 for the seed, its parent's + 1 otherwise.</summary>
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

    /// <summary>Each node's depth, from its parent links: the seed is 0.</summary>
    public static Dictionary<Guid, int> Depths(IReadOnlyCollection<Node> nodes)
    {
        ArgumentNullException.ThrowIfNull(nodes);
        var children = nodes.Where(n => n.ParentId is not null).ToLookup(n => n.ParentId!.Value);
        var depths = new Dictionary<Guid, int>();
        var queue = new Queue<Node>(nodes.Where(n => n.ParentId is null));
        foreach (var root in queue)
        {
            depths[root.Id] = 0;
        }
        while (queue.TryDequeue(out var node))
        {
            foreach (var child in children[node.Id])
            {
                if (depths.TryAdd(child.Id, depths[node.Id] + 1))
                {
                    queue.Enqueue(child);
                }
            }
        }
        return depths;
    }

    private static TreeDto ToDto(Tree tree, IReadOnlyCollection<Node> nodes)
    {
        var depths = Depths(nodes);
        return new TreeDto(
            tree.Id,
            tree.Title,
            tree.Breadth,
            tree.Depth,
            Name(tree.TimeMode),
            tree.TimeStep,
            tree.MinJump,
            tree.MaxJump,
            tree.Tone,
            Name(tree.GenerationMode),
            Name(tree.Model),
            tree.CreatedAt,
            tree.UpdatedAt,
            [.. nodes
                .OrderBy(n => depths.GetValueOrDefault(n.Id))
                .ThenBy(n => n.SortOrder)
                .Select(n => ToDto(n, depths.GetValueOrDefault(n.Id)))]);
    }

    public static NodeDto ToDto(Node n, int depth)
    {
        ArgumentNullException.ThrowIfNull(n);
        return new(
            n.Id, n.ParentId, depth, n.Title, n.Summary, n.TimeLabel, n.TimeOffset, n.Divergence,
            Name(n.Origin), Name(n.Status), n.Pinned, n.Version, n.SortOrder, n.CreatedAt,
            n.Status == NodeStatus.Error ? n.Error : null, n.Stale);
    }

    /// <summary>Enum values go over the API in lower case.</summary>
    private static string Name<TEnum>(TEnum value) where TEnum : struct, Enum => value.ToString().ToLowerInvariant();
}
