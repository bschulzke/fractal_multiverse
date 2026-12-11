using FractalMultiverse.Api.Data;
using FractalMultiverse.Api.Domain;
using FractalMultiverse.Api.Generation;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.EntityFrameworkCore;

namespace FractalMultiverse.Api.ApiKeys;

public enum KeyRegistrationOutcome
{
    Registered,
    /// <summary>Not shaped like an Anthropic key; the Anthropic API wasn't asked.</summary>
    Malformed,
    /// <summary>The Anthropic API refused the key.</summary>
    Rejected,
    /// <summary>Another account holds this key.</summary>
    Conflict,
    /// <summary>The Anthropic API failed, so the key couldn't be checked.</summary>
    Unavailable,
}

public sealed record KeyRegistration(KeyRegistrationOutcome Outcome, string? Hint = null, DateTimeOffset? ValidatedAt = null);

/// <summary>
/// Registers, replaces and deletes a user's Anthropic API key (SPEC.md, "Registering a key").
/// Each key belongs to at most one account: the unique index on api_keys."KeyHash" enforces it,
/// including when two accounts register the same key at the same moment.
/// </summary>
public sealed class ApiKeyService(
    AppDbContext db,
    KeyedHasher hasher,
    IAnthropicKeyValidator validator,
    IDataProtectionProvider dataProtection,
    TimeProvider clock)
{
    public const string ProtectorPurpose = "FractalMultiverse.ApiKeys.v1";
    public const int MaxKeyLength = 256;
    private const string KeyPrefix = "sk-ant-";

    private readonly IDataProtector _protector = dataProtection.CreateProtector(ProtectorPurpose);

    /// <summary>Anthropic keys are "sk-ant-" then letters, digits, '-' and '_'.</summary>
    public static bool IsWellFormed(string key) =>
        key.Length > KeyPrefix.Length + 4
        && key.Length <= MaxKeyLength
        && key.StartsWith(KeyPrefix, StringComparison.Ordinal)
        && key.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_');

    public async Task<KeyRegistration> RegisterAsync(Guid userId, string key, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(key);
        if (!IsWellFormed(key))
        {
            return new(KeyRegistrationOutcome.Malformed);
        }

        var hash = hasher.HashApiKey(key);
        // Cheap early answer; the unique index below is what actually guarantees one account per key.
        if (await db.ApiKeys.AnyAsync(k => k.KeyHash == hash && k.UserId != userId, ct))
        {
            return new(KeyRegistrationOutcome.Conflict);
        }

        switch (await validator.CheckAsync(key, ct))
        {
            case KeyCheck.Rejected:
                return new(KeyRegistrationOutcome.Rejected);
            case KeyCheck.Unavailable:
                return new(KeyRegistrationOutcome.Unavailable);
        }

        var hint = key[^4..];
        var encrypted = _protector.Protect(key);

        // Two accounts swapping keys at the same moment each wait on the other's uncommitted
        // index entry; Postgres aborts one of them. Running it again gives the right answer.
        for (var attempt = 1; ; attempt++)
        {
            try
            {
                return await StoreAsync(userId, hash, encrypted, hint, ct);
            }
            catch (Exception ex) when (attempt < MaxAttempts && PostgresErrors.IsRetryable(ex))
            {
                db.ChangeTracker.Clear();
            }
        }
    }

    private const int MaxAttempts = 3;

    private async Task<KeyRegistration> StoreAsync(Guid userId, byte[] hash, string encrypted, string hint, CancellationToken ct)
    {
        var now = clock.GetUtcNow();
        await using var tx = await db.Database.BeginTransactionAsync(ct);
        // One registration per account at a time, so an account's own concurrent requests
        // never collide on the api_keys primary key and get mistaken for another account's key.
        await db.Database.ExecuteSqlInterpolatedAsync($"""SELECT 1 FROM users WHERE "Id" = {userId} FOR UPDATE""", ct);
        var user = await db.Users.SingleAsync(u => u.Id == userId, ct);
        var row = await db.ApiKeys.SingleOrDefaultAsync(k => k.UserId == userId, ct);
        if (row is null)
        {
            row = new ApiKey { UserId = userId };
            db.ApiKeys.Add(row);
        }
        // Replacing overwrites the old hash and ciphertext in place: no copy of either is kept.
        row.KeyHash = hash;
        row.EncryptedKey = encrypted;
        row.KeyHint = hint;
        row.ValidatedAt = now;
        user.ActivatedAt ??= now;

        try
        {
            await db.SaveChangesAsync(ct);
            await tx.CommitAsync(ct);
        }
        catch (Exception ex) when (PostgresErrors.IsUniqueViolation(ex))
        {
            await tx.RollbackAsync(ct);
            db.ChangeTracker.Clear();
            return new(KeyRegistrationOutcome.Conflict);
        }

        return new(KeyRegistrationOutcome.Registered, hint, now);
    }

    /// <summary>
    /// Deletes the key, if any, and cancels the user's queued and running generation jobs, in one transaction.
    /// A worker still running one of them can't save its result or make another call afterwards.
    /// </summary>
    public async Task DeleteAsync(Guid userId, CancellationToken ct)
    {
        await using var tx = await db.Database.BeginTransactionAsync(ct);
        // The user's row first, as every node write does: a save in progress finishes before or not at all.
        await db.Database.ExecuteSqlInterpolatedAsync($"""SELECT 1 FROM users WHERE "Id" = {userId} FOR UPDATE""", ct);
        await db.ApiKeys.Where(k => k.UserId == userId).ExecuteDeleteAsync(ct);
        await JobStore.CancelUserJobsAsync(db, userId, ct);
        await tx.CommitAsync(ct);
    }
}
