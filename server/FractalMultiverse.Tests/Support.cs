using FractalMultiverse.Api.ApiKeys;
using FractalMultiverse.Api.Data;
using FractalMultiverse.Api.Domain;
using Microsoft.EntityFrameworkCore;

namespace FractalMultiverse.Tests;

/// <summary>A test database with the app's schema, and a fresh DbContext per caller (as per request in the app).</summary>
public sealed class SchemaDatabase : IAsyncDisposable
{
    private readonly TestDatabase _db;
    private readonly DbContextOptions<AppDbContext> _options;

    private SchemaDatabase(TestDatabase db)
    {
        _db = db;
        _options = new DbContextOptionsBuilder<AppDbContext>().UseNpgsql(db.ConnectionString).Options;
    }

    public static async Task<SchemaDatabase> CreateAsync()
    {
        var db = new SchemaDatabase(await TestDatabase.CreateAsync());
        await using var ctx = db.NewContext();
        await ctx.Database.EnsureCreatedAsync();
        return db;
    }

    public AppDbContext NewContext() => new(_options);

    public string ConnectionString => _db.ConnectionString;

    public async Task<Guid[]> AddUsersAsync(int count)
    {
        await using var ctx = NewContext();
        var users = Enumerable.Range(0, count).Select(i => new User
        {
            Id = Guid.NewGuid(),
            Provider = AuthProvider.Google,
            ProviderUserId = Guid.NewGuid().ToString("N"),
            Email = $"user{i}-{Guid.NewGuid():N}@example.test",
            CreatedAt = DateTimeOffset.UtcNow,
        }).ToList();
        ctx.Users.AddRange(users);
        await ctx.SaveChangesAsync();
        return [.. users.Select(u => u.Id)];
    }

    public ValueTask DisposeAsync() => _db.DisposeAsync();
}

/// <summary>
/// Holds every caller until <paramref name="participants"/> have arrived (or a timeout passes), so
/// concurrent operations all pass their early checks before any of them writes.
/// </summary>
public sealed class Gate(int participants)
{
    private readonly TaskCompletionSource _open = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private int _arrived;

    public async Task ArriveAsync()
    {
        if (Interlocked.Increment(ref _arrived) >= participants)
        {
            _open.TrySetResult();
        }
        try
        {
            await _open.Task.WaitAsync(TimeSpan.FromSeconds(10));
        }
        catch (TimeoutException)
        {
            // Proceed anyway: the assertions still hold, the interleaving is just less adversarial.
        }
    }
}

/// <summary>An Anthropic API stand-in that accepts every key, after waiting at a gate.</summary>
public sealed class GatedValidator(Gate gate) : IAnthropicKeyValidator
{
    public async Task<KeyCheck> CheckAsync(string key, CancellationToken ct)
    {
        await gate.ArriveAsync();
        return KeyCheck.Valid;
    }
}

/// <summary>An Anthropic API stand-in that accepts every key once the test releases it.</summary>
public sealed class HeldValidator : IAnthropicKeyValidator
{
    private readonly TaskCompletionSource _release = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private int _waiting;

    public int Waiting => Volatile.Read(ref _waiting);

    public void Release() => _release.TrySetResult();

    public async Task<KeyCheck> CheckAsync(string key, CancellationToken ct)
    {
        Interlocked.Increment(ref _waiting);
        await _release.Task.WaitAsync(TimeSpan.FromSeconds(30), ct);
        return KeyCheck.Valid;
    }
}

/// <summary>An Anthropic API stand-in that accepts every key at once.</summary>
public sealed class AcceptingValidator : IAnthropicKeyValidator
{
    public Task<KeyCheck> CheckAsync(string key, CancellationToken ct) => Task.FromResult(KeyCheck.Valid);
}
