using System.Security.Cryptography;
using FractalMultiverse.Api.ApiKeys;
using FsCheck;
using FsCheck.Fluent;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.EntityFrameworkCore;

namespace FractalMultiverse.Tests;

/// <summary>
/// One key per account, under concurrency, against real Postgres (docs/verification.md, section 7:
/// "Duplicate signup and API-key operations"). Every request first waits at a gate inside the key
/// check, so all of them pass the early "is it taken?" lookup before any of them writes: the
/// interleaving where only the database's unique index can stop a duplicate.
/// </summary>
public class ApiKeyConcurrencyTests
{
    private const string Secret = "unit-test-secret-0123456789abcdef0123456789";
    private static readonly KeyedHasher Hasher = new(Secret);
    private static readonly IDataProtectionProvider DataProtection = new EphemeralDataProtectionProvider();

    private static string NewKey() => "sk-ant-FIXTURE-" + Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(20));

    /// <summary>Runs each (user, key) registration concurrently, each with its own DbContext.</summary>
    private static async Task<KeyRegistration[]> RegisterConcurrentlyAsync(SchemaDatabase db, List<(Guid User, string Key)> requests)
    {
        var validator = new GatedValidator(new Gate(requests.Count));
        return await Task.WhenAll(requests.Select(r => Task.Run(async () =>
        {
            await using var ctx = db.NewContext();
            var service = new ApiKeyService(ctx, Hasher, validator, DataProtection, TimeProvider.System);
            return await service.RegisterAsync(r.User, r.Key, CancellationToken.None);
        })));
    }

    [Fact]
    public async Task ManyAccountsRegisteringTheSameKeyAtOnceGiveExactlyOneSuccess()
    {
        await using var db = await SchemaDatabase.CreateAsync();
        const int accounts = 8;
        for (var round = 0; round < 10; round++)
        {
            var users = await db.AddUsersAsync(accounts);
            var key = NewKey();

            var results = await RegisterConcurrentlyAsync(db, [.. users.Select(u => (u, key))]);

            Assert.Equal(1, results.Count(r => r.Outcome == KeyRegistrationOutcome.Registered));
            Assert.Equal(accounts - 1, results.Count(r => r.Outcome == KeyRegistrationOutcome.Conflict));
            await using var ctx = db.NewContext();
            var hash = Hasher.HashApiKey(key);
            var holders = await ctx.ApiKeys.Where(k => k.KeyHash == hash).Select(k => k.UserId).ToListAsync(TestContext.Current.CancellationToken);
            var winner = users[Array.FindIndex(results, r => r.Outcome == KeyRegistrationOutcome.Registered)];
            Assert.Equal([winner], holders);
            // Only the winner is activated.
            var activated = await ctx.Users.Where(u => users.Contains(u.Id) && u.ActivatedAt != null).Select(u => u.Id).ToListAsync(TestContext.Current.CancellationToken);
            Assert.Equal([winner], activated);
        }
    }

    [Fact]
    public async Task OneAccountRegisteringSeveralKeysAtOnceKeepsExactlyOneOfThem()
    {
        await using var db = await SchemaDatabase.CreateAsync();
        for (var round = 0; round < 10; round++)
        {
            var user = (await db.AddUsersAsync(1))[0];
            var keys = Enumerable.Range(0, 6).Select(_ => NewKey()).ToList();

            var results = await RegisterConcurrentlyAsync(db, [.. keys.Select(k => (user, k))]);

            // None is mistaken for another account's key: they queue on the account and each replaces the last.
            Assert.All(results, r => Assert.Equal(KeyRegistrationOutcome.Registered, r.Outcome));
            await using var ctx = db.NewContext();
            var rows = await ctx.ApiKeys.Where(k => k.UserId == user).ToListAsync(TestContext.Current.CancellationToken);
            var row = Assert.Single(rows);
            Assert.Contains(keys, k => Hasher.HashApiKey(k).AsSpan().SequenceEqual(row.KeyHash));
            Assert.Equal(row.KeyHint, keys.Single(k => Hasher.HashApiKey(k).AsSpan().SequenceEqual(row.KeyHash))[^4..]);
        }
    }

    /// <summary>
    /// Two accounts swapping keys at the same moment: A asks for B's key while B asks for A's. Both
    /// requests pass the early lookup before either key is stored, then race. Each transaction can end
    /// up waiting on the other's uncommitted index entry, and Postgres aborts one with a deadlock.
    /// Both must still be answered as conflicts, never as an error, and neither stored key may change.
    /// </summary>
    [Fact]
    public async Task TwoAccountsSwappingKeysAtOnceBothGetAConflictAndKeepTheirKeys()
    {
        await using var db = await SchemaDatabase.CreateAsync();
        var ct = TestContext.Current.CancellationToken;
        for (var round = 0; round < 30; round++)
        {
            var users = await db.AddUsersAsync(2);
            var (a, b) = (users[0], users[1]);
            var (keyA, keyB) = (NewKey(), NewKey());

            var held = new HeldValidator();
            async Task<KeyRegistration> RegisterAsync(Guid user, string key, IAnthropicKeyValidator validator)
            {
                await using var ctx = db.NewContext();
                return await new ApiKeyService(ctx, Hasher, validator, DataProtection, TimeProvider.System).RegisterAsync(user, key, ct);
            }

            // The swap requests pass the "is it taken?" lookup now, while neither key is stored...
            var aWantsB = Task.Run(() => RegisterAsync(a, keyB, held), ct);
            var bWantsA = Task.Run(() => RegisterAsync(b, keyA, held), ct);
            while (held.Waiting < 2)
            {
                await Task.Delay(5, ct);
            }
            // ...then each account stores its own key, and the swap requests are released together.
            Assert.Equal(KeyRegistrationOutcome.Registered, (await RegisterAsync(a, keyA, new AcceptingValidator())).Outcome);
            Assert.Equal(KeyRegistrationOutcome.Registered, (await RegisterAsync(b, keyB, new AcceptingValidator())).Outcome);
            held.Release();
            var results = await Task.WhenAll(aWantsB, bWantsA);

            Assert.All(results, r => Assert.Equal(KeyRegistrationOutcome.Conflict, r.Outcome));
            await using var check = db.NewContext();
            var rows = await check.ApiKeys.Where(k => users.Contains(k.UserId)).ToDictionaryAsync(k => k.UserId, ct);
            Assert.Equal(Hasher.HashApiKey(keyA), rows[a].KeyHash);
            Assert.Equal(Hasher.HashApiKey(keyB), rows[b].KeyHash);
        }
    }

    /// <summary>
    /// Random batches of concurrent registrations, several accounts and several keys mixed. After each
    /// batch: no key is held by two accounts, no account holds two keys, every stored key is one its
    /// account registered successfully, and an account is activated exactly when one of its registrations succeeded.
    /// </summary>
    [Fact]
    public async Task RandomConcurrentRegistrationsKeepOneKeyPerAccountAndOneAccountPerKey()
    {
        await using var db = await SchemaDatabase.CreateAsync();
        var batches = Gen.Zip(Gen.Choose(0, 3), Gen.Choose(0, 2)).ListOf().Where(l => l.Count is >= 2 and <= 10);

        foreach (var batch in batches.Sample(25, 10))
        {
            var users = await db.AddUsersAsync(4);
            var keys = Enumerable.Range(0, 3).Select(_ => NewKey()).ToArray();
            var requests = batch.Select(p => (users[p.Item1], keys[p.Item2])).ToList();

            var results = await RegisterConcurrentlyAsync(db, requests);

            Assert.All(results, r => Assert.Contains(r.Outcome, new[] { KeyRegistrationOutcome.Registered, KeyRegistrationOutcome.Conflict }));
            Assert.Contains(results, r => r.Outcome == KeyRegistrationOutcome.Registered);

            await using var ctx = db.NewContext();
            var rows = await ctx.ApiKeys.Where(k => users.Contains(k.UserId)).ToListAsync(TestContext.Current.CancellationToken);
            Assert.Equal(rows.Count, rows.Select(r => r.UserId).Distinct().Count());
            Assert.Equal(rows.Count, rows.Select(r => Convert.ToHexString(r.KeyHash)).Distinct().Count());

            var succeeded = requests.Zip(results).Where(x => x.Second.Outcome == KeyRegistrationOutcome.Registered).Select(x => x.First).ToList();
            foreach (var row in rows)
            {
                Assert.Contains(succeeded, s => s.Item1 == row.UserId && Hasher.HashApiKey(s.Item2).AsSpan().SequenceEqual(row.KeyHash));
            }
            var activated = await ctx.Users.Where(u => users.Contains(u.Id) && u.ActivatedAt != null).Select(u => u.Id).ToListAsync(TestContext.Current.CancellationToken);
            Assert.Equal(succeeded.Select(s => s.Item1).Distinct().Order(), activated.Order());
            Assert.Equal(activated.Order(), rows.Select(r => r.UserId).Order());
        }
    }
}
