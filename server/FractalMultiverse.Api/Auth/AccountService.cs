using System.Buffers.Binary;
using System.Net;
using FractalMultiverse.Api.ApiKeys;
using FractalMultiverse.Api.Data;
using FractalMultiverse.Api.Domain;
using Microsoft.EntityFrameworkCore;

namespace FractalMultiverse.Api.Auth;

public enum SignInOutcome
{
    SignedIn,
    /// <summary>A new account would exceed the signups allowed from this client IP today.</summary>
    SignupLimitReached,
}

public sealed record SignInResult(SignInOutcome Outcome, Guid UserId = default, Guid SessionId = default);

/// <summary>Finds or creates the account for a provider identity, and opens and ends sessions.</summary>
public sealed class AccountService(AppDbContext db, KeyedHasher hasher, TimeProvider clock)
{
    public static readonly TimeSpan SessionLifetime = TimeSpan.FromDays(14);
    public static readonly TimeSpan SignupWindow = TimeSpan.FromDays(1);

    /// <summary>
    /// Signs in a returning user, or creates the account for a new one unless the client IP has already
    /// made <see cref="Limits.SignupsPerIpPerDay"/> signups in the last day. Returning users aren't counted.
    /// </summary>
    public async Task<SignInResult> SignInAsync(AuthProvider provider, string providerUserId, string email, IPAddress? clientIp, CancellationToken ct)
    {
        var userId = await FindUserAsync(provider, providerUserId, ct);
        if (userId is null)
        {
            try
            {
                userId = await CreateUserAsync(provider, providerUserId, email, clientIp, ct);
            }
            catch (Exception ex) when (PostgresErrors.IsUniqueViolation(ex))
            {
                // The same identity signed up at the same moment from somewhere else: use that account.
                db.ChangeTracker.Clear();
                userId = await FindUserAsync(provider, providerUserId, ct);
            }
            if (userId is null)
            {
                return new(SignInOutcome.SignupLimitReached);
            }
        }

        var now = clock.GetUtcNow();
        var session = new Session { Id = Guid.NewGuid(), UserId = userId.Value, CreatedAt = now, ExpiresAt = now + SessionLifetime };
        db.Sessions.Add(session);
        await db.SaveChangesAsync(ct);
        return new(SignInOutcome.SignedIn, userId.Value, session.Id);
    }

    public async Task<bool> IsSessionActiveAsync(Guid sessionId, Guid userId, CancellationToken ct)
    {
        var now = clock.GetUtcNow();
        return await db.Sessions.AnyAsync(s => s.Id == sessionId && s.UserId == userId && s.ExpiresAt > now, ct);
    }

    public Task EndSessionAsync(Guid sessionId, CancellationToken ct) =>
        db.Sessions.Where(s => s.Id == sessionId).ExecuteDeleteAsync(ct);

    private async Task<Guid?> FindUserAsync(AuthProvider provider, string providerUserId, CancellationToken ct) =>
        await db.Users
            .Where(u => u.Provider == provider && u.ProviderUserId == providerUserId)
            .Select(u => (Guid?)u.Id)
            .SingleOrDefaultAsync(ct);

    /// <returns>The new user's ID, or null if the IP's signup allowance is used up.</returns>
    private async Task<Guid?> CreateUserAsync(AuthProvider provider, string providerUserId, string email, IPAddress? clientIp, CancellationToken ct)
    {
        var ipHash = hasher.HashIp(clientIp);
        var now = clock.GetUtcNow();

        await using var tx = await db.Database.BeginTransactionAsync(ct);
        // Count-then-insert is atomic per IP: concurrent signups from one address queue on this lock.
        var lockKey = BinaryPrimitives.ReadInt64BigEndian(ipHash);
        await db.Database.ExecuteSqlInterpolatedAsync($"SELECT pg_advisory_xact_lock({lockKey})", ct);

        var since = now - SignupWindow;
        var recent = await db.Signups.CountAsync(s => s.IpHash == ipHash && s.CreatedAt > since, ct);
        if (recent >= Limits.SignupsPerIpPerDay)
        {
            return null;
        }

        var user = new User
        {
            Id = Guid.NewGuid(),
            Provider = provider,
            ProviderUserId = providerUserId,
            Email = email,
            CreatedAt = now,
        };
        db.Users.Add(user);
        db.Signups.Add(new Signup { Id = Guid.NewGuid(), IpHash = ipHash, CreatedAt = now });
        await db.SaveChangesAsync(ct);
        await tx.CommitAsync(ct);

        // Signups older than the window no longer count; delete them. SKIP LOCKED: concurrent
        // signups never wait on each other here, so this can't deadlock with them.
        await db.Database.ExecuteSqlInterpolatedAsync(
            $"""DELETE FROM signups WHERE "Id" IN (SELECT "Id" FROM signups WHERE "CreatedAt" <= {since} FOR UPDATE SKIP LOCKED)""", ct);
        return user.Id;
    }
}
