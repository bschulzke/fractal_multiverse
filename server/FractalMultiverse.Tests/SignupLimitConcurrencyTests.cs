using System.Net;
using FractalMultiverse.Api.ApiKeys;
using FractalMultiverse.Api.Auth;
using FractalMultiverse.Api.Domain;
using Microsoft.EntityFrameworkCore;

namespace FractalMultiverse.Tests;

/// <summary>The per-IP signup limit and duplicate signups, under concurrency, against real Postgres.</summary>
public class SignupLimitConcurrencyTests
{
    private static readonly KeyedHasher Hasher = new("unit-test-secret-0123456789abcdef0123456789");

    private static async Task<SignInResult[]> SignInConcurrentlyAsync(SchemaDatabase db, IEnumerable<(string ProviderUserId, IPAddress Ip)> attempts) =>
        await Task.WhenAll(attempts.Select(a => Task.Run(async () =>
        {
            await using var ctx = db.NewContext();
            return await new AccountService(ctx, Hasher, TimeProvider.System)
                .SignInAsync(AuthProvider.Google, a.ProviderUserId, $"{a.ProviderUserId}@example.test", a.Ip, CancellationToken.None);
        })));

    [Fact]
    public async Task SimultaneousNewSignupsFromOneIpCreateExactlyTheAllowance()
    {
        await using var db = await SchemaDatabase.CreateAsync();
        for (var round = 0; round < 5; round++)
        {
            var ip = IPAddress.Parse($"198.18.{round}.1");
            var ids = Enumerable.Range(0, 8).Select(_ => Guid.NewGuid().ToString("N")).ToList();

            var results = await SignInConcurrentlyAsync(db, ids.Select(id => (id, ip)));

            Assert.Equal(Limits.SignupsPerIpPerDay, results.Count(r => r.Outcome == SignInOutcome.SignedIn));
            await using var ctx = db.NewContext();
            Assert.Equal(Limits.SignupsPerIpPerDay, await ctx.Users.CountAsync(u => ids.Contains(u.ProviderUserId), TestContext.Current.CancellationToken));
            var refusedUsers = results.Where(r => r.Outcome == SignInOutcome.SignupLimitReached).Select(r => r.UserId).Distinct();
            Assert.Equal([Guid.Empty], refusedUsers);
        }
    }

    [Fact]
    public async Task ReturningUsersAreNotCountedAndStillSignInAtTheLimit()
    {
        await using var db = await SchemaDatabase.CreateAsync();
        var ip = IPAddress.Parse("198.19.0.1");
        var first = await SignInConcurrentlyAsync(db, [("returning", ip)]);
        await SignInConcurrentlyAsync(db, [("second", ip), ("third", ip)]);

        var again = await SignInConcurrentlyAsync(db, [("returning", ip), ("returning", ip), ("fourth", ip)]);

        Assert.Equal(first[0].UserId, again[0].UserId);
        Assert.Equal(first[0].UserId, again[1].UserId);
        Assert.Equal(SignInOutcome.SignupLimitReached, again[2].Outcome);
        // Each sign-in is its own session.
        Assert.NotEqual(again[0].SessionId, again[1].SessionId);
    }

    private sealed class MovableClock(DateTimeOffset start) : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = start;

        public override DateTimeOffset GetUtcNow() => Now;
    }

    [Fact]
    public async Task ASignupExactlyOneDayOldNoLongerCounts()
    {
        await using var db = await SchemaDatabase.CreateAsync();
        var ct = TestContext.Current.CancellationToken;
        var ip = IPAddress.Parse("198.19.2.1");
        var start = new DateTimeOffset(2026, 3, 1, 9, 0, 0, TimeSpan.Zero);
        var clock = new MovableClock(start);
        async Task<SignInOutcome> SignUpAsync(string id)
        {
            await using var ctx = db.NewContext();
            return (await new AccountService(ctx, Hasher, clock).SignInAsync(AuthProvider.GitHub, id, $"{id}@example.test", ip, ct)).Outcome;
        }
        foreach (var id in new[] { "edge-1", "edge-2", "edge-3" })
        {
            Assert.Equal(SignInOutcome.SignedIn, await SignUpAsync(id));
        }

        clock.Now = start + AccountService.SignupWindow;

        Assert.Equal(SignInOutcome.SignedIn, await SignUpAsync("edge-4"));
    }

    [Fact]
    public async Task TheAllowanceComesBackOneDayAfterEachSignupAndNotBefore()
    {
        await using var db = await SchemaDatabase.CreateAsync();
        var ct = TestContext.Current.CancellationToken;
        var ip = IPAddress.Parse("198.19.1.1");
        var clock = new MovableClock(new DateTimeOffset(2026, 1, 1, 12, 0, 0, TimeSpan.Zero));
        async Task<SignInOutcome> SignUpAsync(string id)
        {
            await using var ctx = db.NewContext();
            return (await new AccountService(ctx, Hasher, clock).SignInAsync(AuthProvider.GitHub, id, $"{id}@example.test", ip, ct)).Outcome;
        }

        Assert.Equal(SignInOutcome.SignedIn, await SignUpAsync("day-1"));
        clock.Now += TimeSpan.FromHours(1);
        Assert.Equal(SignInOutcome.SignedIn, await SignUpAsync("day-2"));
        Assert.Equal(SignInOutcome.SignedIn, await SignUpAsync("day-3"));
        Assert.Equal(SignInOutcome.SignupLimitReached, await SignUpAsync("day-4"));

        // Exactly one day after the first signup, it still counts.
        clock.Now = new DateTimeOffset(2026, 1, 2, 12, 0, 0, TimeSpan.Zero) - TimeSpan.FromTicks(10);
        Assert.Equal(SignInOutcome.SignupLimitReached, await SignUpAsync("day-4"));
        // Just past it, one place opens up (the other two signups are an hour younger).
        clock.Now = new DateTimeOffset(2026, 1, 2, 12, 0, 1, TimeSpan.Zero);
        Assert.Equal(SignInOutcome.SignedIn, await SignUpAsync("day-4"));
        Assert.Equal(SignInOutcome.SignupLimitReached, await SignUpAsync("day-5"));
        // Expired signups are deleted, not kept: only the three from the last day remain.
        await using var check = db.NewContext();
        Assert.Equal(3, await check.Signups.CountAsync(ct));
    }

    [Fact]
    public async Task TheSameIdentitySigningUpAtOnceFromManyAddressesGetsOneAccount()
    {
        await using var db = await SchemaDatabase.CreateAsync();
        for (var round = 0; round < 5; round++)
        {
            var identity = Guid.NewGuid().ToString("N");
            var results = await SignInConcurrentlyAsync(db,
                Enumerable.Range(1, 6).Select(i => (identity, IPAddress.Parse($"198.18.200.{(round * 10) + i}"))));

            Assert.All(results, r => Assert.Equal(SignInOutcome.SignedIn, r.Outcome));
            Assert.Single(results.Select(r => r.UserId).Distinct());
            await using var ctx = db.NewContext();
            Assert.Equal(1, await ctx.Users.CountAsync(u => u.ProviderUserId == identity, TestContext.Current.CancellationToken));
        }
    }
}
