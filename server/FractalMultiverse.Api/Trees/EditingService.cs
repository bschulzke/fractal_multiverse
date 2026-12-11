using FractalMultiverse.Api.Data;
using FractalMultiverse.Api.Domain;
using FractalMultiverse.Api.Generation;
using Microsoft.EntityFrameworkCore;

namespace FractalMultiverse.Api.Trees;

public enum EditOutcome
{
    /// <summary>Saved, and any regeneration started (202).</summary>
    Accepted,
    /// <summary>Done, with nothing to generate (200).</summary>
    Ok,
    NotFound,
    NoKey,
    OverCap,
    /// <summary>The node is at the tree's depth (400).</summary>
    TooDeep,
    /// <summary>Refused for this kind of node (400, with a message).</summary>
    Invalid,
    /// <summary>Refused in the node's current state, or made from an old version (409, with a message).</summary>
    Conflict,
}

public sealed record EditResult(
    EditOutcome Outcome,
    NodeDto? Node = null,
    RegenerationSize? Size = null,
    string? Message = null,
    int Requested = 0,
    int Remaining = 0,
    int Depth = 0);

/// <summary>
/// Editing, rerolling, pinning and keeping nodes (tests/acceptance/README.md, "Editing and regeneration").
/// An edit or reroll runs in one transaction that first locks the user's row, like every node write: it checks
/// the version or state, cancels the jobs at or below the node, checks the quota and starts the regeneration
/// (see <see cref="Regenerations"/>). A refused request writes nothing.
/// </summary>
public sealed class EditingService(AppDbContext db, TimeProvider clock, GenerationSignal signal)
{
    public const string OldVersion = "This node has changed since you opened it. Reload it and try again.";
    public const string NotReady = "This node's children are being generated. Wait for them to finish.";
    public const string NothingToReroll = "This node has no generated children to replace.";
    public const string CantPin = "Only generated or edited nodes can be pinned.";
    public const string NotStale = "This node isn't stale.";

    /// <summary>The size of the regeneration an edit or reroll of the node would start now. Changes nothing.</summary>
    public async Task<RegenerationSize?> PreviewAsync(Guid userId, Guid treeId, Guid nodeId, CancellationToken ct)
    {
        var tree = await db.Trees.AsNoTracking().SingleOrDefaultAsync(t => t.Id == treeId && t.UserId == userId, ct);
        if (tree is null)
        {
            return null;
        }
        var nodes = await Regenerations.PlanNodesAsync(db, treeId, ct);
        return nodes.Any(n => n.Id == nodeId)
            ? RegenerationPlan.For(nodes, Regenerations.ShapeOf(tree), nodeId).Size
            : null;
    }

    public async Task<EditResult> EditAsync(Guid userId, Guid treeId, Guid nodeId, NodeEdit edit, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(edit);
        return await RegenerateAsync(userId, treeId, nodeId, RegenerationKind.Edit, (node, _) =>
            node.Version != edit.Version ? new EditResult(EditOutcome.Conflict, Message: OldVersion) : null,
            node =>
            {
                node.Title = edit.Title ?? node.Title;
                node.Summary = edit.Summary ?? node.Summary;
                node.TimeLabel = edit.TimeLabel ?? node.TimeLabel;
                node.TimeOffset = edit.TimeOffset ?? node.TimeOffset;
                node.Divergence = edit.Divergence ?? node.Divergence;
                node.Version++;
                node.Stale = false;
                if (node.Origin == NodeOrigin.Generated)
                {
                    node.Origin = NodeOrigin.Edited;
                }
            }, ct);
    }

    public Task<EditResult> RerollAsync(Guid userId, Guid treeId, Guid nodeId, CancellationToken ct) =>
        RegenerateAsync(userId, treeId, nodeId, RegenerationKind.Reroll, RerollRefusal, _ => { }, ct);

    /// <summary>After a failed regeneration, runs it again from the tree as it is now.</summary>
    public Task<EditResult> RetryAsync(Guid userId, Guid treeId, Guid nodeId, RegenerationKind kind, CancellationToken ct) =>
        RegenerateAsync(userId, treeId, nodeId, kind, (node, _) =>
            node.Status != NodeStatus.Error ? new EditResult(EditOutcome.Conflict, Message: GenerationService.NotFailed) : null,
            _ => { }, ct);

    /// <summary>The same refusal as a generation result, so both kinds of route answer it alike.</summary>
    public static GenerationResult ToGeneration(EditResult result)
    {
        ArgumentNullException.ThrowIfNull(result);
        return result.Outcome switch
        {
            EditOutcome.Accepted => new(GenerationOutcome.Accepted,
                new Projection(result.Size!.ProjectedNodes, result.Size.ProjectedCalls)),
            EditOutcome.NotFound => new(GenerationOutcome.NotFound),
            EditOutcome.NoKey => new(GenerationOutcome.NoKey),
            EditOutcome.OverCap => new(GenerationOutcome.OverCap, Requested: result.Requested, Remaining: result.Remaining),
            EditOutcome.TooDeep => new(GenerationOutcome.TooDeep, Depth: result.Depth),
            EditOutcome.Conflict => new(GenerationOutcome.Conflict, Message: result.Message),
            _ => throw new ArgumentOutOfRangeException(nameof(result), result.Outcome, "Not a generation outcome."),
        };
    }

    public static EditResult? RerollRefusal(Node node, RerollState state)
    {
        ArgumentNullException.ThrowIfNull(node);
        ArgumentNullException.ThrowIfNull(state);
        if (state.Depth >= state.TreeDepth)
        {
            return new(EditOutcome.TooDeep, Depth: state.TreeDepth);
        }
        if (node.Status != NodeStatus.Ready)
        {
            return new(EditOutcome.Conflict, Message: NotReady);
        }
        return state.HasGeneratedChildren ? null : new(EditOutcome.Conflict, Message: NothingToReroll);
    }

    public Task<EditResult> PinAsync(Guid userId, Guid treeId, Guid nodeId, bool pinned, CancellationToken ct) =>
        ChangeAsync(userId, treeId, nodeId, node =>
        {
            if (node.ParentId is null || node.Origin == NodeOrigin.Custom)
            {
                return new(EditOutcome.Invalid, Message: CantPin);
            }
            node.Pinned = pinned;
            return null;
        }, ct);

    public Task<EditResult> KeepAsync(Guid userId, Guid treeId, Guid nodeId, CancellationToken ct) =>
        ChangeAsync(userId, treeId, nodeId, node =>
        {
            if (!node.Stale)
            {
                return new(EditOutcome.Conflict, Message: NotStale);
            }
            node.Stale = false;
            return null;
        }, ct);

    private async Task<EditResult> ChangeAsync(Guid userId, Guid treeId, Guid nodeId, Func<Node, EditResult?> change, CancellationToken ct)
    {
        await using var tx = await db.Database.BeginTransactionAsync(ct);
        if (await LockUserAsync(userId, ct) is null
            || !await db.Trees.AnyAsync(t => t.Id == treeId && t.UserId == userId, ct)
            || await db.Nodes.SingleOrDefaultAsync(n => n.Id == nodeId && n.TreeId == treeId, ct) is not { } node)
        {
            return new(EditOutcome.NotFound);
        }
        if (change(node) is { } refusal)
        {
            return refusal;
        }
        await db.SaveChangesAsync(ct);
        await TreeEvents.NotifyAsync(db, treeId, [node.Id], ct);
        var depth = TreeService.Depths(await db.Nodes.AsNoTracking().Where(n => n.TreeId == treeId).ToListAsync(ct)).GetValueOrDefault(node.Id);
        await tx.CommitAsync(ct);
        return new(EditOutcome.Ok, TreeService.ToDto(node, depth));
    }

    private async Task<EditResult> RegenerateAsync(Guid userId, Guid treeId, Guid nodeId, RegenerationKind kind,
        Func<Node, RerollState, EditResult?> refusal, Action<Node> apply, CancellationToken ct)
    {
        if (!await db.ApiKeys.AnyAsync(k => k.UserId == userId, ct))
        {
            return new(EditOutcome.NoKey);
        }
        await using var tx = await db.Database.BeginTransactionAsync(ct);
        if (await LockUserAsync(userId, ct) is null
            || await db.Trees.SingleOrDefaultAsync(t => t.Id == treeId && t.UserId == userId, ct) is not { } tree)
        {
            return new(EditOutcome.NotFound);
        }
        var nodes = await Regenerations.PlanNodesAsync(db, treeId, ct);
        if (nodes.SingleOrDefault(n => n.Id == nodeId) is not { } planNode)
        {
            return new(EditOutcome.NotFound);
        }
        var current = await db.Nodes.AsNoTracking().SingleAsync(n => n.Id == nodeId, ct);
        var state = new RerollState(planNode.Depth, tree.Depth,
            nodes.Any(n => n.ParentId == nodeId && RegenerationPlan.CountsTowardBreadth(n.Origin)));
        if (refusal(current, state) is { } refused)
        {
            return refused;
        }

        // The plan reads the tree as it is before anything changes: cancelling jobs below changes no node it reads.
        var plan = RegenerationPlan.For(nodes, Regenerations.ShapeOf(tree), nodeId);
        await Regenerations.CancelAtOrBelowAsync(db, userId, treeId, nodeId, ct);
        var count = await LockUserAsync(userId, ct) ?? 0;
        var reserved = await GenerationQuota.ReservedAsync(db, userId, ct);
        var remaining = NodeQuota.Remaining(count + reserved);
        if (plan.Size.ProjectedNodes > remaining)
        {
            // Rolled back with the transaction: nothing was cancelled or saved.
            return new(EditOutcome.OverCap, Requested: (int)Math.Min(int.MaxValue, plan.Size.ProjectedNodes), Remaining: remaining);
        }

        var node = await db.Nodes.SingleAsync(n => n.Id == nodeId, ct);
        apply(node);
        var now = clock.GetUtcNow();
        tree.UpdatedAt = now;
        var changed = await Regenerations.StartAsync(db, userId, tree, node, plan, kind, now, ct);
        await TreeEvents.NotifyAsync(db, treeId, changed, ct);
        await tx.CommitAsync(ct);
        if (plan.Refills.Count > 0)
        {
            signal.Wake();
        }
        return new(EditOutcome.Accepted, TreeService.ToDto(node, planNode.Depth), plan.Size);
    }

    private async Task<int?> LockUserAsync(Guid userId, CancellationToken ct)
    {
        var rows = await db.Database
            .SqlQuery<int>($"""SELECT "NodeCount" AS "Value" FROM users WHERE "Id" = {userId} FOR UPDATE""")
            .ToListAsync(ct);
        return rows.Count == 1 ? rows[0] : null;
    }
}

/// <summary>Where a node stands, for deciding whether it can be rerolled.</summary>
public sealed record RerollState(int Depth, int TreeDepth, bool HasGeneratedChildren);
