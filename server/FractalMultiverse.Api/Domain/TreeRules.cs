using System.Globalization;

namespace FractalMultiverse.Api.Domain;

/// <summary>
/// Allowed tree settings. SPEC.md doesn't set these; the owner accepted them in PR #29
/// ("Questions for the owner", 1–3).
/// </summary>
public static class TreeRules
{
    public const int MinBreadth = 1;
    public const int MaxBreadth = 5;
    public const int MinDepth = 1;
    public const int MaxDepth = 5;
    public const int MinTone = 0;
    public const int MaxTone = 100;

    /// <summary>Largest fixed time step and adaptive jump, in years. Both must be greater than 0.</summary>
    public const double MaxYears = 1000;
}

/// <summary>
/// Projected size of a tree (SPEC.md, "Generation > Size"): for breadth b and depth d, a full
/// tree has b + b² + … + b^d nodes, not counting the seed, and takes 1 + b + … + b^(d−1)
/// Claude calls, one per non-leaf node. Lazy mode generates two levels first, so its first
/// step is the full size of a tree of depth min(d, 2).
/// </summary>
public static class TreeSize
{
    public static long Nodes(int breadth, int depth)
    {
        Check(breadth, depth);
        long total = 0;
        long level = 1;
        for (var i = 1; i <= depth; i++)
        {
            level *= breadth;
            total += level;
        }
        return total;
    }

    public static long Calls(int breadth, int depth)
    {
        Check(breadth, depth);
        long total = 0;
        long level = 1;
        for (var i = 0; i < depth; i++)
        {
            total += level;
            level *= breadth;
        }
        return total;
    }

    /// <summary>What one generation step adds: the whole tree in full mode, the first two levels in lazy mode.</summary>
    public static (long Nodes, long Calls) FirstStep(int breadth, int depth, GenerationMode mode)
    {
        var d = mode == GenerationMode.Lazy ? Math.Min(depth, 2) : depth;
        return (Nodes(breadth, d), Calls(breadth, d));
    }

    private static void Check(int breadth, int depth)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(breadth);
        ArgumentOutOfRangeException.ThrowIfNegative(depth);
    }
}

/// <summary>Arithmetic for the per-user node cap (SPEC.md, "Limits"). The database enforces it; this explains it.</summary>
public static class NodeQuota
{
    /// <summary>Nodes the user can still add; never negative, even if the count is somehow over the cap.</summary>
    public static int Remaining(int nodeCount, int cap = Limits.NodesPerUser) => Math.Max(0, cap - nodeCount);

    /// <summary>Whether adding <paramref name="requested"/> nodes keeps the user within the cap.</summary>
    public static bool Fits(int nodeCount, int requested, int cap = Limits.NodesPerUser)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(requested);
        return (long)nodeCount + requested <= cap;
    }

    public static string RefusalMessage(int requested, int remaining) => string.Create(
        CultureInfo.InvariantCulture,
        $"This needs {requested} {(requested == 1 ? "node" : "nodes")}, but your account has {remaining} of its {Limits.NodesPerUser:N0} nodes left. Delete some nodes or trees to make room.");
}
