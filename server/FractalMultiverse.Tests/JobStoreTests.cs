using Microsoft.AspNetCore.DataProtection;
using FractalMultiverse.Api.Domain;
using FractalMultiverse.Api.Generation;
using Microsoft.EntityFrameworkCore;

namespace FractalMultiverse.Tests;

/// <summary>The generation_jobs queue against real Postgres (tests/acceptance/README.md, "Jobs", "Restarts").</summary>
public class JobStoreTests(GenerationDatabase database) : IClassFixture<GenerationDatabase>
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static GeneratedChild Child(int i) => new($"Child {i}", $"Summary {i}", $"Year {i}", i * 1.5, $"Divergence {i}");

    private static IReadOnlyList<GeneratedChild> Children(int n) => [.. Enumerable.Range(1, n).Select(Child)];

    private static async Task<ClaimedJob> ClaimOneAsync(GenerationWorld w) =>
        await w.Store.ClaimAsync(Ct) ?? throw new InvalidOperationException("Nothing was claimed.");

    /// <summary>Sets a running job's lease to have run out.</summary>
    private static async Task ExpireAsync(GenerationWorld w, Guid job, bool clear = false)
    {
        await using var ctx = w.NewContext();
        DateTimeOffset? past = clear ? null : DateTimeOffset.UtcNow.AddMinutes(-1);
        await ctx.GenerationJobs.Where(j => j.Id == job).ExecuteUpdateAsync(s => s.SetProperty(j => j.LeaseExpiresAt, past), Ct);
    }

    // --- Claiming ---------------------------------------------------------

    [Fact]
    public async Task AnEmptyQueueHasNothingToClaim()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        Assert.Null(await w.Store.ClaimAsync(Ct));
    }

    [Fact]
    public async Task TheOldestQueuedJobIsClaimedWithALeaseAndItsParentShowsGenerating()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user, breadth: 3, depth: 3);
        var child = await w.NodeAsync(tree, seed);
        var now = DateTimeOffset.UtcNow;
        var newer = await w.JobAsync(tree, child, createdAt: now);
        var older = await w.JobAsync(tree, seed, levels: 3, createdAt: now.AddSeconds(-5), attempts: 1);
        await w.JobAsync(tree, seed, status: JobStatus.Done, createdAt: now.AddSeconds(-10));

        var claimed = await ClaimOneAsync(w);

        Assert.Equal((older.Id, tree.Id, seed.Id, 1, 1, 3, user), (claimed.Id, claimed.TreeId, claimed.ParentNodeId, claimed.ParentVersion, claimed.Attempts, claimed.Levels, claimed.UserId));
        var job = await w.JobOfAsync(older.Id);
        Assert.Equal((JobStatus.Running, claimed.Token), (job.Status, job.ClaimToken));
        Assert.InRange(job.LeaseExpiresAt!.Value, DateTimeOffset.UtcNow.AddSeconds(15), DateTimeOffset.UtcNow.AddSeconds(25));
        Assert.Equal(NodeStatus.Generating, (await w.NodeOfAsync(seed.Id)).Status);
        Assert.Equal(JobStatus.Queued, (await w.JobOfAsync(newer.Id)).Status);
        Assert.Equal(newer.Id, (await ClaimOneAsync(w)).Id);
        Assert.Null(await w.Store.ClaimAsync(Ct));
    }

    [Fact]
    public async Task AParentThatIsNotPendingKeepsItsStatusWhenClaimed()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user);
        await w.JobAsync(tree, seed);
        await using (var ctx = w.NewContext())
        {
            await ctx.Nodes.Where(n => n.Id == seed.Id).ExecuteUpdateAsync(s => s.SetProperty(n => n.Status, NodeStatus.Error), Ct);
        }
        await ClaimOneAsync(w);
        Assert.Equal(NodeStatus.Error, (await w.NodeOfAsync(seed.Id)).Status);
    }

    [Fact]
    public async Task AUserWithFourRunningJobsWaitsWhileOtherUsersJobsAreClaimed()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var busy = await w.UserAsync();
        var other = await w.UserAsync(key: "sk-ant-FIXTURE-other-0004");
        var (tree, seed) = await w.TreeAsync(busy, breadth: 5);
        var (theirs, theirSeed) = await w.TreeAsync(other);
        var start = DateTimeOffset.UtcNow.AddMinutes(-1);
        for (var i = 0; i < 6; i++)
        {
            await w.JobAsync(tree, seed, createdAt: start.AddSeconds(i));
        }
        var late = await w.JobAsync(theirs, theirSeed, createdAt: start.AddSeconds(30));

        var claims = new List<ClaimedJob>();
        for (var i = 0; i < 5; i++)
        {
            claims.Add(await ClaimOneAsync(w));
        }
        Assert.Null(await w.Store.ClaimAsync(Ct));
        Assert.Equal([busy, busy, busy, busy, other], claims.Select(c => c.UserId));
        Assert.Equal(late.Id, claims[4].Id);
        Assert.Equal(JobStore.MaxRunningPerUser, 4);

        // When one of them ends, the next is claimed.
        await w.Store.FailAsync(claims[0], "done", "msg", Ct);
        Assert.Equal(busy, (await ClaimOneAsync(w)).UserId);
    }

    // --- Attempts and leases ----------------------------------------------

    [Fact]
    public async Task EachCallIsCountedBeforeItIsMadeAndAJobGetsTwo()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user);
        await w.JobAsync(tree, seed);
        var job = await ClaimOneAsync(w);
        await ExpireAsync(w, job.Id);

        Assert.Equal(1, await w.Store.BeginAttemptAsync(job, Ct));
        Assert.True((await w.JobOfAsync(job.Id)).LeaseExpiresAt > DateTimeOffset.UtcNow.AddSeconds(15), "starting a call renews the lease");
        Assert.Equal(2, await w.Store.BeginAttemptAsync(job, Ct));
        Assert.Null(await w.Store.BeginAttemptAsync(job, Ct));
        Assert.Equal(2, (await w.JobOfAsync(job.Id)).Attempts);
        Assert.Equal(JobStore.MaxCallsPerJob, 2);
    }

    [Fact]
    public async Task OnlyTheWorkerHoldingTheJobCanCallRenewSaveOrFail()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user);
        await w.JobAsync(tree, seed);
        var job = await ClaimOneAsync(w);
        var impostor = job with { Token = Guid.NewGuid() };
        var snapshot = await w.SnapshotAsync(user);

        Assert.Null(await w.Store.BeginAttemptAsync(impostor, Ct));
        Assert.False(await w.Store.RenewAsync(impostor, Ct));
        Assert.Equal(SaveOutcome.Lost, await w.Store.SaveAsync(impostor, Children(2), Ct));
        Assert.False(await w.Store.FailAsync(impostor, "r", "m", Ct));
        Assert.Equal(snapshot, await w.SnapshotAsync(user));

        await ExpireAsync(w, job.Id);
        Assert.True(await w.Store.RenewAsync(job, Ct));
        Assert.True((await w.JobOfAsync(job.Id)).LeaseExpiresAt > DateTimeOffset.UtcNow.AddSeconds(15));
    }

    [Fact]
    public async Task ACancelledJobCanNoLongerBeCalledRenewedSavedOrFailed()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user);
        await w.JobAsync(tree, seed);
        var job = await ClaimOneAsync(w);
        await using (var ctx = w.NewContext())
        {
            await JobStore.CancelUserJobsAsync(ctx, user, Ct);
        }
        Assert.Null(await w.Store.BeginAttemptAsync(job, Ct));
        Assert.False(await w.Store.RenewAsync(job, Ct));
        Assert.Equal(SaveOutcome.Lost, await w.Store.SaveAsync(job, Children(2), Ct));
        Assert.False(await w.Store.FailAsync(job, "r", "m", Ct));
        Assert.Empty(await w.ChildrenAsync(seed.Id));
        Assert.Equal(1, await w.NodeCountAsync(user));
        var stored = await w.JobOfAsync(job.Id);
        Assert.Equal((JobStatus.Cancelled, (Guid?)null, (DateTimeOffset?)null), (stored.Status, stored.ClaimToken, stored.LeaseExpiresAt));
    }

    // --- Context -----------------------------------------------------------

    [Fact]
    public async Task AJobsInputIsItsBranchItsParentsChildrenTheFamilyAndTheEncryptedKey()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user, breadth: 3, depth: 4, model: ModelFamily.Opus);
        var a = await w.NodeAsync(tree, seed, title: "A");
        await w.NodeAsync(tree, seed, title: "Sibling of A");
        var b = await w.NodeAsync(tree, a, title: "B");
        await w.NodeAsync(tree, b, title: "Second child", sortOrder: 1);
        await w.NodeAsync(tree, b, origin: NodeOrigin.Custom, title: "First child", sortOrder: 0);
        await w.JobAsync(tree, b);
        var job = await ClaimOneAsync(w);

        var input = await w.Store.LoadInputAsync(job, Ct);

        Assert.NotNull(input);
        Assert.Equal(ModelFamily.Opus, input.Family);
        Assert.Equal(GenerationWorld.Key, w.Protection.CreateProtector(FractalMultiverse.Api.ApiKeys.ApiKeyService.ProtectorPurpose).Unprotect(input.EncryptedKey));
        var c = input.Context;
        Assert.Equal(("Fixture tree", "A synthetic seed event.", TimeMode.Fixed, 10.0, 1.0, 2.0, 30, 3),
            (c.SeedTitle, c.SeedText, c.TimeMode, c.TimeStep, c.MinJump, c.MaxJump, c.Tone, c.Count));
        Assert.Equal(["A", "B"], c.Branch.Select(n => n.Title));
        Assert.Equal(["First child", "Second child"], c.ExistingChildren.Select(n => n.Title));
        Assert.Equal(new PromptNode("A", "A summary.", "A divergence."), c.Branch[0]);
    }

    [Fact]
    public async Task AJobWhoseKeyOrTreeIsGoneHasNoInput()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user);
        await w.JobAsync(tree, seed);
        var job = await ClaimOneAsync(w);
        await using var ctx = w.NewContext();
        await ctx.ApiKeys.Where(k => k.UserId == user).ExecuteDeleteAsync(Ct);
        Assert.Null(await w.Store.LoadInputAsync(job, Ct));
        Assert.Null(await w.Store.LoadInputAsync(job with { TreeId = Guid.NewGuid() }, Ct));
    }

    private static Tree TreeOf() => new() { Id = Guid.NewGuid(), Breadth = 2, Depth = 3, Title = "T" };

    private static Node N(Guid id, Guid? parent, string title, int version = 1) =>
        new() { Id = id, ParentId = parent, Title = title, Summary = $"{title} summary", Divergence = $"{title} divergence", Version = version };

    [Fact]
    public void TheContextNeedsTheParentAtTheJobsVersionASeedAndAnUnbrokenBranch()
    {
        var tree = TreeOf();
        var (seed, a, b) = (Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid());
        var nodes = new[] { N(seed, null, "Seed"), N(a, seed, "A"), N(b, a, "B", version: 2) };
        Assert.NotNull(JobStore.BuildContext(tree, nodes, b, 2));
        Assert.Null(JobStore.BuildContext(tree, nodes, b, 1)); // edited since
        Assert.Null(JobStore.BuildContext(tree, nodes, Guid.NewGuid(), 1)); // gone
        Assert.Null(JobStore.BuildContext(tree, [N(a, seed, "A"), N(b, a, "B")], b, 1)); // no seed
        Assert.Null(JobStore.BuildContext(tree, [N(seed, null, "Seed"), N(b, a, "B")], b, 1)); // a broken branch
        Assert.Throws<ArgumentNullException>(() => JobStore.BuildContext(null!, nodes, b, 2));
        Assert.Throws<ArgumentNullException>(() => JobStore.BuildContext(tree, null!, b, 2));
    }

    [Fact]
    public void TheSeedsOwnContextHasAnEmptyBranch()
    {
        var seed = Guid.NewGuid();
        var context = JobStore.BuildContext(TreeOf(), [N(seed, null, "Seed")], seed, 1)!;
        Assert.Empty(context.Branch);
        Assert.Equal(("Seed", "Seed summary", 2), (context.SeedTitle, context.SeedText, context.Count));
    }

    [Fact]
    public void ABranchThatLoopsHasNoContext()
    {
        var (seed, a, b) = (Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid());
        Assert.Null(JobStore.BuildContext(TreeOf(), [N(seed, null, "Seed"), N(a, b, "A"), N(b, a, "B")], b, 1));
    }

    // --- Saving -------------------------------------------------------------

    [Fact]
    public async Task ALastLevelJobSavesReadyChildrenAfterExistingOnesAndEnds()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user, breadth: 2, depth: 1);
        await w.NodeAsync(tree, seed, origin: NodeOrigin.Custom, title: "Custom", sortOrder: 4);
        await w.JobAsync(tree, seed);
        var job = await ClaimOneAsync(w);
        await using (var ctx = w.NewContext())
        {
            await ctx.Nodes.Where(n => n.Id == seed.Id).ExecuteUpdateAsync(s => s.SetProperty(n => n.Error, "stale message"), Ct);
        }
        var before = DateTimeOffset.UtcNow.AddSeconds(-1);

        Assert.Equal(SaveOutcome.Saved, await w.Store.SaveAsync(job, Children(2), Ct));

        var children = await w.ChildrenAsync(seed.Id);
        Assert.Equal(["Custom", "Child 1", "Child 2"], children.Select(c => c.Title));
        var first = children[1];
        Assert.Equal((tree.Id, "Summary 1", "Year 1", 1.5, "Divergence 1", NodeOrigin.Generated, NodeStatus.Ready, false, 1, 5),
            (first.TreeId, first.Summary, first.TimeLabel, first.TimeOffset, first.Divergence, first.Origin, first.Status, first.Pinned, first.Version, first.SortOrder));
        Assert.Equal(6, children[2].SortOrder);
        Assert.True(first.CreatedAt >= before);
        Assert.Equal(4, await w.NodeCountAsync(user));
        Assert.Equal(await w.RowsAsync(user), await w.NodeCountAsync(user));
        var parent = await w.NodeOfAsync(seed.Id);
        Assert.Equal((NodeStatus.Ready, (string?)null), (parent.Status, parent.Error));
        var stored = await w.JobOfAsync(job.Id);
        Assert.Equal((JobStatus.Done, (string?)null, (Guid?)null, (DateTimeOffset?)null), (stored.Status, stored.Error, stored.ClaimToken, stored.LeaseExpiresAt));
        Assert.Single(await w.JobsAsync(tree.Id));
        await using var read = w.NewContext();
        Assert.True((await read.Trees.SingleAsync(t => t.Id == tree.Id, Ct)).UpdatedAt >= before);
    }

    [Fact]
    public async Task AJobWithLevelsBelowSavesPendingChildrenWithAJobEachForTheRest()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user, breadth: 3, depth: 3);
        await w.JobAsync(tree, seed, levels: 3);
        var job = await ClaimOneAsync(w);

        Assert.Equal(SaveOutcome.Saved, await w.Store.SaveAsync(job, Children(3), Ct));

        var children = await w.ChildrenAsync(seed.Id);
        Assert.All(children, c => Assert.Equal(NodeStatus.Pending, c.Status));
        var queued = (await w.JobsAsync(tree.Id)).Where(j => j.Id != job.Id).ToList();
        Assert.Equal(children.Select(c => c.Id).Order(), queued.Select(j => j.ParentNodeId).Order());
        Assert.All(queued, j => Assert.Equal((JobStatus.Queued, 2, 1, 0), (j.Status, j.Levels, j.ParentVersion, j.Attempts)));
        Assert.Equal(NodeStatus.Ready, (await w.NodeOfAsync(seed.Id)).Status);
        // The reservation carries on: 3 saved, 3 × (3 + 9) still reserved, as the start reserved 39.
        await using var ctx = w.NewContext();
        Assert.Equal(36, await GenerationQuota.ReservedAsync(ctx, user, Ct));
    }

    [Fact]
    public async Task AResultForAParentEditedSinceIsDiscardedAndTheJobFails()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user);
        await w.JobAsync(tree, seed, levels: 2);
        var job = await ClaimOneAsync(w);
        await using (var ctx = w.NewContext())
        {
            await ctx.Nodes.Where(n => n.Id == seed.Id).ExecuteUpdateAsync(s => s.SetProperty(n => n.Version, 2), Ct);
        }

        Assert.Equal(SaveOutcome.Stale, await w.Store.SaveAsync(job, Children(2), Ct));

        Assert.Empty(await w.ChildrenAsync(seed.Id));
        Assert.Equal(1, await w.NodeCountAsync(user));
        var stored = await w.JobOfAsync(job.Id);
        Assert.Equal((JobStatus.Failed, "the parent changed or the node cap was reached before the save"), (stored.Status, stored.Error));
        Assert.Single(await w.JobsAsync(tree.Id));
        var parent = await w.NodeOfAsync(seed.Id);
        Assert.Equal((NodeStatus.Error, GenerationMessages.Failed), (parent.Status, parent.Error));
    }

    [Fact]
    public async Task AResultThatWouldGoOverTheCapIsDiscarded()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user);
        await w.JobAsync(tree, seed);
        var job = await ClaimOneAsync(w);
        await w.FillToAsync(user, Limits.NodesPerUser - 1);
        Assert.Equal(SaveOutcome.Stale, await w.Store.SaveAsync(job, Children(2), Ct));
        Assert.Equal(Limits.NodesPerUser - 1, await w.NodeCountAsync(user));
        Assert.Empty(await w.ChildrenAsync(seed.Id));

        // Exactly at the cap is fine.
        await w.JobAsync(tree, seed);
        Assert.Equal(SaveOutcome.Saved, await w.Store.SaveAsync(await ClaimOneAsync(w), Children(1), Ct));
        Assert.Equal(Limits.NodesPerUser, await w.NodeCountAsync(user));
        Assert.Equal(Limits.NodesPerUser, await w.RowsAsync(user));
    }

    [Fact]
    public async Task SavingAndFailingNeedAJob()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        await Assert.ThrowsAsync<ArgumentNullException>(() => w.Store.SaveAsync(null!, [], Ct));
        await Assert.ThrowsAsync<ArgumentNullException>(() => w.Store.SaveAsync(new ClaimedJob(Guid.Empty, Guid.Empty, Guid.Empty, 1, 0, 1, Guid.Empty, Guid.Empty), null!, Ct));
        await Assert.ThrowsAsync<ArgumentNullException>(() => w.Store.FailAsync(null!, "r", "m", Ct));
        await Assert.ThrowsAsync<ArgumentNullException>(() => w.Store.BeginAttemptAsync(null!, Ct));
        await Assert.ThrowsAsync<ArgumentNullException>(() => w.Store.RenewAsync(null!, Ct));
        await Assert.ThrowsAsync<ArgumentNullException>(() => w.Store.LoadInputAsync(null!, Ct));
        await Assert.ThrowsAsync<ArgumentNullException>(() => JobStore.CancelUserJobsAsync(null!, Guid.Empty, Ct));
    }

    // --- Failing ------------------------------------------------------------

    [Theory]
    [InlineData(NodeStatus.Generating, NodeStatus.Error)]
    [InlineData(NodeStatus.Pending, NodeStatus.Error)]
    [InlineData(NodeStatus.Ready, NodeStatus.Ready)]
    public async Task AFailedJobShowsItsMessageOnAParentThatWasWaitingForIt(NodeStatus parentBefore, NodeStatus parentAfter)
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user);
        await w.JobAsync(tree, seed);
        var job = await ClaimOneAsync(w);
        await using (var ctx = w.NewContext())
        {
            await ctx.Nodes.Where(n => n.Id == seed.Id).ExecuteUpdateAsync(s => s.SetProperty(n => n.Status, parentBefore), Ct);
        }

        Assert.True(await w.Store.FailAsync(job, "HTTP 500", "Shown to the user.", Ct));

        var stored = await w.JobOfAsync(job.Id);
        Assert.Equal((JobStatus.Failed, "HTTP 500", (Guid?)null, (DateTimeOffset?)null), (stored.Status, stored.Error, stored.ClaimToken, stored.LeaseExpiresAt));
        var parent = await w.NodeOfAsync(seed.Id);
        Assert.Equal(parentAfter, parent.Status);
        Assert.Equal(parentAfter == NodeStatus.Error ? "Shown to the user." : null, parent.Error);
    }

    // --- Abandoned jobs ------------------------------------------------------

    [Fact]
    public async Task AnAbandonedJobWithACallLeftIsQueuedAgainAndOneWithoutFails()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user, breadth: 2);
        var a = await w.NodeAsync(tree, seed);
        var b = await w.NodeAsync(tree, seed);
        var c = await w.NodeAsync(tree, seed);
        var start = DateTimeOffset.UtcNow.AddMinutes(-1);
        await w.JobAsync(tree, a, createdAt: start, attempts: 1);
        await w.JobAsync(tree, b, createdAt: start.AddSeconds(1), attempts: 2);
        await w.JobAsync(tree, c, createdAt: start.AddSeconds(2));
        var (ja, jb, jc) = (await ClaimOneAsync(w), await ClaimOneAsync(w), await ClaimOneAsync(w));
        await ExpireAsync(w, ja.Id);
        await ExpireAsync(w, jb.Id, clear: true); // no lease at all counts as run out

        Assert.Equal(2, await w.Store.SweepAbandonedAsync(Ct));

        var requeued = await w.JobOfAsync(ja.Id);
        Assert.Equal((JobStatus.Queued, 1, (string?)null, (Guid?)null, (DateTimeOffset?)null), (requeued.Status, requeued.Attempts, requeued.Error, requeued.ClaimToken, requeued.LeaseExpiresAt));
        Assert.Equal((NodeStatus.Pending, (string?)null), ((await w.NodeOfAsync(a.Id)).Status, (await w.NodeOfAsync(a.Id)).Error));
        var failed = await w.JobOfAsync(jb.Id);
        Assert.Equal((JobStatus.Failed, "abandoned: the worker stopped", (Guid?)null), (failed.Status, failed.Error, failed.ClaimToken));
        var bNode = await w.NodeOfAsync(b.Id);
        Assert.Equal((NodeStatus.Error, GenerationMessages.Interrupted), (bNode.Status, bNode.Error));
        Assert.Equal(JobStatus.Running, (await w.JobOfAsync(jc.Id)).Status);
        Assert.Equal(NodeStatus.Generating, (await w.NodeOfAsync(c.Id)).Status);

        // The old holder can't save what it had; the next claim resumes the job.
        Assert.Equal(SaveOutcome.Lost, await w.Store.SaveAsync(ja, Children(2), Ct));
        Assert.Equal(ja.Id, (await ClaimOneAsync(w)).Id);
        Assert.Equal(0, await w.Store.SweepAbandonedAsync(Ct));
    }

    [Fact]
    public async Task ARequeuedJobKeepsAnErrorItAlreadyHad()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user);
        await w.JobAsync(tree, seed);
        var job = await ClaimOneAsync(w);
        await using (var ctx = w.NewContext())
        {
            await ctx.GenerationJobs.Where(j => j.Id == job.Id).ExecuteUpdateAsync(s => s.SetProperty(j => j.Error, "earlier"), Ct);
        }
        await ExpireAsync(w, job.Id);
        await w.Store.SweepAbandonedAsync(Ct);
        Assert.Equal("earlier", (await w.JobOfAsync(job.Id)).Error);
    }

    // --- Cancelling ----------------------------------------------------------

    [Fact]
    public async Task DeletingAKeyCancelsEveryQueuedAndRunningJobOfThatUserOnly()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var other = await w.UserAsync(key: "sk-ant-FIXTURE-other-0005");
        var (tree, seed) = await w.TreeAsync(user, breadth: 3);
        var a = await w.NodeAsync(tree, seed);
        var done = await w.NodeAsync(tree, seed);
        var queued = await w.JobAsync(tree, seed);
        await w.JobAsync(tree, a);
        var running = await ClaimOneAsync(w);
        var finished = await w.JobAsync(tree, done, status: JobStatus.Done);
        await using (var ctx = w.NewContext())
        {
            await ctx.Nodes.Where(n => n.Id == done.Id).ExecuteUpdateAsync(s => s.SetProperty(n => n.Status, NodeStatus.Ready), Ct);
        }
        var (theirs, theirSeed) = await w.TreeAsync(other);
        var theirJob = await w.JobAsync(theirs, theirSeed);

        await using (var ctx = w.NewContext())
        {
            await JobStore.CancelUserJobsAsync(ctx, user, Ct);
        }

        foreach (var id in new[] { queued.Id, running.Id })
        {
            var job = await w.JobOfAsync(id);
            Assert.Equal((JobStatus.Cancelled, (Guid?)null, (DateTimeOffset?)null), (job.Status, job.ClaimToken, job.LeaseExpiresAt));
        }
        foreach (var node in new[] { seed.Id, a.Id })
        {
            var n = await w.NodeOfAsync(node);
            Assert.Equal((NodeStatus.Error, GenerationMessages.KeyDeleted), (n.Status, n.Error));
        }
        Assert.Equal(JobStatus.Done, (await w.JobOfAsync(finished.Id)).Status);
        Assert.Equal(NodeStatus.Ready, (await w.NodeOfAsync(done.Id)).Status);
        Assert.Equal(JobStatus.Queued, (await w.JobOfAsync(theirJob.Id)).Status);
        Assert.Equal(NodeStatus.Pending, (await w.NodeOfAsync(theirSeed.Id)).Status);
    }

    [Fact]
    public void TheLeaseOutlastsSeveralRenewals() =>
        Assert.True(JobStore.Lease >= 3 * GenerationWorker.RenewInterval);
}
