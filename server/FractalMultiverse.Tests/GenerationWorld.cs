using System.Security.Cryptography;
using FractalMultiverse.Api.ApiKeys;
using FractalMultiverse.Api.Data;
using FractalMultiverse.Api.Domain;
using FractalMultiverse.Api.Generation;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace FractalMultiverse.Tests;

/// <summary>
/// One database per test class (xUnit runs a class's tests one at a time). Each test's
/// <see cref="GenerationWorld"/> empties it first, so tests start from nothing without paying
/// for a new database each.
/// </summary>
public sealed class GenerationDatabase : IAsyncLifetime
{
    private SchemaDatabase? _db;

    public SchemaDatabase Db => _db ?? throw new InvalidOperationException("Not initialized.");

    public async ValueTask InitializeAsync() => _db = await SchemaDatabase.CreateAsync();

    public async Task EmptyAsync()
    {
        await using var ctx = Db.NewContext();
        // Table names come from the database's own catalog, not from input.
        await ctx.Database.ExecuteSqlRawAsync("""
            DO $$ BEGIN
              EXECUTE (SELECT 'TRUNCATE TABLE ' || string_agg(format('%I', tablename), ', ') || ' CASCADE'
                       FROM pg_tables WHERE schemaname = 'public');
            END $$;
            """, TestContext.Current.CancellationToken);
    }

    public async ValueTask DisposeAsync()
    {
        if (_db is not null)
        {
            await _db.DisposeAsync();
        }
    }
}

/// <summary>
/// A database with the app's schema, and the pieces generation runs on: a JobStore, a key ring, and
/// helpers that write users, trees, nodes and jobs directly (keeping NodeCount equal to the rows).
/// </summary>
public sealed class GenerationWorld : IAsyncDisposable
{
    public const string Key = "sk-ant-FIXTURE-generation-world-0000";

    private readonly ServiceProvider _services;
    private readonly bool _ownsDb;

    private GenerationWorld(SchemaDatabase db, bool ownsDb)
    {
        _ownsDb = ownsDb;
        Db = db;
        _services = new ServiceCollection()
            .AddDbContext<AppDbContext>(o => o.UseNpgsql(db.ConnectionString))
            .BuildServiceProvider();
        Store = new JobStore(_services.GetRequiredService<IServiceScopeFactory>(), TimeProvider.System);
    }

    public SchemaDatabase Db { get; }
    public JobStore Store { get; }
    public IDataProtectionProvider Protection { get; } = new EphemeralDataProtectionProvider();
    public GenerationSignal Signal { get; } = new();

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    /// <summary>A world in a database of its own, for a test that changes the schema.</summary>
    public static async Task<GenerationWorld> CreateAsync() => new(await SchemaDatabase.CreateAsync(), ownsDb: true);

    /// <summary>A world in the test class's database, emptied first.</summary>
    public static async Task<GenerationWorld> CreateAsync(GenerationDatabase shared)
    {
        ArgumentNullException.ThrowIfNull(shared);
        await shared.EmptyAsync();
        return new(shared.Db, ownsDb: false);
    }

    public AppDbContext NewContext() => Db.NewContext();

    public GenerationService Service(AppDbContext ctx) => new(ctx, TimeProvider.System, Signal);

    /// <summary>A user, with <see cref="Key"/> (encrypted as the app stores it) unless <paramref name="withKey"/> is false.</summary>
    public async Task<Guid> UserAsync(bool withKey = true, string key = Key)
    {
        var id = (await Db.AddUsersAsync(1))[0];
        if (withKey)
        {
            await using var ctx = NewContext();
            ctx.ApiKeys.Add(new ApiKey
            {
                UserId = id,
                KeyHash = RandomNumberGenerator.GetBytes(32),
                EncryptedKey = Protection.CreateProtector(ApiKeyService.ProtectorPurpose).Protect(key),
                KeyHint = key[^4..],
                ValidatedAt = DateTimeOffset.UtcNow,
            });
            await ctx.SaveChangesAsync(Ct);
        }
        return id;
    }

    /// <summary>A tree with only its seed.</summary>
    public async Task<(Tree Tree, Node Seed)> TreeAsync(Guid user, int breadth = 2, int depth = 2, GenerationMode mode = GenerationMode.Full, ModelFamily model = ModelFamily.Sonnet)
    {
        var now = DateTimeOffset.UtcNow;
        var tree = new Tree
        {
            Id = Guid.NewGuid(), UserId = user, Title = "Fixture tree", Breadth = breadth, Depth = depth,
            TimeMode = TimeMode.Fixed, TimeStep = 10, MinJump = 1, MaxJump = 2, Tone = 30,
            GenerationMode = mode, Model = model, CreatedAt = now, UpdatedAt = now,
        };
        var seed = new Node
        {
            Id = Guid.NewGuid(), TreeId = tree.Id, Title = "Fixture tree", Summary = "A synthetic seed event.",
            Origin = NodeOrigin.Custom, Status = NodeStatus.Ready, CreatedAt = now,
        };
        await using var ctx = NewContext();
        ctx.Trees.Add(tree);
        ctx.Nodes.Add(seed);
        await ctx.SaveChangesAsync(Ct);
        await AddCountAsync(ctx, user, 1);
        return (tree, seed);
    }

    public async Task<Node> NodeAsync(Tree tree, Node parent, NodeOrigin origin = NodeOrigin.Generated, NodeStatus status = NodeStatus.Ready, string? title = null, int sortOrder = 0)
    {
        var node = new Node
        {
            Id = Guid.NewGuid(), TreeId = tree.Id, ParentId = parent.Id, Title = title ?? $"Node {Guid.NewGuid():N}",
            Summary = "A summary.", Divergence = "A divergence.", Origin = origin, Status = status,
            SortOrder = sortOrder, CreatedAt = DateTimeOffset.UtcNow,
        };
        await using var ctx = NewContext();
        ctx.Nodes.Add(node);
        await ctx.SaveChangesAsync(Ct);
        await AddCountAsync(ctx, tree.UserId, 1);
        return node;
    }

    /// <summary>Queues a job for <paramref name="parent"/>'s children (status Pending on the parent), created at <paramref name="createdAt"/>.</summary>
    public async Task<GenerationJob> JobAsync(Tree tree, Node parent, int levels = 1, JobStatus status = JobStatus.Queued, DateTimeOffset? createdAt = null, int attempts = 0)
    {
        var job = new GenerationJob
        {
            Id = Guid.NewGuid(), TreeId = tree.Id, ParentNodeId = parent.Id, ParentVersion = parent.Version,
            Status = status, Attempts = attempts, Levels = levels, CreatedAt = createdAt ?? DateTimeOffset.UtcNow,
        };
        await using var ctx = NewContext();
        ctx.GenerationJobs.Add(job);
        await ctx.SaveChangesAsync(Ct);
        await ctx.Nodes.Where(n => n.Id == parent.Id).ExecuteUpdateAsync(s => s.SetProperty(n => n.Status, NodeStatus.Pending), Ct);
        return job;
    }

    /// <summary>Brings the user to <paramref name="total"/> nodes with a filler tree.</summary>
    public async Task FillToAsync(Guid user, int total)
    {
        var (tree, seed) = await TreeAsync(user, breadth: 1, depth: 1);
        await using var ctx = NewContext();
        var current = await ctx.Users.Where(u => u.Id == user).Select(u => u.NodeCount).SingleAsync(Ct);
        var n = total - current;
        // One statement: thousands of rows through EF would take seconds.
        await ctx.Database.ExecuteSqlInterpolatedAsync($"""
            INSERT INTO nodes ("Id", "TreeId", "ParentId", "Title", "Summary", "TimeLabel", "TimeOffset", "Divergence",
                               "Origin", "Status", "Pinned", "Version", "SortOrder", "CreatedAt")
            SELECT gen_random_uuid(), {tree.Id}, {seed.Id}, 'Filler ' || i, '', '', 0, '', 'Custom', 'Ready', false, 1, i, now()
            FROM generate_series(1, {n}) AS i
            """, Ct);
        await AddCountAsync(ctx, user, n);
    }

    public async Task<int> NodeCountAsync(Guid user)
    {
        await using var ctx = NewContext();
        return await ctx.Users.Where(u => u.Id == user).Select(u => u.NodeCount).SingleAsync(Ct);
    }

    public async Task<int> RowsAsync(Guid user)
    {
        await using var ctx = NewContext();
        return await ctx.Nodes.CountAsync(n => ctx.Trees.Any(t => t.Id == n.TreeId && t.UserId == user), Ct);
    }

    public async Task<GenerationJob> JobOfAsync(Guid id)
    {
        await using var ctx = NewContext();
        return await ctx.GenerationJobs.AsNoTracking().SingleAsync(j => j.Id == id, Ct);
    }

    public async Task<List<GenerationJob>> JobsAsync(Guid treeId)
    {
        await using var ctx = NewContext();
        return await ctx.GenerationJobs.AsNoTracking().Where(j => j.TreeId == treeId).OrderBy(j => j.CreatedAt).ToListAsync(Ct);
    }

    public async Task<Node> NodeOfAsync(Guid id)
    {
        await using var ctx = NewContext();
        return await ctx.Nodes.AsNoTracking().SingleAsync(n => n.Id == id, Ct);
    }

    public async Task<List<Node>> ChildrenAsync(Guid parent)
    {
        await using var ctx = NewContext();
        return await ctx.Nodes.AsNoTracking().Where(n => n.ParentId == parent).OrderBy(n => n.SortOrder).ToListAsync(Ct);
    }

    /// <summary>Everything about the user that a refused request must leave alone.</summary>
    public async Task<string> SnapshotAsync(Guid user)
    {
        await using var ctx = NewContext();
        var u = await ctx.Users.AsNoTracking().SingleAsync(x => x.Id == user, Ct);
        var trees = await ctx.Trees.AsNoTracking().Where(t => t.UserId == user).OrderBy(t => t.Id).ToListAsync(Ct);
        var ids = trees.Select(t => t.Id).ToList();
        var nodes = await ctx.Nodes.AsNoTracking().Where(n => ids.Contains(n.TreeId)).OrderBy(n => n.Id).ToListAsync(Ct);
        var jobs = await ctx.GenerationJobs.AsNoTracking().Where(j => ids.Contains(j.TreeId)).OrderBy(j => j.Id).ToListAsync(Ct);
        return System.Text.Json.JsonSerializer.Serialize(new
        {
            u.NodeCount,
            Trees = trees.Select(t => new { t.Id, t.GenerationKey, t.UpdatedAt }),
            Nodes = nodes.Select(n => new { n.Id, n.Status, n.Error }),
            Jobs = jobs.Select(j => new { j.Id, j.Status, j.Attempts, j.Levels }),
        });
    }

    private static Task<int> AddCountAsync(AppDbContext ctx, Guid user, int n) =>
        ctx.Users.Where(u => u.Id == user).ExecuteUpdateAsync(s => s.SetProperty(u => u.NodeCount, u => u.NodeCount + n), Ct);

    public async ValueTask DisposeAsync()
    {
        await _services.DisposeAsync();
        Signal.Dispose();
        if (_ownsDb)
        {
            await Db.DisposeAsync();
        }
    }
}
