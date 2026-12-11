namespace FractalMultiverse.Api.Domain;

/// <summary>What a regeneration needs to know about one node of the tree as it is now.</summary>
public sealed record PlanNode(Guid Id, Guid? ParentId, int Depth, NodeOrigin Origin, NodeStatus Status, bool Pinned);

/// <summary>A tree's shape, as a regeneration plan needs it.</summary>
public sealed record PlanShape(int Breadth, int Depth, GenerationMode Mode);

/// <summary>The size of a regeneration: the body of the preview, and of an accepted edit or reroll.</summary>
public sealed record RegenerationSize(long ProjectedNodes, long ProjectedCalls, long RemovedNodes);

/// <summary>
/// What editing or rerolling a node does below it (tests/acceptance/README.md, "Editing and regeneration").
/// <list type="bullet">
/// <item>Kept: every pinned or custom node below the root, and every node on the way from the root to one of them.</item>
/// <item>Removed: every other node below the root.</item>
/// <item>Refills: the root and each kept node above the tree's depth that had generated children, or whose children
/// were being generated or had failed, get one call for the breadth minus their kept generated children (custom
/// children don't count); none if that is 0. In full mode each new child is then generated down to the tree's
/// depth; in lazy mode nothing deeper.</item>
/// </list>
/// </summary>
public sealed class RegenerationPlan
{
    private RegenerationPlan(IReadOnlySet<Guid> kept, IReadOnlySet<Guid> removed, IReadOnlyDictionary<Guid, int> refills, IReadOnlyDictionary<Guid, int> levels, RegenerationSize size)
    {
        Kept = kept;
        Removed = removed;
        Refills = refills;
        Levels = levels;
        Size = size;
    }

    public IReadOnlySet<Guid> Kept { get; }
    public IReadOnlySet<Guid> Removed { get; }
    /// <summary>The nodes that get a call for new children, with how many children each call asks for.</summary>
    public IReadOnlyDictionary<Guid, int> Refills { get; }
    /// <summary>For each refilled node: the levels its job generates (1 in lazy mode; down to the tree's depth in full mode).</summary>
    public IReadOnlyDictionary<Guid, int> Levels { get; }
    public RegenerationSize Size { get; }

    /// <summary>A child that counts toward the breadth: generated, or generated and then edited.</summary>
    public static bool CountsTowardBreadth(NodeOrigin origin) => origin != NodeOrigin.Custom;

    public static RegenerationPlan For(IReadOnlyCollection<PlanNode> nodes, PlanShape shape, Guid rootId)
    {
        ArgumentNullException.ThrowIfNull(nodes);
        ArgumentNullException.ThrowIfNull(shape);
        var byId = nodes.ToDictionary(n => n.Id);
        if (!byId.TryGetValue(rootId, out var root))
        {
            throw new ArgumentException("The root isn't one of the nodes.", nameof(rootId));
        }
        var children = nodes.Where(n => n.ParentId is not null).ToLookup(n => n.ParentId!.Value);

        // Everything below the root, parents before their children.
        var below = new List<PlanNode>();
        var queue = new Queue<Guid>([rootId]);
        var seen = new HashSet<Guid> { rootId };
        while (queue.TryDequeue(out var id))
        {
            foreach (var child in children[id].Where(c => seen.Add(c.Id)))
            {
                below.Add(child);
                queue.Enqueue(child.Id);
            }
        }

        var kept = new HashSet<Guid>();
        foreach (var node in below.Where(n => n.Pinned || n.Origin == NodeOrigin.Custom))
        {
            for (var cur = node; cur.Id != rootId && kept.Add(cur.Id); cur = byId[cur.ParentId!.Value])
            {
            }
        }
        var removed = below.Where(n => !kept.Contains(n.Id)).Select(n => n.Id).ToHashSet();

        var refills = new Dictionary<Guid, int>();
        var levels = new Dictionary<Guid, int>();
        long projectedNodes = 0;
        long projectedCalls = 0;
        foreach (var node in below.Where(n => kept.Contains(n.Id)).Prepend(root))
        {
            if (node.Depth >= shape.Depth)
            {
                continue;
            }
            var own = children[node.Id].ToList();
            var hadGenerated = own.Any(c => CountsTowardBreadth(c.Origin))
                || node.Status is NodeStatus.Pending or NodeStatus.Generating or NodeStatus.Error;
            var missing = shape.Breadth - own.Count(c => kept.Contains(c.Id) && CountsTowardBreadth(c.Origin));
            if (!hadGenerated || missing <= 0)
            {
                continue;
            }
            var jobLevels = shape.Mode == GenerationMode.Full ? shape.Depth - node.Depth : 1;
            refills[node.Id] = missing;
            levels[node.Id] = jobLevels;
            projectedNodes += missing * (1 + TreeSize.Nodes(shape.Breadth, jobLevels - 1));
            projectedCalls += 1 + missing * TreeSize.Calls(shape.Breadth, jobLevels - 1);
        }
        return new RegenerationPlan(kept, removed, refills, levels, new RegenerationSize(projectedNodes, projectedCalls, removed.Count));
    }

    /// <summary>Nodes a job reserves under the cap: its own call's children, and through its child jobs, the levels below them.</summary>
    public static long Reservation(int breadth, int levels, int? count)
    {
        var own = count ?? breadth;
        return own * (1 + TreeSize.Nodes(breadth, levels - 1));
    }
}
