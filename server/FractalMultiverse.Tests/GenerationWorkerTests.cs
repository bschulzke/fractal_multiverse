using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using FractalMultiverse.Api.Domain;
using FractalMultiverse.Api.Generation;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;

namespace FractalMultiverse.Tests;

/// <summary>Running jobs: calls, retries and their waits, and how each job ends (tests/acceptance/README.md, "Retries").</summary>
public class GenerationWorkerTests(GenerationDatabase database) : IClassFixture<GenerationDatabase>
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    /// <summary>Answers each call with the next scripted step; records what each call sent.</summary>
    private sealed class ScriptedClaude(params Func<CancellationToken, Task<CallResult>>[] steps) : IClaudeClient
    {
        public ConcurrentQueue<(string Key, JsonObject Request, int Expected)> Calls { get; } = new();

        public async Task<CallResult> SendAsync(string key, JsonObject request, int expectedChildren, Action? onSent, CancellationToken ct)
        {
            Calls.Enqueue((key, request, expectedChildren));
            onSent?.Invoke();
            var step = steps[Math.Min(Calls.Count, steps.Length) - 1];
            return await step(ct);
        }
    }

    private static Func<CancellationToken, Task<CallResult>> Gives(CallResult result) => _ => Task.FromResult(result);

    private static Func<CancellationToken, Task<CallResult>> Children(int n) =>
        Gives(new CallResult(CallOutcome.Ok, "ok", [.. Enumerable.Range(1, n).Select(i => new GeneratedChild($"Child {i}", "S", "L", i, "D"))]));

    private static readonly Func<CancellationToken, Task<CallResult>> Malformed = Gives(new CallResult(CallOutcome.Malformed, "stop_reason is not tool_use"));
    private static readonly Func<CancellationToken, Task<CallResult>> Overloaded = Gives(new CallResult(CallOutcome.Transient, "HTTP 529"));

    private static Func<CancellationToken, Task<CallResult>> RateLimited(int seconds) =>
        Gives(new CallResult(CallOutcome.Transient, "HTTP 429", RetryAfter: TimeSpan.FromSeconds(seconds)));

    private sealed class FixedModels(string? model) : IModelCatalog
    {
        public List<(ModelFamily Family, string Key)> Asked { get; } = [];

        public Task<string?> NewestAsync(ModelFamily family, string key, CancellationToken ct)
        {
            Asked.Add((family, key));
            return Task.FromResult(model);
        }
    }

    private sealed class RecordedDelay : IRetryDelay
    {
        public List<TimeSpan> Waits { get; } = [];

        public Task WaitAsync(TimeSpan delay, CancellationToken ct)
        {
            Waits.Add(delay);
            return Task.CompletedTask;
        }
    }

    private sealed record Run(GenerationWorker Worker, ScriptedClaude Claude, FixedModels Models, RecordedDelay Delay);

    /// <summary>Short intervals, so tests of renewals and the dispatcher don't wait seconds.</summary>
    private static readonly WorkerTimings Fast = new(TimeSpan.FromMilliseconds(100), TimeSpan.FromMilliseconds(300), TimeSpan.FromMilliseconds(200));

    private static Run Worker(GenerationWorld w, ScriptedClaude claude, string? model = "claude-sonnet-5-5", WorkerTimings? timings = null)
    {
        var models = new FixedModels(model);
        var delay = new RecordedDelay();
        var worker = new GenerationWorker(w.Store, w.Signal, claude, models, w.Protection, delay, NullLogger<GenerationWorker>.Instance, timings);
        return new Run(worker, claude, models, delay);
    }

    /// <summary>A user's tree (breadth 2, depth 1) with its seed's job claimed.</summary>
    private static async Task<(Guid User, Tree Tree, Node Seed, ClaimedJob Job)> ClaimedAsync(GenerationWorld w, int depth = 1, int levels = 1)
    {
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user, breadth: 2, depth: depth, model: ModelFamily.Haiku);
        await w.JobAsync(tree, seed, levels: levels);
        return (user, tree, seed, (await w.Store.ClaimAsync(Ct))!);
    }

    private static async Task<int> RunAsync(Run run, ClaimedJob job, CancellationToken? ct = null)
    {
        var sent = 0;
        await run.Worker.RunAsync(job, () => sent++, ct ?? Ct);
        return sent;
    }

    [Fact]
    public async Task AJobWhoseFirstCallSucceedsSavesItsChildrenWithTheNewestModelAndTheOwnersKey()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var (user, tree, seed, job) = await ClaimedAsync(w);
        var run = Worker(w, new ScriptedClaude(Children(2)));

        Assert.True(await RunAsync(run, job) >= 1, "the dispatcher was told the call went out");

        var stored = await w.JobOfAsync(job.Id);
        Assert.Equal((JobStatus.Done, 1), (stored.Status, stored.Attempts));
        Assert.Equal(["Child 1", "Child 2"], (await w.ChildrenAsync(seed.Id)).Select(c => c.Title));
        var (key, request, expected) = Assert.Single(run.Claude.Calls);
        Assert.Equal((GenerationWorld.Key, 2), (key, expected));
        Assert.Equal("claude-sonnet-5-5", (string?)request["model"]);
        Assert.Contains("A synthetic seed event.", (string?)request["messages"]![0]!["content"], StringComparison.Ordinal);
        Assert.Equal((ModelFamily.Haiku, GenerationWorld.Key), Assert.Single(run.Models.Asked));
        Assert.Empty(run.Delay.Waits);
        Assert.Equal(3, await w.NodeCountAsync(user));
        Assert.Single(await w.JobsAsync(tree.Id));
    }

    [Fact]
    public async Task ARejectedKeyIsNeverRetriedAndTheParentSaysTheKeyWasRejected()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var (_, _, seed, job) = await ClaimedAsync(w);
        var run = Worker(w, new ScriptedClaude(Gives(new CallResult(CallOutcome.KeyRejected, "HTTP 401")), Children(2)));

        await RunAsync(run, job);

        var stored = await w.JobOfAsync(job.Id);
        Assert.Equal((JobStatus.Failed, 1, "key rejected (HTTP 401)"), (stored.Status, stored.Attempts, stored.Error));
        var parent = await w.NodeOfAsync(seed.Id);
        Assert.Equal((NodeStatus.Error, GenerationMessages.KeyRejected), (parent.Status, parent.Error));
        Assert.Single(run.Claude.Calls);
    }

    [Fact]
    public async Task APermanentRefusalIsNotRetried()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var (_, _, seed, job) = await ClaimedAsync(w);
        var run = Worker(w, new ScriptedClaude(Gives(new CallResult(CallOutcome.Failed, "HTTP 400")), Children(2)));
        await RunAsync(run, job);
        var stored = await w.JobOfAsync(job.Id);
        Assert.Equal((JobStatus.Failed, 1, "HTTP 400"), (stored.Status, stored.Attempts, stored.Error));
        Assert.Equal(GenerationMessages.Failed, (await w.NodeOfAsync(seed.Id)).Error);
    }

    [Fact]
    public async Task MalformedOutputIsRetriedOnceAfterABriefWait()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var (_, _, seed, job) = await ClaimedAsync(w);
        var run = Worker(w, new ScriptedClaude(Malformed, Children(2)));
        await RunAsync(run, job);
        var stored = await w.JobOfAsync(job.Id);
        Assert.Equal((JobStatus.Done, 2), (stored.Status, stored.Attempts));
        Assert.Equal([GenerationWorker.RetryBackoff], run.Delay.Waits);
        Assert.Equal(2, (await w.ChildrenAsync(seed.Id)).Count);
        Assert.Equal(TimeSpan.FromSeconds(1), GenerationWorker.RetryBackoff);
    }

    [Fact]
    public async Task ARetryAfterA429WaitsAtLeastItsRetryAfter()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var (_, _, _, job) = await ClaimedAsync(w);
        var run = Worker(w, new ScriptedClaude(RateLimited(7), Children(2)));
        await RunAsync(run, job);
        Assert.Equal(JobStatus.Done, (await w.JobOfAsync(job.Id)).Status);
        var wait = Assert.Single(run.Delay.Waits);
        Assert.True(wait >= TimeSpan.FromSeconds(7) && wait <= TimeSpan.FromSeconds(8), $"waited {wait}");
    }

    [Fact]
    public async Task TwoFailuresEndTheJobWithTheLastReasonAndNoWaitAfterTheSecond()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var (user, _, seed, job) = await ClaimedAsync(w);
        var run = Worker(w, new ScriptedClaude(Malformed, Overloaded, Children(2)));
        await RunAsync(run, job);
        var stored = await w.JobOfAsync(job.Id);
        Assert.Equal((JobStatus.Failed, 2, "HTTP 529"), (stored.Status, stored.Attempts, stored.Error));
        Assert.Equal(2, run.Claude.Calls.Count);
        Assert.Single(run.Delay.Waits);
        var parent = await w.NodeOfAsync(seed.Id);
        Assert.Equal((NodeStatus.Error, GenerationMessages.Failed), (parent.Status, parent.Error));
        Assert.Equal(1, await w.NodeCountAsync(user));
    }

    [Fact]
    public async Task ARetryAfterTooLongToWaitForFailsTheJobAtOnce()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var (_, _, _, job) = await ClaimedAsync(w);
        var run = Worker(w, new ScriptedClaude(RateLimited(61), Children(2)));
        await RunAsync(run, job);
        var stored = await w.JobOfAsync(job.Id);
        Assert.Equal((JobStatus.Failed, 1, "HTTP 429"), (stored.Status, stored.Attempts, stored.Error));
        Assert.Empty(run.Delay.Waits);
    }

    [Fact]
    public async Task AJobResumedAfterARestartGetsOnlyTheCallItHasLeft()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user);
        await w.JobAsync(tree, seed, attempts: 1);
        var job = (await w.Store.ClaimAsync(Ct))!;
        var run = Worker(w, new ScriptedClaude(Malformed, Children(2)));
        await RunAsync(run, job);
        Assert.Equal((JobStatus.Failed, 2), ((await w.JobOfAsync(job.Id)).Status, (await w.JobOfAsync(job.Id)).Attempts));
        Assert.Single(run.Claude.Calls);
    }

    [Fact]
    public async Task WithoutAModelTheJobFailsBeforeAnyCall()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var (_, _, seed, job) = await ClaimedAsync(w);
        var run = Worker(w, new ScriptedClaude(Children(2)), model: null);
        var sent = await RunAsync(run, job);
        var stored = await w.JobOfAsync(job.Id);
        Assert.Equal((JobStatus.Failed, 0, "the models list could not be read"), (stored.Status, stored.Attempts, stored.Error));
        Assert.Empty(run.Claude.Calls);
        Assert.Equal(GenerationMessages.Failed, (await w.NodeOfAsync(seed.Id)).Error);
        Assert.Equal(1, sent); // the dispatcher isn't left waiting
    }

    [Fact]
    public async Task WithoutItsInputTheJobFailsBeforeAnyCall()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var (user, _, _, job) = await ClaimedAsync(w);
        await using (var ctx = w.NewContext())
        {
            await ctx.ApiKeys.Where(k => k.UserId == user).ExecuteDeleteAsync(Ct);
        }
        var run = Worker(w, new ScriptedClaude(Children(2)));
        await RunAsync(run, job);
        Assert.Equal((JobStatus.Failed, "the parent, tree or key is gone"), ((await w.JobOfAsync(job.Id)).Status, (await w.JobOfAsync(job.Id)).Error));
        Assert.Empty(run.Models.Asked);
    }

    [Fact]
    public async Task AnUnexpectedErrorFailsTheJobWithoutDetails()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var (_, _, seed, job) = await ClaimedAsync(w);
        var run = Worker(w, new ScriptedClaude(_ => throw new InvalidOperationException("sk-ant-FIXTURE-secret in a message")));
        await RunAsync(run, job);
        var stored = await w.JobOfAsync(job.Id);
        Assert.Equal((JobStatus.Failed, "internal error (InvalidOperationException)"), (stored.Status, stored.Error));
        Assert.Equal(GenerationMessages.Failed, (await w.NodeOfAsync(seed.Id)).Error);
    }

    [Fact]
    public async Task AResultForAJobCancelledDuringItsCallIsDiscarded()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var (user, _, seed, job) = await ClaimedAsync(w);
        var run = Worker(w, new ScriptedClaude(async _ =>
        {
            await using var ctx = w.NewContext();
            await JobStore.CancelUserJobsAsync(ctx, user, Ct);
            return new CallResult(CallOutcome.Ok, "ok", [new("Late", "S", "L", 1, "D"), new("Late", "S", "L", 1, "D")]);
        }));
        await RunAsync(run, job);
        Assert.Equal(JobStatus.Cancelled, (await w.JobOfAsync(job.Id)).Status);
        Assert.Empty(await w.ChildrenAsync(seed.Id));
        Assert.Equal(GenerationMessages.KeyDeleted, (await w.NodeOfAsync(seed.Id)).Error);
    }

    [Fact]
    public async Task NoRetryStartsAfterTheJobIsCancelled()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var (user, _, _, job) = await ClaimedAsync(w);
        var run = Worker(w, new ScriptedClaude(async _ =>
        {
            await using var ctx = w.NewContext();
            await JobStore.CancelUserJobsAsync(ctx, user, Ct);
            return new CallResult(CallOutcome.Malformed, "bad");
        }, Children(2)));
        await RunAsync(run, job);
        Assert.Single(run.Claude.Calls);
        Assert.Equal(JobStatus.Cancelled, (await w.JobOfAsync(job.Id)).Status);
    }

    [Fact]
    public async Task ShuttingDownStopsTheCallAndLeavesTheJobForTheSweep()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var (_, _, _, job) = await ClaimedAsync(w);
        using var stopping = new CancellationTokenSource();
        var run = Worker(w, new ScriptedClaude(async ct =>
        {
            await stopping.CancelAsync();
            await Task.Delay(Timeout.Infinite, ct);
            return new CallResult(CallOutcome.Ok, "ok");
        }));
        await RunAsync(run, job, stopping.Token);
        Assert.Equal(JobStatus.Running, (await w.JobOfAsync(job.Id)).Status);
    }

    [Fact]
    public async Task AJobTakenAwayDuringItsCallStopsTheCallAtTheNextRenewal()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var (_, _, seed, job) = await ClaimedAsync(w);
        var stopped = false;
        var run = Worker(w, new ScriptedClaude(async ct =>
        {
            await using (var ctx = w.NewContext())
            {
                await ctx.GenerationJobs.Where(j => j.Id == job.Id).ExecuteUpdateAsync(s => s.SetProperty(j => j.ClaimToken, Guid.NewGuid()), Ct);
            }
            try
            {
                await Task.Delay(TimeSpan.FromSeconds(30), ct);
            }
            catch (OperationCanceledException)
            {
                stopped = true;
                throw;
            }
            return new CallResult(CallOutcome.Ok, "ok");
        }), timings: Fast);
        var started = DateTimeOffset.UtcNow;
        await RunAsync(run, job);
        Assert.True(stopped, "the call was cancelled");
        Assert.True(DateTimeOffset.UtcNow - started < TimeSpan.FromSeconds(10));
        Assert.Empty(await w.ChildrenAsync(seed.Id));
    }

    [Fact]
    public async Task ALongCallKeepsItsLeaseRenewed()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var (_, _, _, job) = await ClaimedAsync(w);
        DateTimeOffset? leaseDuringCall = null;
        var run = Worker(w, new ScriptedClaude(async _ =>
        {
            await using (var ctx = w.NewContext())
            {
                await ctx.GenerationJobs.Where(j => j.Id == job.Id).ExecuteUpdateAsync(s => s.SetProperty(j => j.LeaseExpiresAt, DateTimeOffset.UtcNow.AddSeconds(2)), Ct);
            }
            await Task.Delay(Fast.Renew * 4, Ct);
            leaseDuringCall = (await w.JobOfAsync(job.Id)).LeaseExpiresAt;
            return new CallResult(CallOutcome.Ok, "ok", [new("A", "S", "L", 1, "D"), new("B", "S", "L", 1, "D")]);
        }), timings: Fast);
        await RunAsync(run, job);
        Assert.True(leaseDuringCall > DateTimeOffset.UtcNow.AddSeconds(5), $"lease {leaseDuringCall}");
        Assert.Equal(JobStatus.Done, (await w.JobOfAsync(job.Id)).Status);
    }

    [Fact]
    public async Task RunningNeedsAJobAndACallback()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var run = Worker(w, new ScriptedClaude(Children(1)));
        await Assert.ThrowsAsync<ArgumentNullException>(() => run.Worker.RunAsync(null!, () => { }, Ct));
        await Assert.ThrowsAsync<ArgumentNullException>(() => run.Worker.RunAsync(new ClaimedJob(Guid.Empty, Guid.Empty, Guid.Empty, 1, 0, 1, Guid.Empty, Guid.Empty), null!, Ct));
    }

    [Fact]
    public void ARetryWaitsTheRetryAfterPlusAMarginOrABriefBackoffAndNeverMoreThanAMinute()
    {
        Assert.Equal(TimeSpan.FromSeconds(1), GenerationWorker.WaitBeforeRetry(new CallResult(CallOutcome.Malformed, "x")));
        Assert.Equal(TimeSpan.FromMilliseconds(7250), GenerationWorker.WaitBeforeRetry(new CallResult(CallOutcome.Transient, "x", RetryAfter: TimeSpan.FromSeconds(7))));
        Assert.Equal(TimeSpan.FromMilliseconds(60250), GenerationWorker.WaitBeforeRetry(new CallResult(CallOutcome.Transient, "x", RetryAfter: TimeSpan.FromSeconds(60))));
        Assert.Null(GenerationWorker.WaitBeforeRetry(new CallResult(CallOutcome.Transient, "x", RetryAfter: TimeSpan.FromSeconds(60.5))));
        Assert.Equal(TimeSpan.FromSeconds(60), GenerationWorker.MaxRetryAfter);
        Assert.Throws<ArgumentNullException>(() => GenerationWorker.WaitBeforeRetry(null!));
    }

    // --- The dispatcher -------------------------------------------------------

    [Fact]
    public async Task TheRunningWorkerTakesBackAbandonedJobsAndWorksThroughTheQueueLevelByLevel()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user, breadth: 2, depth: 2);
        await w.JobAsync(tree, seed, levels: 2);
        // Claimed by a worker that died: its lease has run out.
        var abandoned = (await w.Store.ClaimAsync(Ct))!;
        await using (var ctx = w.NewContext())
        {
            await ctx.GenerationJobs.Where(j => j.Id == abandoned.Id).ExecuteUpdateAsync(s => s.SetProperty(j => j.LeaseExpiresAt, DateTimeOffset.UtcNow.AddMinutes(-1)), Ct);
        }
        var run = Worker(w, new ScriptedClaude(Children(2)), timings: Fast);

        await run.Worker.StartAsync(Ct);
        try
        {
            var deadline = DateTimeOffset.UtcNow.AddSeconds(30);
            while ((await w.JobsAsync(tree.Id)).Any(j => j.Status is JobStatus.Queued or JobStatus.Running) || (await w.JobsAsync(tree.Id)).Count < 3)
            {
                Assert.True(DateTimeOffset.UtcNow < deadline, "the queue was worked through");
                await Task.Delay(100, Ct);
            }
        }
        finally
        {
            await run.Worker.StopAsync(Ct);
        }
        Assert.All(await w.JobsAsync(tree.Id), j => Assert.Equal(JobStatus.Done, j.Status));
        Assert.Equal(7, await w.NodeCountAsync(user));
        Assert.Equal(3, run.Claude.Calls.Count);
    }

    [Fact]
    public async Task AWokenWorkerStartsANewJobWithoutWaitingForItsNextLook()
    {
        await using var w = await GenerationWorld.CreateAsync(database);
        var user = await w.UserAsync();
        var (tree, seed) = await w.TreeAsync(user, breadth: 1, depth: 1);
        // It would look again only after 30 s: only the wake-up can start the job in time.
        var slow = new WorkerTimings(TimeSpan.FromSeconds(30), TimeSpan.FromSeconds(30), TimeSpan.FromSeconds(5));
        var run = Worker(w, new ScriptedClaude(Children(1)), timings: slow);
        await run.Worker.StartAsync(Ct);
        try
        {
            await Task.Delay(300, Ct); // the worker is waiting
            await w.JobAsync(tree, seed);
            var queued = DateTimeOffset.UtcNow;
            w.Signal.Wake();
            while (run.Claude.Calls.IsEmpty)
            {
                await Task.Delay(10, Ct);
            }
            Assert.True(DateTimeOffset.UtcNow - queued < TimeSpan.FromSeconds(3));
        }
        finally
        {
            await run.Worker.StopAsync(Ct);
        }
    }

    [Fact]
    public void TheWorkerLooksTwiceASecondAndSweepsAndRenewsEveryFiveSeconds() =>
        Assert.Equal(new WorkerTimings(TimeSpan.FromMilliseconds(500), TimeSpan.FromSeconds(5), TimeSpan.FromSeconds(5)), WorkerTimings.Default);

    [Fact]
    public async Task AWakeUpIsKeptUntilTheWorkerWaitsAndWakingTwiceIsOneWakeUp()
    {
        using var signal = new GenerationSignal();
        signal.Wake();
        signal.Wake();
        Assert.True(await signal.WaitAsync(TimeSpan.FromSeconds(1), Ct));
        Assert.False(await signal.WaitAsync(TimeSpan.FromMilliseconds(50), Ct));
    }

    [Fact]
    public async Task TheRetryDelayWaitsOnTheClock()
    {
        var started = DateTimeOffset.UtcNow;
        await new RetryDelay(TimeProvider.System).WaitAsync(TimeSpan.FromMilliseconds(200), Ct);
        Assert.True(DateTimeOffset.UtcNow - started >= TimeSpan.FromMilliseconds(190));
    }
}
