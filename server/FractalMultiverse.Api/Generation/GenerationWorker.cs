using FractalMultiverse.Api.ApiKeys;
using Microsoft.AspNetCore.DataProtection;

namespace FractalMultiverse.Api.Generation;

/// <summary>Wakes the worker when a job is queued, so it needn't wait for its next look at the queue.</summary>
public sealed class GenerationSignal : IDisposable
{
    private readonly SemaphoreSlim _signal = new(0, 1);

    public void Wake()
    {
        try
        {
            _signal.Release();
        }
        catch (SemaphoreFullException)
        {
            // Already awake.
        }
    }

    /// <summary>Waits for a wake-up or the timeout, whichever comes first; true if woken.</summary>
    public Task<bool> WaitAsync(TimeSpan timeout, CancellationToken ct) => _signal.WaitAsync(timeout, ct);

    public void Dispose() => _signal.Dispose();
}

/// <summary>Waits between attempts. Replaced in tests, so retry waits needn't take real time.</summary>
public interface IRetryDelay
{
    Task WaitAsync(TimeSpan delay, CancellationToken ct);
}

public sealed class RetryDelay(TimeProvider clock) : IRetryDelay
{
    public Task WaitAsync(TimeSpan delay, CancellationToken ct) => Task.Delay(delay, clock, ct);
}

/// <summary>How often the worker looks at the queue, sweeps abandoned jobs and renews a running job's lease.</summary>
public sealed record WorkerTimings(TimeSpan Poll, TimeSpan Sweep, TimeSpan Renew)
{
    public static WorkerTimings Default { get; } = new(GenerationWorker.PollInterval, GenerationWorker.SweepInterval, GenerationWorker.RenewInterval);
}

/// <summary>
/// Runs generation jobs (tests/acceptance/README.md, "Jobs", "Calls in flight", "Retries"). One dispatcher
/// claims jobs oldest first and starts each one's Claude call in the background. It claims the next job only
/// once the call before has been sent, so calls start in queue order and generation goes level by level.
/// The claim itself keeps each user to <see cref="JobStore.MaxRunningPerUser"/> running jobs, and skips past a
/// user at that limit to other users' jobs. Every few seconds it also takes back jobs whose worker died.
/// </summary>
public sealed partial class GenerationWorker(
    JobStore store,
    GenerationSignal signal,
    IClaudeClient claude,
    IModelCatalog models,
    IDataProtectionProvider dataProtection,
    IRetryDelay delay,
    ILogger<GenerationWorker> logger,
    WorkerTimings? timings = null) : BackgroundService
{
    public static readonly TimeSpan PollInterval = TimeSpan.FromMilliseconds(500);
    public static readonly TimeSpan SweepInterval = TimeSpan.FromSeconds(5);
    public static readonly TimeSpan RenewInterval = TimeSpan.FromSeconds(5);
    /// <summary>The wait before retrying a failure that gives no retry-after.</summary>
    public static readonly TimeSpan RetryBackoff = TimeSpan.FromSeconds(1);
    /// <summary>A retry-after longer than this isn't waited for: the job fails, and the user can retry later.</summary>
    public static readonly TimeSpan MaxRetryAfter = TimeSpan.FromSeconds(60);

    private readonly IDataProtector _protector = dataProtection.CreateProtector(ApiKeyService.ProtectorPurpose);
    private readonly WorkerTimings _timings = timings ?? WorkerTimings.Default;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var nextSweep = DateTimeOffset.MinValue;
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                if (DateTimeOffset.UtcNow >= nextSweep)
                {
                    await store.SweepAbandonedAsync(stoppingToken);
                    nextSweep = DateTimeOffset.UtcNow + _timings.Sweep;
                }
                if (await store.ClaimAsync(stoppingToken) is { } job)
                {
                    var sent = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                    var run = RunAsync(job, () => sent.TrySetResult(), stoppingToken);
                    // Next claim once this call is on its way, or the job ended without one.
                    await Task.WhenAny(sent.Task, run);
                }
                else
                {
                    await signal.WaitAsync(_timings.Poll, stoppingToken);
                }
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                return;
            }
            catch (Exception ex)
            {
                // The database may be briefly unreachable; the queue is still there when it's back.
                LogWorkerFailed(logger, ex.GetType().Name);
                await Task.Delay(_timings.Poll, stoppingToken).ContinueWith(_ => { }, TaskScheduler.Default);
            }
        }
    }

    /// <summary>Runs one claimed job to its end. Never throws.</summary>
    public async Task RunAsync(ClaimedJob job, Action onSent, CancellationToken stoppingToken)
    {
        ArgumentNullException.ThrowIfNull(job);
        ArgumentNullException.ThrowIfNull(onSent);
        await Task.Yield();
        using var lost = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken);
        using var renewals = new CancellationTokenSource();
        var renewing = RenewWhileRunningAsync(job, lost, renewals.Token);
        try
        {
            await RunCallsAsync(job, onSent, lost.Token);
        }
        catch (OperationCanceledException)
        {
            // Shutting down, or the job was cancelled or taken back: whatever it produced is discarded.
        }
        catch (Exception ex)
        {
            LogJobStopped(logger, job.Id, ex.GetType().Name);
            await TryFailAsync(job, $"internal error ({ex.GetType().Name})", GenerationMessages.Failed);
        }
        finally
        {
            onSent();
            await renewals.CancelAsync();
            await renewing;
        }
    }

    private async Task RunCallsAsync(ClaimedJob job, Action onSent, CancellationToken ct)
    {
        if (await store.LoadInputAsync(job, ct) is not { } input)
        {
            await store.FailAsync(job, "the parent, tree or key is gone", GenerationMessages.Failed, ct);
            return;
        }
        var key = _protector.Unprotect(input.EncryptedKey);
        if (await models.NewestAsync(input.Family, key, ct) is not { } model)
        {
            await store.FailAsync(job, "the models list could not be read", GenerationMessages.Failed, ct);
            return;
        }
        var request = GenerationPrompt.Build(input.Context, model);
        CallResult? last = null;
        while (await store.BeginAttemptAsync(job, ct) is { } attempt)
        {
            last = await claude.SendAsync(key, request, input.Context.Count, onSent, ct);
            switch (last.Outcome)
            {
                case CallOutcome.Ok:
                    await store.SaveAsync(job, last.Children!, ct);
                    return;
                case CallOutcome.KeyRejected:
                    await store.FailAsync(job, $"key rejected ({last.Reason})", GenerationMessages.KeyRejected, ct);
                    return;
                case CallOutcome.Failed:
                    await store.FailAsync(job, last.Reason, GenerationMessages.Failed, ct);
                    return;
            }
            // Malformed or transient: worth another call, if the job has one left.
            var wait = WaitBeforeRetry(last);
            // CANARY (b), to be reverted: no retry after the first call.
            if (attempt >= 1 || wait is null)
            {
                break;
            }
            await delay.WaitAsync(wait.Value, ct);
        }
        // Out of calls (or cancelled, in which case this changes nothing).
        await store.FailAsync(job, last?.Reason ?? "no calls left", GenerationMessages.Failed, ct);
    }

    /// <summary>How long to wait before retrying: at least the retry-after, if there is one; null if it is too long to wait.</summary>
    public static TimeSpan? WaitBeforeRetry(CallResult result)
    {
        ArgumentNullException.ThrowIfNull(result);
        if (result.RetryAfter is { } retryAfter)
        {
            return retryAfter > MaxRetryAfter ? null : retryAfter + TimeSpan.FromMilliseconds(250);
        }
        return RetryBackoff;
    }

    private async Task RenewWhileRunningAsync(ClaimedJob job, CancellationTokenSource lost, CancellationToken stop)
    {
        try
        {
            while (true)
            {
                await Task.Delay(_timings.Renew, stop);
                if (!await store.RenewAsync(job, stop))
                {
                    // Cancelled (the key was deleted) or taken back: stop the call; its result can't be saved anyway.
                    await lost.CancelAsync();
                    return;
                }
            }
        }
        catch (OperationCanceledException)
        {
            // The job ended.
        }
        catch (Exception ex)
        {
            LogRenewFailed(logger, job.Id, ex.GetType().Name);
        }
    }

    private async Task TryFailAsync(ClaimedJob job, string reason, string message)
    {
        try
        {
            await store.FailAsync(job, reason, message, CancellationToken.None);
        }
        catch (Exception ex)
        {
            // The lease runs out and the sweep takes the job back.
            LogFailFailed(logger, job.Id, ex.GetType().Name);
        }
    }

    [LoggerMessage(Level = LogLevel.Error, Message = "Generation worker: {Error}")]
    private static partial void LogWorkerFailed(ILogger logger, string error);

    [LoggerMessage(Level = LogLevel.Error, Message = "Generation job {JobId} stopped: {Error}")]
    private static partial void LogJobStopped(ILogger logger, Guid jobId, string error);

    [LoggerMessage(Level = LogLevel.Warning, Message = "Generation job {JobId}: renewing its lease failed ({Error})")]
    private static partial void LogRenewFailed(ILogger logger, Guid jobId, string error);

    [LoggerMessage(Level = LogLevel.Error, Message = "Generation job {JobId}: marking it failed didn't work ({Error})")]
    private static partial void LogFailFailed(ILogger logger, Guid jobId, string error);
}
