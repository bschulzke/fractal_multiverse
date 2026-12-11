using System.Security.Cryptography;
using FractalMultiverse.Api.Data;
using FractalMultiverse.Api.Domain;
using FractalMultiverse.Api.Trees;
using FsCheck;
using FsCheck.Fluent;
using Microsoft.EntityFrameworkCore;

namespace FractalMultiverse.Tests;

/// <summary>
/// TreeService against real Postgres: node counts, subtree deletion, the cap under concurrency,
/// and ownership. Each test gets its own database.
/// </summary>
public class TreeServiceTests
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static NewTree Settings(int depth = 5) =>
        new("Fixture tree", "A synthetic seed event.", 3, depth, TimeMode.Fixed, 1, 0, 0, 50, GenerationMode.Full, ModelFamily.Sonnet);

    private static NewCustomNode Child(string title = "Custom") => new(title, "", "", null, "");

    private static async Task<Guid[]> ActivatedUsersAsync(SchemaDatabase db, int count)
    {
        var users = await db.AddUsersAsync(count);
        await using var ctx = db.NewContext();
        foreach (var id in users)
        {
            ctx.ApiKeys.Add(new ApiKey { UserId = id, KeyHash = RandomNumberGenerator.GetBytes(32), EncryptedKey = "fixture", KeyHint = "ABCD", ValidatedAt = DateTimeOffset.UtcNow });
        }
        await ctx.SaveChangesAsync(Ct);
        return users;
    }

    private static TreeService Service(AppDbContext ctx) => new(ctx, TimeProvider.System);

    private static async Task<T> WithServiceAsync<T>(SchemaDatabase db, Func<TreeService, Task<T>> action)
    {
        await using var ctx = db.NewContext();
        return await action(Service(ctx));
    }

    private static async Task<TreeDto> CreateAsync(SchemaDatabase db, Guid user, int depth = 5)
    {
        var result = await WithServiceAsync(db, s => s.CreateAsync(user, Settings(depth), Ct));
        Assert.Equal(TreeOutcome.Ok, result.Outcome);
        return result.Value!;
    }

    private static async Task<(int Count, int Rows)> CountsAsync(SchemaDatabase db, Guid user)
    {
        await using var ctx = db.NewContext();
        var count = await ctx.Users.Where(u => u.Id == user).Select(u => u.NodeCount).SingleAsync(Ct);
        var rows = await ctx.Nodes.CountAsync(n => ctx.Trees.Any(t => t.Id == n.TreeId && t.UserId == user), Ct);
        return (count, rows);
    }

    /// <summary>Brings the user to <paramref name="total"/> nodes with a seeded filler tree (seed + children), as the acceptance tests do.</summary>
    private static async Task SeedFillerAsync(SchemaDatabase db, Guid user, int nodes)
    {
        await using var ctx = db.NewContext();
        var tree = new Tree { Id = Guid.NewGuid(), UserId = user, Title = "Filler", Breadth = 3, Depth = 1, CreatedAt = DateTimeOffset.UtcNow, UpdatedAt = DateTimeOffset.UtcNow };
        var seed = new Node { Id = Guid.NewGuid(), TreeId = tree.Id, Title = "Filler seed", Origin = NodeOrigin.Custom, Status = NodeStatus.Ready };
        ctx.Trees.Add(tree);
        ctx.Nodes.Add(seed);
        ctx.Nodes.AddRange(Enumerable.Range(1, nodes - 1).Select(i => new Node { Id = Guid.NewGuid(), TreeId = tree.Id, ParentId = seed.Id, Title = $"Filler {i}", Origin = NodeOrigin.Custom, Status = NodeStatus.Ready, SortOrder = i }));
        await ctx.SaveChangesAsync(Ct);
        await ctx.Users.Where(u => u.Id == user).ExecuteUpdateAsync(s => s.SetProperty(u => u.NodeCount, u => u.NodeCount + nodes), Ct);
    }

    [Fact]
    public async Task ANewTreeHoldsOnlyItsSeedAndCountsIt()
    {
        await using var db = await SchemaDatabase.CreateAsync();
        var user = (await ActivatedUsersAsync(db, 1))[0];
        var tree = await CreateAsync(db, user);
        var seed = Assert.Single(tree.Nodes);
        Assert.Equal((null, 0, "custom", "ready"), (seed.ParentId, seed.Depth, seed.Origin, seed.Status));
        Assert.Equal("A synthetic seed event.", seed.Summary);
        Assert.Equal((1, 1), await CountsAsync(db, user));
    }

    [Fact]
    public async Task AnAccountWithoutAKeyCanCreateNothing()
    {
        await using var db = await SchemaDatabase.CreateAsync();
        var user = (await db.AddUsersAsync(1))[0];
        Assert.Equal(TreeOutcome.NoKey, (await WithServiceAsync(db, s => s.CreateAsync(user, Settings(), Ct))).Outcome);
        Assert.Equal((0, 0), await CountsAsync(db, user));
    }

    [Fact]
    public async Task AChildBelowTheTreesDepthIsRefused()
    {
        await using var db = await SchemaDatabase.CreateAsync();
        var user = (await ActivatedUsersAsync(db, 1))[0];
        var tree = await CreateAsync(db, user, depth: 1);
        var child = await WithServiceAsync(db, s => s.AddCustomChildAsync(user, tree.Id, tree.Nodes[0].Id, Child(), Ct));
        Assert.Equal((TreeOutcome.Ok, 1), (child.Outcome, child.Value!.Depth));
        var tooDeep = await WithServiceAsync(db, s => s.AddCustomChildAsync(user, tree.Id, child.Value.Id, Child(), Ct));
        Assert.Equal(TreeOutcome.TooDeep, tooDeep.Outcome);
        Assert.Equal((2, 2), await CountsAsync(db, user));
    }

    [Fact]
    public async Task AnotherUsersTreesAndNodesAreNotFoundAndUnchanged()
    {
        await using var db = await SchemaDatabase.CreateAsync();
        var users = await ActivatedUsersAsync(db, 2);
        var tree = await CreateAsync(db, users[0]);
        var seedId = tree.Nodes[0].Id;
        var child = (await WithServiceAsync(db, s => s.AddCustomChildAsync(users[0], tree.Id, seedId, Child(), Ct))).Value!;

        Assert.Null(await WithServiceAsync(db, s => s.GetAsync(users[1], tree.Id, Ct)));
        Assert.Equal(TreeOutcome.NotFound, (await WithServiceAsync(db, s => s.AddCustomChildAsync(users[1], tree.Id, seedId, Child(), Ct))).Outcome);
        Assert.Equal(TreeOutcome.NotFound, (await WithServiceAsync(db, s => s.DeleteNodeAsync(users[1], tree.Id, child.Id, Ct))).Outcome);
        Assert.Equal(TreeOutcome.NotFound, (await WithServiceAsync(db, s => s.RenameAsync(users[1], tree.Id, "Taken", Ct))).Outcome);
        Assert.Equal(TreeOutcome.NotFound, await WithServiceAsync(db, s => s.DeleteTreeAsync(users[1], tree.Id, Ct)));

        Assert.Equal((2, 2), await CountsAsync(db, users[0]));
        Assert.Equal((0, 0), await CountsAsync(db, users[1]));
        Assert.Equal("Fixture tree", (await WithServiceAsync(db, s => s.GetAsync(users[0], tree.Id, Ct)))!.Title);
    }

    [Fact]
    public async Task TheSeedCannotBeDeletedOnItsOwn()
    {
        await using var db = await SchemaDatabase.CreateAsync();
        var user = (await ActivatedUsersAsync(db, 1))[0];
        var tree = await CreateAsync(db, user);
        Assert.Equal(TreeOutcome.IsSeed, (await WithServiceAsync(db, s => s.DeleteNodeAsync(user, tree.Id, tree.Nodes[0].Id, Ct))).Outcome);
        Assert.Equal((1, 1), await CountsAsync(db, user));
    }

    /// <summary>
    /// Random tree shapes, built through the service: node i's parent is a random earlier node.
    /// Deleting a random non-seed node removes exactly its subtree (checked against an in-memory
    /// model), and NodeCount equals the rows after every step. Deleting the tree brings both to 0.
    /// </summary>
    [Fact]
    public async Task DeletingANodeRemovesExactlyItsSubtreeAndNodeCountFollows()
    {
        await using var db = await SchemaDatabase.CreateAsync();
        // Node i (1-based) gets parent r[i-1] mod i: any earlier node, so every shape is a valid tree.
        var shapes = Gen.Zip(Gen.Choose(0, 10_000).ListOf().Where(r => r.Count is >= 1 and <= 24), Gen.Choose(0, 10_000));

        foreach (var (draws, victimDraw) in shapes.Sample(30, 20))
        {
            var user = (await ActivatedUsersAsync(db, 1))[0];
            var tree = await CreateAsync(db, user, depth: TreeRules.MaxDepth);
            var ids = new List<Guid> { tree.Nodes[0].Id };
            var modelParent = new Dictionary<Guid, Guid>();
            for (var i = 1; i <= draws.Count; i++)
            {
                // Chosen once, before ids grows: the model must record the parent the node was really added under.
                var parent = ids[Math.Min(draws[i - 1] % i, ids.Count - 1)];
                var added = await WithServiceAsync(db, s => s.AddCustomChildAsync(user, tree.Id, parent, Child(), Ct));
                if (added.Outcome == TreeOutcome.TooDeep)
                {
                    continue; // deeper than the tree allows; the model skips it too
                }
                Assert.Equal(TreeOutcome.Ok, added.Outcome);
                ids.Add(added.Value!.Id);
                modelParent[added.Value.Id] = parent;
            }
            Assert.Equal((ids.Count, ids.Count), await CountsAsync(db, user));

            var target = ids[victimDraw % ids.Count];
            if (target == ids[0])
            {
                continue;
            }
            var expected = Subtree(target, modelParent);
            var removed = await WithServiceAsync(db, s => s.DeleteNodeAsync(user, tree.Id, target, Ct));
            Assert.Equal((TreeOutcome.Ok, (int?)expected.Count), (removed.Outcome, removed.Value));

            var remaining = (await WithServiceAsync(db, s => s.GetAsync(user, tree.Id, Ct)))!.Nodes.Select(n => n.Id).ToHashSet();
            Assert.Equal(ids.Where(id => !expected.Contains(id)).ToHashSet(), remaining);
            Assert.Equal((remaining.Count, remaining.Count), await CountsAsync(db, user));

            Assert.Equal(TreeOutcome.Ok, await WithServiceAsync(db, s => s.DeleteTreeAsync(user, tree.Id, Ct)));
            Assert.Equal((0, 0), await CountsAsync(db, user));
        }
    }

    private static HashSet<Guid> Subtree(Guid root, Dictionary<Guid, Guid> parentOf)
    {
        var result = new HashSet<Guid> { root };
        bool grew;
        do
        {
            grew = false;
            foreach (var (child, parent) in parentOf)
            {
                if (result.Contains(parent) && result.Add(child))
                {
                    grew = true;
                }
            }
        }
        while (grew);
        return result;
    }

    [Theory]
    [InlineData(Limits.NodesPerUser - 2, true)]
    [InlineData(Limits.NodesPerUser - 1, true)]
    [InlineData(Limits.NodesPerUser, false)]
    public async Task TheCapBoundaries(int before, bool accepted)
    {
        await using var db = await SchemaDatabase.CreateAsync();
        var user = (await ActivatedUsersAsync(db, 1))[0];
        var tree = await CreateAsync(db, user);
        await SeedFillerAsync(db, user, before - 1);

        var result = await WithServiceAsync(db, s => s.AddCustomChildAsync(user, tree.Id, tree.Nodes[0].Id, Child(), Ct));
        var after = before + (accepted ? 1 : 0);
        Assert.Equal(accepted ? TreeOutcome.Ok : TreeOutcome.OverCap, result.Outcome);
        if (!accepted)
        {
            Assert.Equal((1, 0), (result.Requested, result.Remaining));
            Assert.Equal(TreeOutcome.OverCap, (await WithServiceAsync(db, s => s.CreateAsync(user, Settings(), Ct))).Outcome);
        }
        Assert.Equal((after, after), await CountsAsync(db, user));
    }

    /// <summary>With room for one node, many simultaneous additions and creations give exactly one success.</summary>
    [Fact]
    public async Task ConcurrentAdditionsAtCapMinusOneGiveExactlyOneSuccess()
    {
        await using var db = await SchemaDatabase.CreateAsync();
        const int requests = 12;
        for (var round = 0; round < 8; round++)
        {
            var user = (await ActivatedUsersAsync(db, 1))[0];
            var tree = await CreateAsync(db, user);
            await SeedFillerAsync(db, user, Limits.NodesPerUser - 2);

            var gate = new Gate(requests);
            var results = await Task.WhenAll(Enumerable.Range(0, requests).Select(i => Task.Run(async () =>
            {
                await using var ctx = db.NewContext();
                await gate.ArriveAsync();
                return i % 3 == 0
                    ? (await Service(ctx).CreateAsync(user, Settings(), Ct)).Outcome
                    : (await Service(ctx).AddCustomChildAsync(user, tree.Id, tree.Nodes[0].Id, Child(), Ct)).Outcome;
            })));

            Assert.Equal(1, results.Count(r => r == TreeOutcome.Ok));
            Assert.Equal(requests - 1, results.Count(r => r == TreeOutcome.OverCap));
            Assert.Equal((Limits.NodesPerUser, Limits.NodesPerUser), await CountsAsync(db, user));
        }
    }

    /// <summary>Deleting trees and nodes while nodes are added to them leaves NodeCount equal to the rows.</summary>
    [Fact]
    public async Task ConcurrentDeletesAndAdditionsKeepNodeCountEqualToTheRows()
    {
        await using var db = await SchemaDatabase.CreateAsync();
        for (var round = 0; round < 6; round++)
        {
            var user = (await ActivatedUsersAsync(db, 1))[0];
            var doomed = await CreateAsync(db, user);
            var kept = await CreateAsync(db, user);
            var branch = (await WithServiceAsync(db, s => s.AddCustomChildAsync(user, kept.Id, kept.Nodes[0].Id, Child(), Ct))).Value!;

            var gate = new Gate(9);
            var ops = new List<Func<TreeService, Task>>
            {
                s => s.DeleteTreeAsync(user, doomed.Id, Ct),
                s => s.DeleteNodeAsync(user, kept.Id, branch.Id, Ct),
            };
            for (var i = 0; i < 4; i++)
            {
                ops.Add(s => s.AddCustomChildAsync(user, doomed.Id, doomed.Nodes[0].Id, Child(), Ct));
            }
            for (var i = 0; i < 3; i++)
            {
                ops.Add(s => s.AddCustomChildAsync(user, kept.Id, branch.Id, Child(), Ct));
            }
            await Task.WhenAll(ops.Select(op => Task.Run(async () =>
            {
                await using var ctx = db.NewContext();
                await gate.ArriveAsync();
                await op(Service(ctx));
            })));

            var (count, rows) = await CountsAsync(db, user);
            Assert.Equal(rows, count);
            Assert.Equal(1, rows); // only kept's seed survives: doomed and branch's subtree are gone
        }
    }

    [Fact]
    public async Task TheDatabaseRefusesANodeCountOverTheCap()
    {
        await using var db = await SchemaDatabase.CreateAsync();
        var user = (await db.AddUsersAsync(1))[0];
        await using var ctx = db.NewContext();
        var ex = await Assert.ThrowsAnyAsync<Exception>(() =>
            ctx.Users.Where(u => u.Id == user).ExecuteUpdateAsync(s => s.SetProperty(u => u.NodeCount, Limits.NodesPerUser + 1), Ct));
        Assert.Equal(Npgsql.PostgresErrorCodes.CheckViolation, PostgresErrors.Find(ex)?.SqlState);
    }

    [Fact]
    public async Task NodesReservedByGenerationUnderWayCountAgainstTheCapForTreesAndCustomNodes()
    {
        await using var db = await SchemaDatabase.CreateAsync();
        var user = (await ActivatedUsersAsync(db, 1))[0];
        var tree = await CreateAsync(db, user);
        var seed = tree.Nodes[0].Id;
        await SeedFillerAsync(db, user, Limits.NodesPerUser - 1 - 3);
        await using (var ctx = db.NewContext())
        {
            // A queued job that will add 3 nodes (breadth 3, one level).
            ctx.GenerationJobs.Add(new GenerationJob { Id = Guid.NewGuid(), TreeId = tree.Id, ParentNodeId = seed, ParentVersion = 1, Status = JobStatus.Queued, Levels = 1, CreatedAt = DateTimeOffset.UtcNow });
            await ctx.SaveChangesAsync(Ct);
        }

        var create = await WithServiceAsync(db, s => s.CreateAsync(user, Settings(), Ct));
        Assert.Equal((TreeOutcome.OverCap, 1, 0), (create.Outcome, create.Requested, create.Remaining));
        var child = await WithServiceAsync(db, s => s.AddCustomChildAsync(user, tree.Id, seed, Child(), Ct));
        Assert.Equal((TreeOutcome.OverCap, 1, 0), (child.Outcome, child.Requested, child.Remaining));
        Assert.Equal((Limits.NodesPerUser - 3, Limits.NodesPerUser - 3), await CountsAsync(db, user));

        // Once the job ends, the room is back.
        await using (var ctx = db.NewContext())
        {
            await ctx.GenerationJobs.ExecuteUpdateAsync(s => s.SetProperty(j => j.Status, JobStatus.Failed), Ct);
        }
        Assert.Equal(TreeOutcome.Ok, (await WithServiceAsync(db, s => s.AddCustomChildAsync(user, tree.Id, seed, Child(), Ct))).Outcome);
        Assert.Equal(TreeOutcome.Ok, (await WithServiceAsync(db, s => s.CreateAsync(user, Settings(), Ct))).Outcome);
    }
}
