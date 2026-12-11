using FractalMultiverse.Api.Data;
using FractalMultiverse.Api.Domain;
using FractalMultiverse.Api.Generation;
using FractalMultiverse.Api.Trees;
using Microsoft.EntityFrameworkCore;

namespace FractalMultiverse.Tests;

/// <summary>
/// Editing, rerolling, pinning and keeping, and the regeneration below an edited node, against real Postgres
/// (tests/acceptance/README.md, "Editing and regeneration"). The worker is off: each test claims and saves jobs.
/// </summary>
public class RegenerationTests(GenerationDatabase database) : IClassFixture<GenerationDatabase>
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static IReadOnlyList<GeneratedChild> Children(int n, string label = "New") =>
        [.. Enumerable.Range(1, n).Select(i => new GeneratedChild($"{label} {i}", $"Summary {i}", $"Year {i}", i, $"Divergence {i}"))];

    private sealed record Fixture(GenerationWorld W, Guid User, Tree Tree, Node Seed, Dictionary<string, Node> Nodes)
    {
        public Node this[string name] => Nodes[name];
    }

    /// <summary>Seed S → A, B → A1, A2, B1, B2 (→ A11, A12, A21, A22 when the depth is 3), all generated and ready.</summary>
    private static async Task<Fixture> TreeAsync(GenerationWorld w, int depth = 2, int breadth = 2, GenerationMode mode = GenerationMode.Full, bool withKey = true)
    {
        var user = await w.UserAsync(withKey);
        var (tree, seed) = await w.TreeAsync(user, breadth, depth, mode);
        var nodes = new Dictionary<string, Node> { ["S"] = seed };
        async Task Below(string name, int level)
        {
            for (var i = 1; i <= breadth; i++)
            {
                var child = name == "S" ? ((char)('A' + i - 1)).ToString() : $"{name}{i}";
                nodes[child] = await w.NodeAsync(tree, nodes[name], title: child, sortOrder: i - 1);
                if (level + 1 < depth)
                {
                    await Below(child, level + 1);
                }
            }
        }
        await Below("S", 0);
        return new(w, user, tree, seed, nodes);
    }

    private static EditingService Editing(AppDbContext ctx, GenerationWorld w) => new(ctx, TimeProvider.System, w.Signal);

    private static async Task<EditResult> EditAsync(Fixture f, string node, NodeEdit? edit = null, Guid? user = null)
    {
        await using var ctx = f.W.NewContext();
        return await Editing(ctx, f.W).EditAsync(user ?? f.User, f.Tree.Id, f[node].Id, edit ?? new NodeEdit(f[node].Version, $"{node} edited", null, null, null, null), Ct);
    }

    private static async Task<EditResult> RerollAsync(Fixture f, string node, Guid? user = null)
    {
        await using var ctx = f.W.NewContext();
        return await Editing(ctx, f.W).RerollAsync(user ?? f.User, f.Tree.Id, f[node].Id, Ct);
    }

    private static async Task SetAsync(GenerationWorld w, Guid node, bool? pinned = null, bool? stale = null, NodeStatus? status = null, Guid? regeneration = null)
    {
        await using var ctx = w.NewContext();
        var n = await ctx.Nodes.SingleAsync(x => x.Id == node, Ct);
        n.Pinned = pinned ?? n.Pinned;
        n.Stale = stale ?? n.Stale;
        n.Status = status ?? n.Status;
        if (regeneration is { } r)
        {
            n.RegenerationId = r;
            n.RegenerationKind = RegenerationKind.Edit;
        }
        await ctx.SaveChangesAsync(Ct);
    }

    /// <summary>Claims and saves every queued job, each with as many children as it asks for. Returns how many it saved.</summary>
    private static async Task<int> RunAllAsync(GenerationWorld w, string label = "New")
    {
        var saved = 0;
        while (await w.Store.ClaimAsync(Ct) is { } job)
        {
            var input = await w.Store.LoadInputAsync(job, Ct) ?? throw new InvalidOperationException("No input.");
            Assert.Equal(SaveOutcome.Saved, await w.Store.SaveAsync(job, Children(input.Context.Count, $"{label}{saved}"), Ct));
            saved++;
        }
        return saved;
    }

    private static async Task<List<Node>> VisibleAsync(Fixture f)
    {
        await using var ctx = f.W.NewContext();
        return await ctx.Nodes.AsNoTracking().Where(n => n.TreeId == f.Tree.Id).ToListAsync(Ct);
    }

    private static async Task<List<Node>> StagedAsync(Fixture f)
    {
        await using var ctx = f.W.NewContext();
        return await ctx.Nodes.IgnoreQueryFilters().AsNoTracking().Where(n => n.TreeId == f.Tree.Id && n.StagedFor != null).ToListAsync(Ct);
    }

    private static async Task<string> BelowSnapshotAsync(Fixture f, Guid root)
    {
        var nodes = await VisibleAsync(f);
        return string.Join("\n", nodes.Where(n => n.Id != root).OrderBy(n => n.Id)
            .Select(n => $"{n.Id} {n.ParentId} {n.Title} {n.Status} {n.Error} {n.Stale} {n.Pinned} {n.Version} {n.Origin}"));
    }

    // --- Editing -----------------------------------------------------------

    [Fact]
    public async Task AnEditSavesTheTextAndQueuesTheRegenerationAndNothingBelowChangesUntilItIsDone()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var f = await TreeAsync(w);
        var below = await BelowSnapshotAsync(f, f["A"].Id);

        var result = await EditAsync(f, "A", new NodeEdit(1, "New A", "New summary", "Year 9", 4.5, "New divergence"));

        Assert.Equal(EditOutcome.Accepted, result.Outcome);
        Assert.Equal(new RegenerationSize(2, 1, 2), result.Size);
        Assert.Equal((f["A"].Id, "New A", "New summary", "Year 9", 4.5, "New divergence", "edited", "pending", 2, 1, false),
            (result.Node!.Id, result.Node.Title, result.Node.Summary, result.Node.TimeLabel, result.Node.TimeOffset, result.Node.Divergence,
             result.Node.Origin, result.Node.Status, result.Node.Version, result.Node.Depth, result.Node.Stale));
        var a = await w.NodeOfAsync(f["A"].Id);
        Assert.Equal((NodeOrigin.Edited, NodeStatus.Pending, RegenerationKind.Edit), (a.Origin, a.Status, a.RegenerationKind));
        var job = Assert.Single(await w.JobsAsync(f.Tree.Id));
        Assert.Equal((f["A"].Id, 2, 1, 2, a.RegenerationId, JobStatus.Queued), (job.ParentNodeId, job.ParentVersion, job.Levels, job.Count, job.RegenerationId, job.Status));
        Assert.NotNull(job.RegenerationId);

        var claimed = await w.Store.ClaimAsync(Ct);
        Assert.Equal((job.RegenerationId, 2), (claimed!.RegenerationId, claimed.Count));
        Assert.Equal(NodeStatus.Generating, (await w.NodeOfAsync(f["A"].Id)).Status);
        var input = await w.Store.LoadInputAsync(claimed, Ct);
        Assert.Equal(2, input!.Context.Count);
        Assert.Empty(input.Context.ExistingChildren);
        Assert.Equal(below, await BelowSnapshotAsync(f, f["A"].Id));

        Assert.Equal(SaveOutcome.Saved, await w.Store.SaveAsync(claimed, Children(2), Ct));

        var children = await w.ChildrenAsync(f["A"].Id);
        Assert.Equal(["New 1", "New 2"], children.Select(c => c.Title));
        Assert.All(children, c => Assert.Equal((NodeStatus.Ready, (Guid?)null, false), (c.Status, c.StagedFor, c.Stale)));
        a = await w.NodeOfAsync(f["A"].Id);
        Assert.Equal((NodeStatus.Ready, (Guid?)null, (RegenerationKind?)null, "New A"), (a.Status, a.RegenerationId, a.RegenerationKind, a.Title));
        Assert.Equal(JobStatus.Done, (await w.JobOfAsync(job.Id)).Status);
        Assert.Equal(7, await w.NodeCountAsync(f.User));
        Assert.Equal(7, await w.RowsAsync(f.User));
        Assert.Empty(await StagedAsync(f));
    }

    [Fact]
    public async Task TheNewBranchIsStagedUntilItsLastJobSavesThenKeptNodesAreStaleAndTheRestIsReplaced()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var f = await TreeAsync(w, depth: 3);
        await SetAsync(w, f["A11"].Id, pinned: true);
        var result = await EditAsync(f, "A");
        Assert.Equal(new RegenerationSize(4, 3, 4), result.Size);
        var jobs = await w.JobsAsync(f.Tree.Id);
        Assert.Equal(new Dictionary<Guid, (int, int?, int)> { [f["A"].Id] = (2, 1, 2), [f["A1"].Id] = (1, 1, 1) },
            jobs.ToDictionary(j => j.ParentNodeId, j => (j.Levels, j.Count, j.ParentVersion)));

        // The first job for A saves one staged child and queues its children; nothing visible changes.
        var before = await BelowSnapshotAsync(f, f["A"].Id);
        ClaimedJob? forA = null;
        var others = new List<ClaimedJob>();
        while (await w.Store.ClaimAsync(Ct) is { } claimed)
        {
            if (claimed.ParentNodeId == f["A"].Id)
            {
                forA = claimed;
            }
            else
            {
                others.Add(claimed);
            }
        }
        Assert.NotNull(forA);
        // A1 is kept: its job leaves it as it was.
        Assert.Equal(NodeStatus.Ready, (await w.NodeOfAsync(f["A1"].Id)).Status);
        var inputA1 = await w.Store.LoadInputAsync(Assert.Single(others), Ct);
        Assert.Equal(["A11"], inputA1!.Context.ExistingChildren.Select(c => c.Title));
        Assert.Equal(1, inputA1.Context.Count);
        var inputA = await w.Store.LoadInputAsync(forA, Ct);
        Assert.Equal(["A1"], inputA!.Context.ExistingChildren.Select(c => c.Title));

        Assert.Equal(SaveOutcome.Saved, await w.Store.SaveAsync(forA, Children(1, "Staged"), Ct));
        Assert.Equal(before, await BelowSnapshotAsync(f, f["A"].Id));
        var staged = Assert.Single(await StagedAsync(f));
        Assert.Equal(("Staged 1", f["A"].Id, NodeStatus.Pending, 1), (staged.Title, staged.ParentId, staged.Status, staged.SortOrder - 1));
        Assert.Equal(16, await w.NodeCountAsync(f.User));
        var tree = await new TreeService(w.NewContext(), TimeProvider.System).GetNodeAsync(f.Tree.Id, staged.Id, Ct);
        Assert.Null(tree);

        // The staged node's own job: claiming it shows it generating, still hidden.
        var stagedJob = await w.Store.ClaimAsync(Ct);
        Assert.Equal(staged.Id, stagedJob!.ParentNodeId);
        Assert.Equal(NodeStatus.Generating, (await StagedAsync(f)).Single(n => n.Id == staged.Id).Status);
        var stagedInput = await w.Store.LoadInputAsync(stagedJob, Ct);
        Assert.Equal(["Fixture tree", "A edited", "Staged 1"], new[] { stagedInput!.Context.SeedTitle }.Concat(stagedInput.Context.Branch.Select(b => b.Title)));
        Assert.Equal(SaveOutcome.Saved, await w.Store.SaveAsync(stagedJob, Children(2, "Deep"), Ct));
        Assert.Equal(before, await BelowSnapshotAsync(f, f["A"].Id));
        Assert.Equal(NodeStatus.Ready, (await StagedAsync(f)).Single(n => n.Id == staged.Id).Status);

        // The last job: the regeneration takes effect.
        Assert.Equal(SaveOutcome.Saved, await w.Store.SaveAsync(others[0], Children(1, "Leaf"), Ct));
        var nodes = await VisibleAsync(f);
        Assert.Empty(await StagedAsync(f));
        foreach (var gone in new[] { "A2", "A12", "A21", "A22" })
        {
            Assert.DoesNotContain(nodes, n => n.Id == f[gone].Id);
        }
        Assert.Equal(["A1", "Staged 1"], nodes.Where(n => n.ParentId == f["A"].Id).OrderBy(n => n.SortOrder).Select(n => n.Title));
        Assert.Equal(["A11", "Leaf 1"], nodes.Where(n => n.ParentId == f["A1"].Id).OrderBy(n => n.SortOrder).Select(n => n.Title));
        Assert.Equal(["A1", "A11"], nodes.Where(n => n.Stale).Select(n => n.Title).Order());
        Assert.Equal(nodes.Count, await w.NodeCountAsync(f.User));
        Assert.Equal(15 - 4 + 4, nodes.Count);
        Assert.All(nodes, n => Assert.Equal(NodeStatus.Ready, n.Status));
    }

    [Fact]
    public async Task EditingALeafOrANodeThatNeverHadChildrenSavesAtOnceAndAKeptChildIsStale()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var f = await TreeAsync(w, breadth: 1, depth: 2);
        await SetAsync(w, f["A1"].Id, pinned: true);

        var leaf = await EditAsync(f, "A1");
        Assert.Equal((EditOutcome.Accepted, new RegenerationSize(0, 0, 0), "ready", 2), (leaf.Outcome, leaf.Size, leaf.Node!.Status, leaf.Node.Version));

        // A is full (its one child is pinned), and A1 is at the tree's depth: nothing to generate, and A1 is stale at once.
        var full = await EditAsync(f, "A");
        Assert.Equal((EditOutcome.Accepted, new RegenerationSize(0, 0, 0), "ready"), (full.Outcome, full.Size, full.Node!.Status));
        Assert.Empty(await w.JobsAsync(f.Tree.Id));
        Assert.True((await w.NodeOfAsync(f["A1"].Id)).Stale);
        Assert.Null((await w.NodeOfAsync(f["A"].Id)).RegenerationId);

        // The seed is custom and stays custom.
        var seed = await EditAsync(f, "S", new NodeEdit(1, null, "A new seed.", null, null, null));
        Assert.Equal(("custom", "A new seed.", "Fixture tree"), (seed.Node!.Origin, seed.Node.Summary, seed.Node.Title));
    }

    [Fact]
    public async Task AnEditFromAnOldVersionOrWithoutAKeyOrOnSomeoneElsesNodeIsRefusedAndChangesNothing()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var f = await TreeAsync(w);
        var other = await w.UserAsync();
        var before = await w.SnapshotAsync(f.User);

        Assert.Equal(new EditResult(EditOutcome.Conflict, Message: EditingService.OldVersion), await EditAsync(f, "A", new NodeEdit(2, "x", null, null, null, null)));
        Assert.Equal(new EditResult(EditOutcome.NotFound), await EditAsync(f, "A", user: other));
        await using (var ctx = w.NewContext())
        {
            var editing = Editing(ctx, w);
            Assert.Equal(EditOutcome.NotFound, (await editing.EditAsync(f.User, f.Tree.Id, Guid.NewGuid(), new NodeEdit(1, "x", null, null, null, null), Ct)).Outcome);
            Assert.Equal(EditOutcome.NotFound, (await editing.EditAsync(f.User, Guid.NewGuid(), f["A"].Id, new NodeEdit(1, "x", null, null, null, null), Ct)).Outcome);
            await Assert.ThrowsAsync<ArgumentNullException>(() => editing.EditAsync(f.User, f.Tree.Id, f["A"].Id, null!, Ct));
        }
        Assert.Equal(before, await w.SnapshotAsync(f.User));
        Assert.Equal("A", (await w.NodeOfAsync(f["A"].Id)).Title);

        var keyless = await TreeAsync(w, withKey: false);
        Assert.Equal(new EditResult(EditOutcome.NoKey), await EditAsync(keyless, "A"));
        Assert.Equal(new EditResult(EditOutcome.NoKey), await RerollAsync(keyless, "A"));
    }

    [Fact]
    public async Task AnEditOverTheNodeCapIsRefusedWithBothNumbersAndOnlyTheJobsItWouldCancelDontCount()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var f = await TreeAsync(w);
        var below = await w.JobAsync(f.Tree, f["A1"]);
        await w.FillToAsync(f.User, Limits.NodesPerUser - 1);
        var before = await w.SnapshotAsync(f.User);

        // The job for A1 would be cancelled by the edit, so its 2 nodes are room: 1 remains, 2 are needed.
        Assert.Equal(new EditResult(EditOutcome.OverCap, Requested: 2, Remaining: 1), await EditAsync(f, "A"));
        Assert.Equal(before, await w.SnapshotAsync(f.User));
        Assert.Equal(JobStatus.Queued, (await w.JobOfAsync(below.Id)).Status);
        Assert.Equal("A", (await w.NodeOfAsync(f["A"].Id)).Title);

        // A job elsewhere still counts: 5000 - 4999 - 2 leaves nothing.
        await w.JobAsync(f.Tree, f["B1"]);
        Assert.Equal(new EditResult(EditOutcome.OverCap, Requested: 2, Remaining: 0), await EditAsync(f, "A"));
        Assert.Equal(new EditResult(EditOutcome.OverCap, Requested: 2, Remaining: 0), await RerollAsync(f, "A"));
    }

    [Fact]
    public async Task OneNodeFromTheCapAnEditNeedingOneNodeFits()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var f = await TreeAsync(w);
        await SetAsync(w, f["A1"].Id, pinned: true);
        await w.FillToAsync(f.User, Limits.NodesPerUser - 1);
        var result = await EditAsync(f, "A");
        Assert.Equal((EditOutcome.Accepted, 1L), (result.Outcome, result.Size!.ProjectedNodes));
        Assert.Equal(1, await RunAllAsync(w));
        Assert.Equal(Limits.NodesPerUser - 1, await w.NodeCountAsync(f.User));
    }

    [Fact]
    public async Task AnEditWhileTheNodesChildrenAreBeingGeneratedCancelsThatJob()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var f = await TreeAsync(w);
        var old = await w.JobAsync(f.Tree, f["A"]);
        var below = await w.JobAsync(f.Tree, f["A1"]);
        var elsewhere = await w.JobAsync(f.Tree, f["B"]);

        Assert.Equal(EditOutcome.Accepted, (await EditAsync(f, "A")).Outcome);
        Assert.Equal(JobStatus.Cancelled, (await w.JobOfAsync(old.Id)).Status);
        Assert.Equal(JobStatus.Cancelled, (await w.JobOfAsync(below.Id)).Status);
        Assert.Equal(JobStatus.Queued, (await w.JobOfAsync(elsewhere.Id)).Status);
        Assert.Null((await w.JobOfAsync(old.Id)).ClaimToken);
        Assert.Single(await w.JobsAsync(f.Tree.Id), j => j.RegenerationId != null);
    }

    [Fact]
    public async Task AnEditAboveARunningRegenerationReplacesItAndOneBelowInterruptsIt()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var f = await TreeAsync(w, depth: 3);
        await SetAsync(w, f["A11"].Id, pinned: true);

        // Editing A, then the seed: A's regeneration is replaced, and its staged node discarded.
        Assert.Equal(EditOutcome.Accepted, (await EditAsync(f, "A")).Outcome);
        var forA = await w.Store.ClaimAsync(Ct);
        while (forA!.ParentNodeId != f["A"].Id)
        {
            forA = await w.Store.ClaimAsync(Ct);
        }
        Assert.Equal(SaveOutcome.Saved, await w.Store.SaveAsync(forA, Children(1, "Staged"), Ct));
        Assert.Single(await StagedAsync(f));
        var count = await w.NodeCountAsync(f.User);
        var first = (await w.NodeOfAsync(f["A"].Id)).RegenerationId;

        Assert.Equal(EditOutcome.Accepted, (await EditAsync(f, "S", new NodeEdit(1, null, "Another seed.", null, null, null))).Outcome);
        Assert.Empty(await StagedAsync(f));
        Assert.Equal(count - 1, await w.NodeCountAsync(f.User));
        var a = await w.NodeOfAsync(f["A"].Id);
        Assert.Equal(((Guid?)null, (RegenerationKind?)null), (a.RegenerationId, a.RegenerationKind));
        Assert.All((await w.JobsAsync(f.Tree.Id)).Where(j => j.RegenerationId == first), j => Assert.Contains(j.Status, new[] { JobStatus.Cancelled, JobStatus.Done }));
        var seedRegeneration = (await w.NodeOfAsync(f.Seed.Id)).RegenerationId;
        Assert.NotNull(seedRegeneration);

        // Editing A1 now cancels the seed regeneration's jobs at or below A1: the seed's regeneration fails.
        f.Nodes["A1"] = await w.NodeOfAsync(f["A1"].Id);
        Assert.Equal(EditOutcome.Accepted, (await EditAsync(f, "A1")).Outcome);
        var seed = await w.NodeOfAsync(f.Seed.Id);
        Assert.Equal((NodeStatus.Error, GenerationMessages.Interrupted, seedRegeneration), (seed.Status, seed.Error, seed.RegenerationId));
        Assert.DoesNotContain(await w.JobsAsync(f.Tree.Id), j => j.RegenerationId == seedRegeneration && j.Status == JobStatus.Queued);
        Assert.NotNull((await w.NodeOfAsync(f["A1"].Id)).RegenerationId);
    }

    // --- Failure and retry ---------------------------------------------------

    [Fact]
    public async Task AFailedRegenerationLeavesEverythingBelowAsItWasAndRetryRunsItAgain()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var f = await TreeAsync(w, depth: 3);
        await SetAsync(w, f["A11"].Id, pinned: true);
        var below = await BelowSnapshotAsync(f, f["A"].Id);
        var count = await w.NodeCountAsync(f.User);
        Assert.Equal(EditOutcome.Accepted, (await EditAsync(f, "A")).Outcome);
        var regeneration = (await w.NodeOfAsync(f["A"].Id)).RegenerationId;

        // A's job saves a staged child; A1's job fails.
        var claimed = new List<ClaimedJob>();
        while (await w.Store.ClaimAsync(Ct) is { } job)
        {
            claimed.Add(job);
        }
        Assert.Equal(SaveOutcome.Saved, await w.Store.SaveAsync(claimed.Single(j => j.ParentNodeId == f["A"].Id), Children(1), Ct));
        Assert.True(await w.Store.FailAsync(claimed.Single(j => j.ParentNodeId == f["A1"].Id), "malformed", "Something went wrong.", Ct));

        var a = await w.NodeOfAsync(f["A"].Id);
        Assert.Equal((NodeStatus.Error, "Something went wrong.", regeneration, RegenerationKind.Edit), (a.Status, a.Error, a.RegenerationId, a.RegenerationKind));
        Assert.Equal(below, await BelowSnapshotAsync(f, f["A"].Id));
        Assert.Empty(await StagedAsync(f));
        Assert.Equal(count, await w.NodeCountAsync(f.User));
        Assert.DoesNotContain(await w.JobsAsync(f.Tree.Id), j => j.Status is JobStatus.Queued or JobStatus.Running);

        // Retry runs the edit's regeneration again.
        await using (var ctx = w.NewContext())
        {
            var retried = await w.Service(ctx).RetryAsync(f.User, f.Tree.Id, f["A"].Id, Ct);
            Assert.Equal(new GenerationResult(GenerationOutcome.Accepted, new Projection(4, 3)), retried);
        }
        Assert.Equal(3, await RunAllAsync(w));
        Assert.Equal(["A1", "A11"], (await VisibleAsync(f)).Where(n => n.Stale).Select(n => n.Title).Order());
        a = await w.NodeOfAsync(f["A"].Id);
        Assert.Equal((NodeStatus.Ready, (string?)null, (Guid?)null), (a.Status, a.Error, a.RegenerationId));

        // A node that isn't failed can't be retried.
        await using (var ctx = w.NewContext())
        {
            Assert.Equal(new EditResult(EditOutcome.Conflict, Message: GenerationService.NotFailed),
                await Editing(ctx, w).RetryAsync(f.User, f.Tree.Id, f["A"].Id, RegenerationKind.Edit, Ct));
        }
    }

    [Fact]
    public async Task AFailedRerollRetriesAsARerollAndMarksNothingStale()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var f = await TreeAsync(w);
        await SetAsync(w, f["A1"].Id, pinned: true);
        Assert.Equal(new RegenerationSize(1, 1, 1), (await RerollAsync(f, "A")).Size);
        var job = await w.Store.ClaimAsync(Ct);
        Assert.True(await w.Store.FailAsync(job!, "r", "m", Ct));
        Assert.Equal(RegenerationKind.Reroll, (await w.NodeOfAsync(f["A"].Id)).RegenerationKind);
        await using (var ctx = w.NewContext())
        {
            Assert.Equal(GenerationOutcome.Accepted, (await w.Service(ctx).RetryAsync(f.User, f.Tree.Id, f["A"].Id, Ct)).Outcome);
        }
        Assert.Equal(1, await RunAllAsync(w));
        Assert.DoesNotContain(await VisibleAsync(f), n => n.Stale);
        Assert.Equal(("A", 1), ((await w.NodeOfAsync(f["A"].Id)).Title, (await w.NodeOfAsync(f["A"].Id)).Version));
    }

    [Fact]
    public async Task AJobWhoseParentChangedFailsItsRegeneration()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var f = await TreeAsync(w);
        await EditAsync(f, "A");
        var job = await w.Store.ClaimAsync(Ct);
        await using (var ctx = w.NewContext())
        {
            await ctx.Nodes.Where(n => n.Id == f["A"].Id).ExecuteUpdateAsync(s => s.SetProperty(n => n.Version, 9), Ct);
        }
        Assert.Equal(SaveOutcome.Stale, await w.Store.SaveAsync(job!, Children(2), Ct));
        var a = await w.NodeOfAsync(f["A"].Id);
        Assert.Equal((NodeStatus.Error, GenerationMessages.Failed), (a.Status, a.Error));
        Assert.Equal(7, await w.NodeCountAsync(f.User));
        Assert.Equal(2, (await w.ChildrenAsync(f["A"].Id)).Count);
    }

    [Fact]
    public async Task AnAbandonedRegenerationJobGoesBackInTheQueueOrFailsTheRegeneration()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var f = await TreeAsync(w);
        await EditAsync(f, "A");
        var job = await w.Store.ClaimAsync(Ct);
        await using (var ctx = w.NewContext())
        {
            await ctx.GenerationJobs.Where(j => j.Id == job!.Id).ExecuteUpdateAsync(s => s.SetProperty(j => j.LeaseExpiresAt, DateTimeOffset.UtcNow.AddMinutes(-1)).SetProperty(j => j.Attempts, 1), Ct);
        }
        Assert.Equal(1, await w.Store.SweepAbandonedAsync(Ct));
        Assert.Equal((JobStatus.Queued, NodeStatus.Pending), ((await w.JobOfAsync(job!.Id)).Status, (await w.NodeOfAsync(f["A"].Id)).Status));

        var again = await w.Store.ClaimAsync(Ct);
        await using (var ctx = w.NewContext())
        {
            await ctx.GenerationJobs.Where(j => j.Id == again!.Id).ExecuteUpdateAsync(s => s.SetProperty(j => j.LeaseExpiresAt, DateTimeOffset.UtcNow.AddMinutes(-1)).SetProperty(j => j.Attempts, JobStore.MaxCallsPerJob), Ct);
        }
        Assert.Equal(1, await w.Store.SweepAbandonedAsync(Ct));
        var a = await w.NodeOfAsync(f["A"].Id);
        Assert.Equal((NodeStatus.Error, GenerationMessages.Interrupted), (a.Status, a.Error));
        Assert.Equal(JobStatus.Failed, (await w.JobOfAsync(job.Id)).Status);
        Assert.Equal(2, (await w.ChildrenAsync(f["A"].Id)).Count);
    }

    [Fact]
    public async Task DeletingTheKeyStopsARegenerationAndDiscardsItsStagedNodes()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var f = await TreeAsync(w, depth: 3);
        await EditAsync(f, "A");
        var job = await w.Store.ClaimAsync(Ct);
        Assert.Equal(SaveOutcome.Saved, await w.Store.SaveAsync(job!, Children(2), Ct));
        Assert.Equal(2, (await StagedAsync(f)).Count);
        var normal = await w.JobAsync(f.Tree, f["B1"]);
        await using (var ctx = w.NewContext())
        {
            await using var tx = await ctx.Database.BeginTransactionAsync(Ct);
            await JobStore.CancelUserJobsAsync(ctx, f.User, Ct);
            await tx.CommitAsync(Ct);
        }
        Assert.Empty(await StagedAsync(f));
        Assert.Equal(15, await w.NodeCountAsync(f.User));
        Assert.Equal((NodeStatus.Error, GenerationMessages.KeyDeleted), ((await w.NodeOfAsync(f["A"].Id)).Status, (await w.NodeOfAsync(f["A"].Id)).Error));
        Assert.Equal((NodeStatus.Error, GenerationMessages.KeyDeleted), ((await w.NodeOfAsync(f["B1"].Id)).Status, (await w.NodeOfAsync(f["B1"].Id)).Error));
        Assert.Equal(JobStatus.Cancelled, (await w.JobOfAsync(normal.Id)).Status);
    }

    [Fact]
    public async Task AKeptNodeThatWasWaitingOrHadFailedIsReadyOnceTheRegenerationRefillsIt()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var f = await TreeAsync(w, depth: 3);
        await SetAsync(w, f["A11"].Id, pinned: true);
        await SetAsync(w, f["A1"].Id, status: NodeStatus.Error, regeneration: Guid.NewGuid());
        Assert.Equal(EditOutcome.Accepted, (await EditAsync(f, "A")).Outcome);
        Assert.Equal(NodeStatus.Error, (await w.NodeOfAsync(f["A1"].Id)).Status);
        Assert.Equal(3, await RunAllAsync(w));
        var a1 = await w.NodeOfAsync(f["A1"].Id);
        Assert.Equal((NodeStatus.Ready, (string?)null, (Guid?)null, (RegenerationKind?)null, true), (a1.Status, a1.Error, a1.RegenerationId, a1.RegenerationKind, a1.Stale));
    }

    [Fact]
    public async Task ARegenerationWhoseRootIsGoneEndsWithNothingAdded()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var f = await TreeAsync(w, depth: 3);
        await EditAsync(f, "A");
        var job = await w.Store.ClaimAsync(Ct);
        Assert.Equal(SaveOutcome.Saved, await w.Store.SaveAsync(job!, Children(2), Ct));
        var regeneration = (await w.NodeOfAsync(f["A"].Id)).RegenerationId!.Value;
        await using (var ctx = w.NewContext())
        {
            Assert.NotEqual(TreeOutcome.NotFound, (await new TreeService(ctx, TimeProvider.System).DeleteNodeAsync(f.User, f.Tree.Id, f["A"].Id, Ct)).Outcome);
        }
        Assert.Empty(await StagedAsync(f));
        Assert.Equal(await w.RowsAsync(f.User), await w.NodeCountAsync(f.User));
        await using (var ctx = w.NewContext())
        {
            Assert.Empty(await Regenerations.CompleteAsync(ctx, f.User, f.Tree.Id, regeneration, Ct));
            Assert.False(await Regenerations.IsRunningAsync(ctx, regeneration, Ct));
        }
        // The staged node's job finds no input: its root is gone.
        var orphan = await w.Store.ClaimAsync(Ct);
        Assert.Null(orphan);
    }

    [Fact]
    public async Task DeletingATreeMidRegenerationCountsItsStagedNodes()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var f = await TreeAsync(w, depth: 3);
        await EditAsync(f, "A");
        var job = await w.Store.ClaimAsync(Ct);
        Assert.Equal(SaveOutcome.Saved, await w.Store.SaveAsync(job!, Children(2), Ct));
        await using var ctx = w.NewContext();
        Assert.Equal(TreeOutcome.Ok, await new TreeService(ctx, TimeProvider.System).DeleteTreeAsync(f.User, f.Tree.Id, Ct));
        Assert.Equal(0, await w.NodeCountAsync(f.User));
    }

    // --- Reroll, pin, keep, preview ---------------------------------------------

    [Fact]
    public async Task ARerollLeavesTheNodeAsItWasAndMarksNothingStale()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var f = await TreeAsync(w);
        await SetAsync(w, f["A1"].Id, pinned: true);
        var result = await RerollAsync(f, "A");
        Assert.Equal((EditOutcome.Accepted, new RegenerationSize(1, 1, 1), "A", 1, "generated", "pending"),
            (result.Outcome, result.Size, result.Node!.Title, result.Node.Version, result.Node.Origin, result.Node.Status));
        Assert.Equal(RegenerationKind.Reroll, (await w.NodeOfAsync(f["A"].Id)).RegenerationKind);
        Assert.Equal(1, await RunAllAsync(w));
        Assert.DoesNotContain(await VisibleAsync(f), n => n.Stale);
        Assert.Equal(["A1", "New0 1"], (await w.ChildrenAsync(f["A"].Id)).Select(c => c.Title));
    }

    [Fact]
    public async Task ARerollNeedsAReadyNodeAboveTheDepthWithGeneratedChildren()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var f = await TreeAsync(w);
        var custom = await w.NodeAsync(f.Tree, f["B"], NodeOrigin.Custom, title: "C");
        f.Nodes["C"] = custom;
        var lonely = await w.NodeAsync(f.Tree, f.Seed, title: "L");
        f.Nodes["L"] = lonely;
        await w.NodeAsync(f.Tree, lonely, NodeOrigin.Custom);
        var before = await w.SnapshotAsync(f.User);

        Assert.Equal(new EditResult(EditOutcome.TooDeep, Depth: 2), await RerollAsync(f, "A1"));
        Assert.Equal(new EditResult(EditOutcome.Conflict, Message: EditingService.NothingToReroll), await RerollAsync(f, "L"));
        Assert.Equal(new EditResult(EditOutcome.NotFound), await RerollAsync(f, "A", await w.UserAsync()));
        Assert.Equal(before, await w.SnapshotAsync(f.User));
        await SetAsync(w, f["A"].Id, status: NodeStatus.Generating);
        Assert.Equal(new EditResult(EditOutcome.Conflict, Message: EditingService.NotReady), await RerollAsync(f, "A"));
        // B has one custom child among its generated ones: the generated ones are rerolled.
        Assert.Equal(new RegenerationSize(2, 1, 2), (await RerollAsync(f, "B")).Size);
    }

    [Fact]
    public async Task PinningAndKeepingChangeOnlyTheirFlagAndNeedNoKey()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var f = await TreeAsync(w, withKey: false);
        var custom = await w.NodeAsync(f.Tree, f["A"], NodeOrigin.Custom);
        await using var ctx = w.NewContext();
        var editing = Editing(ctx, w);

        var pinned = await editing.PinAsync(f.User, f.Tree.Id, f["A"].Id, true, Ct);
        Assert.Equal((EditOutcome.Ok, true, "A", 1), (pinned.Outcome, pinned.Node!.Pinned, pinned.Node.Title, pinned.Node.Depth));
        Assert.True((await editing.PinAsync(f.User, f.Tree.Id, f["A"].Id, true, Ct)).Node!.Pinned);
        Assert.True((await w.NodeOfAsync(f["A"].Id)).Pinned);
        Assert.False((await editing.PinAsync(f.User, f.Tree.Id, f["A1"].Id, false, Ct)).Node!.Pinned);
        Assert.False((await editing.PinAsync(f.User, f.Tree.Id, f["A"].Id, false, Ct)).Node!.Pinned);
        Assert.False((await w.NodeOfAsync(f["A"].Id)).Pinned);
        Assert.Equal(new EditResult(EditOutcome.Invalid, Message: EditingService.CantPin), await editing.PinAsync(f.User, f.Tree.Id, f.Seed.Id, true, Ct));
        Assert.Equal(new EditResult(EditOutcome.Invalid, Message: EditingService.CantPin), await editing.PinAsync(f.User, f.Tree.Id, custom.Id, true, Ct));
        Assert.Equal(new EditResult(EditOutcome.NotFound), await editing.PinAsync(await w.UserAsync(), f.Tree.Id, f["A"].Id, true, Ct));
        Assert.Equal(new EditResult(EditOutcome.NotFound), await editing.PinAsync(f.User, f.Tree.Id, Guid.NewGuid(), true, Ct));

        Assert.Equal(new EditResult(EditOutcome.Conflict, Message: EditingService.NotStale), await editing.KeepAsync(f.User, f.Tree.Id, f["A1"].Id, Ct));
        await SetAsync(w, f["A1"].Id, stale: true);
        await using var fresh = w.NewContext();
        var kept = await Editing(fresh, w).KeepAsync(f.User, f.Tree.Id, f["A1"].Id, Ct);
        Assert.Equal((EditOutcome.Ok, false, 2), (kept.Outcome, kept.Node!.Stale, kept.Node.Depth));
        Assert.False((await w.NodeOfAsync(f["A1"].Id)).Stale);
        Assert.Equal(new EditResult(EditOutcome.NotFound), await editing.KeepAsync(f.User, Guid.NewGuid(), f["A1"].Id, Ct));
        Assert.Equal(7 + 1, await w.NodeCountAsync(f.User));
    }

    [Fact]
    public async Task EditingAStaleNodeClearsItsFlag()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var f = await TreeAsync(w);
        await SetAsync(w, f["A1"].Id, stale: true);
        var result = await EditAsync(f, "A1");
        Assert.False(result.Node!.Stale);
        Assert.False((await w.NodeOfAsync(f["A1"].Id)).Stale);
    }

    [Fact]
    public async Task ThePreviewIsTheSizeOfAnEditNowAndChangesNothing()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var f = await TreeAsync(w, depth: 3);
        await SetAsync(w, f["A11"].Id, pinned: true);
        var before = await w.SnapshotAsync(f.User);
        await using var ctx = w.NewContext();
        var editing = Editing(ctx, w);
        Assert.Equal(new RegenerationSize(4, 3, 4), await editing.PreviewAsync(f.User, f.Tree.Id, f["A"].Id, Ct));
        Assert.Equal(new RegenerationSize(0, 0, 0), await editing.PreviewAsync(f.User, f.Tree.Id, f["A11"].Id, Ct));
        Assert.Null(await editing.PreviewAsync(await w.UserAsync(), f.Tree.Id, f["A"].Id, Ct));
        Assert.Null(await editing.PreviewAsync(f.User, f.Tree.Id, Guid.NewGuid(), Ct));
        Assert.Equal(before, await w.SnapshotAsync(f.User));
    }

    [Fact]
    public async Task TheRegenerationHelpersCheckTheirArguments()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var f = await TreeAsync(w);
        await using var ctx = w.NewContext();
        await Assert.ThrowsAsync<ArgumentNullException>(() => Regenerations.PlanNodesAsync(null!, f.Tree.Id, Ct));
        Assert.Throws<ArgumentNullException>(() => Regenerations.ShapeOf(null!));
        Assert.Equal(new PlanShape(2, 2, GenerationMode.Full), Regenerations.ShapeOf(f.Tree));
        await Assert.ThrowsAsync<ArgumentNullException>(() => Regenerations.CancelAtOrBelowAsync(null!, f.User, f.Tree.Id, f.Seed.Id, Ct));
        await Assert.ThrowsAsync<ArgumentNullException>(() => Regenerations.CompleteAsync(null!, f.User, f.Tree.Id, Guid.NewGuid(), Ct));
        await Assert.ThrowsAsync<ArgumentNullException>(() => Regenerations.FailAsync(null!, f.User, f.Tree.Id, Guid.NewGuid(), "m", Ct));
        await Assert.ThrowsAsync<ArgumentNullException>(() => Regenerations.IsRunningAsync(null!, Guid.NewGuid(), Ct));
        var plan = RegenerationPlan.For(await Regenerations.PlanNodesAsync(ctx, f.Tree.Id, Ct), Regenerations.ShapeOf(f.Tree), f["A"].Id);
        var node = new Node();
        await Assert.ThrowsAsync<ArgumentNullException>(() => Regenerations.StartAsync(null!, f.User, f.Tree, node, plan, RegenerationKind.Edit, DateTimeOffset.UtcNow, Ct));
        await Assert.ThrowsAsync<ArgumentNullException>(() => Regenerations.StartAsync(ctx, f.User, null!, node, plan, RegenerationKind.Edit, DateTimeOffset.UtcNow, Ct));
        await Assert.ThrowsAsync<ArgumentNullException>(() => Regenerations.StartAsync(ctx, f.User, f.Tree, null!, plan, RegenerationKind.Edit, DateTimeOffset.UtcNow, Ct));
        await Assert.ThrowsAsync<ArgumentNullException>(() => Regenerations.StartAsync(ctx, f.User, f.Tree, node, null!, RegenerationKind.Edit, DateTimeOffset.UtcNow, Ct));
        Assert.Throws<ArgumentNullException>(() => TreeService.ToDto(null!, 0));
    }
}
