using System.Text.Json;
using FractalMultiverse.Api.Domain;
using FractalMultiverse.Api.Generation;
using Microsoft.EntityFrameworkCore;

namespace FractalMultiverse.Tests;

/// <summary>Starting, expanding and retrying generation against real Postgres (tests/acceptance/README.md, "Generation").</summary>
public class GenerationServiceTests(GenerationDatabase database) : IClassFixture<GenerationDatabase>
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static async Task<GenerationResult> WithAsync(GenerationWorld w, Func<GenerationService, Task<GenerationResult>> action)
    {
        await using var ctx = w.NewContext();
        return await action(w.Service(ctx));
    }

    private static Task<GenerationResult> StartAsync(GenerationWorld w, Guid user, Guid tree, string? key = null) =>
        WithAsync(w, s => s.StartAsync(user, tree, key, Ct));

    private static Task<GenerationResult> ExpandAsync(GenerationWorld w, Guid user, Guid tree, Guid node) =>
        WithAsync(w, s => s.ExpandAsync(user, tree, node, Ct));

    private static Task<GenerationResult> RetryAsync(GenerationWorld w, Guid user, Guid tree, Guid node) =>
        WithAsync(w, s => s.RetryAsync(user, tree, node, Ct));

    private static Task<bool> WokenAsync(GenerationWorld w) => w.Signal.WaitAsync(TimeSpan.FromMilliseconds(200), Ct);

    // --- Start ------------------------------------------------------------

    [Fact]
    public async Task StartingAFullTreeQueuesOneJobForTheWholeTreeAndMarksTheSeedPending()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user, breadth: 3, depth: 2);
        await using (var ctx = w.NewContext())
        {
            await ctx.Nodes.Where(n => n.Id == seed.Id).ExecuteUpdateAsync(s => s.SetProperty(n => n.Error, "old"), Ct);
        }
        var before = DateTimeOffset.UtcNow;

        var result = await StartAsync(w, user, tree.Id, "idem-1");

        Assert.Equal(new GenerationResult(GenerationOutcome.Accepted, new Projection(12, 4)), result);
        var job = Assert.Single(await w.JobsAsync(tree.Id));
        Assert.Equal((seed.Id, 1, JobStatus.Queued, 0, 2), (job.ParentNodeId, job.ParentVersion, job.Status, job.Attempts, job.Levels));
        Assert.InRange(job.CreatedAt, before.AddSeconds(-1), DateTimeOffset.UtcNow.AddSeconds(1));
        var stored = await w.NodeOfAsync(seed.Id);
        Assert.Equal((NodeStatus.Pending, (string?)null), (stored.Status, stored.Error));
        await using var read = w.NewContext();
        var t = await read.Trees.AsNoTracking().SingleAsync(x => x.Id == tree.Id, Ct);
        Assert.Equal("idem-1", t.GenerationKey);
        Assert.True(t.UpdatedAt >= before.AddSeconds(-1));
        Assert.True(await WokenAsync(w), "the worker was woken");
        Assert.Equal(1, await w.NodeCountAsync(user)); // nodes are counted when saved, not when reserved
    }

    [Theory]
    [InlineData(3, 2, 6, 3)]
    [InlineData(1, 1, 2, 1)]
    [InlineData(5, 2, 6, 3)]
    public async Task StartingALazyTreeQueuesItsFirstTwoLevelsOrOne(int depth, int levels, int nodes, int calls)
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, _) = await w.TreeAsync(user, breadth: 2, depth: depth, mode: GenerationMode.Lazy);
        var result = await StartAsync(w, user, tree.Id);
        Assert.Equal(new Projection(nodes, calls), result.Projection);
        Assert.Equal(levels, Assert.Single(await w.JobsAsync(tree.Id)).Levels);
    }

    [Fact]
    public async Task RepeatingAStartWithItsKeyAnswersTheSameAndCreatesNothing()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, _) = await w.TreeAsync(user, breadth: 2, depth: 2);
        var first = await StartAsync(w, user, tree.Id, "same");
        var snapshot = await w.SnapshotAsync(user);
        await WokenAsync(w);

        Assert.Equal(first, await StartAsync(w, user, tree.Id, "same"));
        Assert.Equal(snapshot, await w.SnapshotAsync(user));
        Assert.False(await WokenAsync(w), "a repeat wakes no worker");

        // Still the same once the generation has ended.
        await using (var ctx = w.NewContext())
        {
            await ctx.GenerationJobs.Where(j => j.TreeId == tree.Id).ExecuteUpdateAsync(s => s.SetProperty(j => j.Status, JobStatus.Done), Ct);
        }
        Assert.Equal(first, await StartAsync(w, user, tree.Id, "same"));
    }

    [Theory]
    [InlineData("other")]
    [InlineData(null)]
    public async Task AnyOtherStartOfATreeThatIsGeneratingIsRefused(string? key)
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, _) = await w.TreeAsync(user);
        await StartAsync(w, user, tree.Id, key is null ? null : "first");
        var snapshot = await w.SnapshotAsync(user);
        Assert.Equal(new GenerationResult(GenerationOutcome.Conflict, Message: GenerationService.AlreadyGenerating), await StartAsync(w, user, tree.Id, key));
        Assert.Equal(snapshot, await w.SnapshotAsync(user));
    }

    [Theory]
    [InlineData(JobStatus.Queued)]
    [InlineData(JobStatus.Running)]
    public async Task ATreeWithAnActiveJobAnywhereIsGenerating(JobStatus status)
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user, mode: GenerationMode.Lazy);
        await w.JobAsync(tree, seed, status: status);
        Assert.Equal(GenerationService.AlreadyGenerating, (await StartAsync(w, user, tree.Id)).Message);
    }

    [Fact]
    public async Task ATreeWithGeneratedNodesCantBeStartedAgain()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user);
        await w.JobAsync(tree, seed, status: JobStatus.Done);
        await w.NodeAsync(tree, seed);
        Assert.Equal(new GenerationResult(GenerationOutcome.Conflict, Message: GenerationService.AlreadyGenerated), await StartAsync(w, user, tree.Id, "k"));
    }

    [Fact]
    public async Task ATreeWithOnlyCustomNodesOrAFailedStartCanBeStarted()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user);
        await w.NodeAsync(tree, seed, origin: NodeOrigin.Custom);
        await w.JobAsync(tree, seed, status: JobStatus.Failed);
        Assert.Equal(GenerationOutcome.Accepted, (await StartAsync(w, user, tree.Id)).Outcome);
    }

    [Fact]
    public async Task StartingWithoutAKeyIsRefusedAndWritesNothing()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync(withKey: false);
        var (tree, _) = await w.TreeAsync(user);
        var snapshot = await w.SnapshotAsync(user);
        Assert.Equal(new GenerationResult(GenerationOutcome.NoKey), await StartAsync(w, user, tree.Id));
        Assert.Equal(snapshot, await w.SnapshotAsync(user));
    }

    [Fact]
    public async Task AnotherUsersTreeAMissingTreeAndAMissingUserAreNotFound()
    {
        await using var w = await GenerationWorld.CreateAsync(); // drops a constraint, so not the shared database
        var owner = await w.UserAsync();
        var other = await w.UserAsync(key: "sk-ant-FIXTURE-other-0001");
        var (tree, _) = await w.TreeAsync(owner);
        var snapshot = await w.SnapshotAsync(owner);
        Assert.Equal(GenerationOutcome.NotFound, (await StartAsync(w, other, tree.Id)).Outcome);
        Assert.Equal(GenerationOutcome.NotFound, (await StartAsync(w, owner, Guid.NewGuid())).Outcome);
        Assert.Equal(snapshot, await w.SnapshotAsync(owner));

        // A user row that doesn't exist (the key check passes, the lock finds no one).
        await using var ctx = w.NewContext();
        await ctx.Database.ExecuteSqlInterpolatedAsync($"""ALTER TABLE api_keys DROP CONSTRAINT IF EXISTS "FK_api_keys_users_UserId" """, Ct);
        var ghost = Guid.NewGuid();
        await ctx.Database.ExecuteSqlInterpolatedAsync($"""INSERT INTO api_keys ("UserId","KeyHash","EncryptedKey","KeyHint","ValidatedAt") VALUES ({ghost}, {new byte[] { 1 }}, 'x', 'ABCD', now())""", Ct);
        Assert.Equal(GenerationOutcome.NotFound, (await StartAsync(w, ghost, tree.Id)).Outcome);
        Assert.Equal(GenerationOutcome.NotFound, (await ExpandAsync(w, ghost, tree.Id, Guid.NewGuid())).Outcome);
        Assert.Equal(GenerationOutcome.NotFound, (await RetryAsync(w, ghost, tree.Id, Guid.NewGuid())).Outcome);
    }

    [Fact]
    public async Task AStartOverTheRemainingQuotaIsRefusedWithBothNumbersCountingOtherGenerationUnderWay()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (busy, busySeed) = await w.TreeAsync(user, breadth: 2, depth: 2);
        await w.JobAsync(busy, busySeed, levels: 2); // reserves 6
        var (tree, _) = await w.TreeAsync(user, breadth: 3, depth: 2); // needs 12
        await w.FillToAsync(user, Limits.NodesPerUser - 6 - 11);
        var snapshot = await w.SnapshotAsync(user);

        Assert.Equal(new GenerationResult(GenerationOutcome.OverCap, Requested: 12, Remaining: 11), await StartAsync(w, user, tree.Id, "k"));
        Assert.Equal(snapshot, await w.SnapshotAsync(user));
    }

    [Fact]
    public async Task AStartThatExactlyFillsTheQuotaIsAccepted()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, _) = await w.TreeAsync(user, breadth: 3, depth: 2);
        await w.FillToAsync(user, Limits.NodesPerUser - 12);
        Assert.Equal(GenerationOutcome.Accepted, (await StartAsync(w, user, tree.Id)).Outcome);
        // Then nothing else fits.
        var (next, _) = await w.TreeAsync(user, breadth: 1, depth: 1);
        Assert.Equal(new GenerationResult(GenerationOutcome.OverCap, Requested: 1, Remaining: 0), await StartAsync(w, user, next.Id));
    }

    [Fact]
    public async Task SimultaneousStartsAtTheBoundaryLetExactlyOneThrough()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var trees = new List<Guid>();
        for (var i = 0; i < 6; i++)
        {
            trees.Add((await w.TreeAsync(user, breadth: 2, depth: 2)).Tree.Id);
        }
        await w.FillToAsync(user, Limits.NodesPerUser - 6);
        var gate = new Gate(trees.Count);
        var results = await Task.WhenAll(trees.Select(async t =>
        {
            await gate.ArriveAsync();
            return await StartAsync(w, user, t, Guid.NewGuid().ToString());
        }));
        Assert.Single(results, r => r.Outcome == GenerationOutcome.Accepted);
        Assert.All(results.Where(r => r.Outcome != GenerationOutcome.Accepted), r => Assert.Equal((6, 0), (r.Requested, r.Remaining)));
    }

    // --- Expand -----------------------------------------------------------

    [Fact]
    public async Task ExpandingAReadyNodeOfALazyTreeQueuesOneCallForItsChildren()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user, breadth: 3, depth: 3, mode: GenerationMode.Lazy);
        var node = await w.NodeAsync(tree, seed);
        await w.NodeAsync(tree, node, origin: NodeOrigin.Custom); // a custom child doesn't count

        Assert.Equal(new GenerationResult(GenerationOutcome.Accepted, new Projection(3, 1)), await ExpandAsync(w, user, tree.Id, node.Id));

        var job = Assert.Single(await w.JobsAsync(tree.Id));
        Assert.Equal((node.Id, 1, JobStatus.Queued), (job.ParentNodeId, job.Levels, job.Status));
        Assert.Equal(NodeStatus.Pending, (await w.NodeOfAsync(node.Id)).Status);
        Assert.True(await WokenAsync(w));
    }

    [Fact]
    public async Task TheSeedOfALazyTreeCanBeExpanded()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user, breadth: 2, depth: 2, mode: GenerationMode.Lazy);
        Assert.Equal(new Projection(2, 1), (await ExpandAsync(w, user, tree.Id, seed.Id)).Projection);
    }

    [Fact]
    public async Task ExpandingIsRefusedInAFullTreeEvenAtItsDepth()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user, depth: 1);
        var leaf = await w.NodeAsync(tree, seed);
        var snapshot = await w.SnapshotAsync(user);
        Assert.Equal(new GenerationResult(GenerationOutcome.Conflict, Message: GenerationService.FullModeExpand), await ExpandAsync(w, user, tree.Id, leaf.Id));
        Assert.Equal(snapshot, await w.SnapshotAsync(user));
    }

    [Fact]
    public async Task ExpandingANodeAtTheTreesDepthIsTooDeepEvenWithChildren()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user, depth: 1, mode: GenerationMode.Lazy);
        var leaf = await w.NodeAsync(tree, seed, status: NodeStatus.Error);
        Assert.Equal(new GenerationResult(GenerationOutcome.TooDeep, Depth: 1), await ExpandAsync(w, user, tree.Id, leaf.Id));
    }

    [Fact]
    public async Task ANodeWithGeneratedChildrenCantBeExpandedWhateverItsStatus()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user, depth: 3, mode: GenerationMode.Lazy);
        var node = await w.NodeAsync(tree, seed, status: NodeStatus.Pending);
        await w.NodeAsync(tree, node);
        Assert.Equal(new GenerationResult(GenerationOutcome.Conflict, Message: GenerationService.HasChildren), await ExpandAsync(w, user, tree.Id, node.Id));
    }

    [Theory]
    [InlineData(NodeStatus.Pending, GenerationService.NotReady)]
    [InlineData(NodeStatus.Generating, GenerationService.NotReady)]
    [InlineData(NodeStatus.Stale, GenerationService.NotReady)]
    [InlineData(NodeStatus.Error, GenerationService.NotFailedToExpand)]
    public async Task ANodeThatIsntReadyCantBeExpanded(NodeStatus status, string message)
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user, depth: 3, mode: GenerationMode.Lazy);
        var node = await w.NodeAsync(tree, seed, status: status);
        var snapshot = await w.SnapshotAsync(user);
        Assert.Equal(new GenerationResult(GenerationOutcome.Conflict, Message: message), await ExpandAsync(w, user, tree.Id, node.Id));
        Assert.Equal(snapshot, await w.SnapshotAsync(user));
    }

    [Fact]
    public async Task AnExpandOverTheQuotaIsRefusedWithBothNumbers()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user, breadth: 3, depth: 3, mode: GenerationMode.Lazy);
        var node = await w.NodeAsync(tree, seed);
        await w.FillToAsync(user, Limits.NodesPerUser - 2);
        var snapshot = await w.SnapshotAsync(user);
        Assert.Equal(new GenerationResult(GenerationOutcome.OverCap, Requested: 3, Remaining: 2), await ExpandAsync(w, user, tree.Id, node.Id));
        Assert.Equal(snapshot, await w.SnapshotAsync(user));
    }

    [Fact]
    public async Task ExpandingNeedsAKeyAndTheUsersOwnNodeInThatTree()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var owner = await w.UserAsync();
        var keyless = await w.UserAsync(withKey: false);
        var other = await w.UserAsync(key: "sk-ant-FIXTURE-other-0002");
        var (tree, seed) = await w.TreeAsync(owner, mode: GenerationMode.Lazy);
        var (otherTree, otherSeed) = await w.TreeAsync(owner, mode: GenerationMode.Lazy);
        Assert.Equal(GenerationOutcome.NoKey, (await ExpandAsync(w, keyless, tree.Id, seed.Id)).Outcome);
        Assert.Equal(GenerationOutcome.NotFound, (await ExpandAsync(w, other, tree.Id, seed.Id)).Outcome);
        Assert.Equal(GenerationOutcome.NotFound, (await ExpandAsync(w, owner, tree.Id, otherSeed.Id)).Outcome);
        Assert.Equal(GenerationOutcome.NotFound, (await ExpandAsync(w, owner, Guid.NewGuid(), seed.Id)).Outcome);
        Assert.Empty(await w.JobsAsync(tree.Id));
        Assert.Empty(await w.JobsAsync(otherTree.Id));
    }

    // --- Retry ------------------------------------------------------------

    [Theory]
    [InlineData(GenerationMode.Full, 0, 3, 3, 39, 13)] // the seed: the whole tree
    [InlineData(GenerationMode.Full, 1, 3, 2, 12, 4)] // a level-1 node: the two levels below it
    [InlineData(GenerationMode.Lazy, 0, 3, 2, 12, 4)] // the seed: the first step
    [InlineData(GenerationMode.Lazy, 0, 1, 1, 3, 1)]
    [InlineData(GenerationMode.Lazy, 1, 3, 1, 3, 1)] // any other node: its children
    public async Task RetryingAFailedNodeQueuesWhatItsJobWouldHaveGenerated(GenerationMode mode, int depth, int treeDepth, int levels, int nodes, int calls)
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user, breadth: 3, depth: treeDepth, mode: mode);
        var node = depth == 0 ? seed : await w.NodeAsync(tree, seed);
        await using (var ctx = w.NewContext())
        {
            await ctx.Nodes.Where(n => n.Id == node.Id).ExecuteUpdateAsync(s => s.SetProperty(n => n.Status, NodeStatus.Error).SetProperty(n => n.Error, "failed"), Ct);
        }

        Assert.Equal(new GenerationResult(GenerationOutcome.Accepted, new Projection(nodes, calls)), await RetryAsync(w, user, tree.Id, node.Id));

        var job = Assert.Single(await w.JobsAsync(tree.Id));
        Assert.Equal((node.Id, levels), (job.ParentNodeId, job.Levels));
        var stored = await w.NodeOfAsync(node.Id);
        Assert.Equal((NodeStatus.Pending, (string?)null), (stored.Status, stored.Error));
    }

    [Theory]
    [InlineData(NodeStatus.Ready)]
    [InlineData(NodeStatus.Pending)]
    [InlineData(NodeStatus.Generating)]
    public async Task OnlyAFailedNodeCanBeRetried(NodeStatus status)
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user);
        var node = await w.NodeAsync(tree, seed, status: status);
        var snapshot = await w.SnapshotAsync(user);
        Assert.Equal(new GenerationResult(GenerationOutcome.Conflict, Message: GenerationService.NotFailed), await RetryAsync(w, user, tree.Id, node.Id));
        Assert.Equal(snapshot, await w.SnapshotAsync(user));
    }

    [Fact]
    public async Task AFailedNodeAtTheTreesDepthHasNothingToRetry()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user, depth: 1);
        var leaf = await w.NodeAsync(tree, seed, status: NodeStatus.Error);
        Assert.Equal(new GenerationResult(GenerationOutcome.TooDeep, Depth: 1), await RetryAsync(w, user, tree.Id, leaf.Id));
        Assert.Empty(await w.JobsAsync(tree.Id));
    }

    [Fact]
    public async Task ARetryOverTheQuotaIsRefusedAndOneThatNeedsAKeyOrAnotherUsersNodeToo()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var keyless = await w.UserAsync(withKey: false);
        var (tree, seed) = await w.TreeAsync(user, breadth: 2, depth: 2);
        var node = await w.NodeAsync(tree, seed, status: NodeStatus.Error);
        await w.FillToAsync(user, Limits.NodesPerUser - 1);
        var snapshot = await w.SnapshotAsync(user);
        Assert.Equal(new GenerationResult(GenerationOutcome.OverCap, Requested: 2, Remaining: 1), await RetryAsync(w, user, tree.Id, node.Id));
        Assert.Equal(GenerationOutcome.NoKey, (await RetryAsync(w, keyless, tree.Id, node.Id)).Outcome);
        Assert.Equal(GenerationOutcome.NotFound, (await RetryAsync(w, user, tree.Id, Guid.NewGuid())).Outcome);
        Assert.Equal(snapshot, await w.SnapshotAsync(user));
    }

    [Theory]
    [InlineData(GenerationMode.Full, 4, 0, 4)]
    [InlineData(GenerationMode.Full, 4, 3, 1)]
    [InlineData(GenerationMode.Full, 4, 4, 0)]
    [InlineData(GenerationMode.Lazy, 4, 0, 2)]
    [InlineData(GenerationMode.Lazy, 1, 0, 1)]
    [InlineData(GenerationMode.Lazy, 4, 3, 1)]
    [InlineData(GenerationMode.Lazy, 4, 4, 0)]
    public void RetryLevelsFollowTheModeAndTheNodesDepth(GenerationMode mode, int treeDepth, int nodeDepth, int levels) =>
        Assert.Equal(levels, GenerationService.RetryLevels(mode, treeDepth, nodeDepth));

    // --- Parsing a start --------------------------------------------------

    [Theory]
    [InlineData(null, null, null)]
    [InlineData("null", null, null)]
    [InlineData("{}", null, null)]
    [InlineData("""{"idempotencyKey":null}""", null, null)]
    [InlineData("""{"idempotencyKey":"abc"}""", "abc", null)]
    [InlineData("[]", null, "Send the request as a JSON object.")]
    [InlineData("\"k\"", null, "Send the request as a JSON object.")]
    [InlineData("""{"idempotencyKey":""}""", null, "idempotencyKey must be a string of 1 to 100 characters.")]
    [InlineData("""{"idempotencyKey":5}""", null, "idempotencyKey must be a string of 1 to 100 characters.")]
    public void AStartsBodyMayCarryAnIdempotencyKey(string? json, string? key, string? error)
    {
        var parsed = GenerationService.ParseStart(json is null ? null : JsonSerializer.Deserialize<JsonElement>(json));
        Assert.Equal((key, error), (parsed.Value, parsed.Error));
    }

    [Fact]
    public void AnIdempotencyKeyMayBeAHundredCharactersButNoMore()
    {
        JsonElement Body(int n) => JsonSerializer.Deserialize<JsonElement>($$"""{"idempotencyKey":"{{new string('k', n)}}"}""");
        Assert.Equal(new string('k', 100), GenerationService.ParseStart(Body(100)).Value);
        Assert.NotNull(GenerationService.ParseStart(Body(101)).Error);
        Assert.Equal(100, GenerationService.MaxIdempotencyKeyLength);
    }

    // --- Reservations ---------------------------------------------------

    [Fact]
    public void AJobReservesItsLevelsOfNodes()
    {
        Assert.Equal(0, GenerationQuota.Reserved([]));
        Assert.Equal(3 + 9 + 27 + 2, GenerationQuota.Reserved([(3, 3), (2, 1)]));
        Assert.Throws<ArgumentNullException>(() => GenerationQuota.Reserved(null!));
    }

    [Fact]
    public async Task OnlyTheUsersQueuedAndRunningJobsReserveNodes()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var other = await w.UserAsync(key: "sk-ant-FIXTURE-other-0003");
        var (tree, seed) = await w.TreeAsync(user, breadth: 3, depth: 3);
        await w.JobAsync(tree, seed, levels: 2, status: JobStatus.Queued);
        await w.JobAsync(tree, seed, levels: 1, status: JobStatus.Running);
        foreach (var ended in new[] { JobStatus.Done, JobStatus.Failed, JobStatus.Cancelled })
        {
            await w.JobAsync(tree, seed, levels: 3, status: ended);
        }
        var (theirs, theirSeed) = await w.TreeAsync(other, breadth: 5, depth: 3);
        await w.JobAsync(theirs, theirSeed, levels: 3);
        await using var ctx = w.NewContext();
        Assert.Equal(12 + 3, await GenerationQuota.ReservedAsync(ctx, user, Ct));
        Assert.Equal(155, await GenerationQuota.ReservedAsync(ctx, other, Ct));
        Assert.Equal(0, await GenerationQuota.ReservedAsync(ctx, Guid.NewGuid(), Ct));
        await Assert.ThrowsAsync<ArgumentNullException>(() => GenerationQuota.ReservedAsync(null!, user, Ct));
    }
}
