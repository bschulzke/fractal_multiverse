using FractalMultiverse.Api.Data;
using FractalMultiverse.Api.Domain;
using Microsoft.EntityFrameworkCore;

namespace FractalMultiverse.Api.Generation;

/// <summary>
/// Nodes reserved by accepted generation still under way (tests/acceptance/README.md, "Quota"). Each queued
/// or running job will add its parent's children and, through the jobs it queues, the levels below them:
/// b + … + b^Levels nodes. A job that saves its children turns b of them into NodeCount and passes the rest
/// on to its child jobs, so the total stays the same until the generation ends. A regeneration's job may ask
/// for fewer than b children (its Count): it reserves those and, for each, the levels below.
/// </summary>
public static class GenerationQuota
{
    public static long Reserved(IEnumerable<(int Breadth, int Levels)> activeJobs)
    {
        ArgumentNullException.ThrowIfNull(activeJobs);
        return activeJobs.Sum(j => TreeSize.Nodes(j.Breadth, j.Levels));
    }

    public static long ReservedByJob(IEnumerable<(int Breadth, int Levels, int? Count)> activeJobs)
    {
        ArgumentNullException.ThrowIfNull(activeJobs);
        return activeJobs.Sum(j => RegenerationPlan.Reservation(j.Breadth, j.Levels, j.Count));
    }

    /// <summary>The user's reservation. Call it with the user's row locked, so it can't change before the caller's write.</summary>
    public static async Task<int> ReservedAsync(AppDbContext db, Guid userId, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(db);
        var jobs = await db.GenerationJobs
            .Where(j => j.Status == JobStatus.Queued || j.Status == JobStatus.Running)
            .Join(db.Trees.Where(t => t.UserId == userId), j => j.TreeId, t => t.Id, (j, t) => new { t.Breadth, j.Levels, j.Count })
            .ToListAsync(ct);
        return (int)Math.Min(int.MaxValue, ReservedByJob(jobs.Select(j => (j.Breadth, j.Levels, j.Count))));
    }
}

/// <summary>Messages shown on a node whose generation failed. Short and generic: no upstream text or model output.</summary>
public static class GenerationMessages
{
    public const string Failed = "Claude couldn't generate these events. Try again in a moment.";
    public const string KeyRejected = "Anthropic rejected your API key. Check it in settings, then retry.";
    public const string KeyDeleted = "Generation stopped because your API key was deleted. Add a key, then retry.";
    public const string Interrupted = "Generation was interrupted. Retry to generate these events.";
}
