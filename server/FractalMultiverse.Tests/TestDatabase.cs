using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using FractalMultiverse.Api.Data;
using Microsoft.EntityFrameworkCore;
using Npgsql;

namespace FractalMultiverse.Tests;

/// <summary>
/// A new Postgres database for one test, dropped afterwards: empty (<see cref="CreateAsync"/>) or with
/// the app's schema (<see cref="CreateWithSchemaAsync"/>).
/// The server comes from FM_TEST_POSTGRES (a connection string without a database);
/// locally it defaults to the Postgres in compose.dev.yml. Tests never use an in-memory substitute.
/// </summary>
public sealed class TestDatabase : IAsyncDisposable
{
    private const string LocalDevServer = "Host=localhost;Port=5432;Username=fractal;Password=fractal-dev;Database=postgres";
    private const string DuplicateDatabase = "42P04";

    // One schema template per server, built once per test process (see SchemaTemplateAsync).
    private static readonly ConcurrentDictionary<string, Lazy<Task<string>>> Templates = new();

    private readonly string _serverConnectionString;

    public string Name { get; }
    public string ConnectionString { get; }

    private TestDatabase(string serverConnectionString, string name)
    {
        _serverConnectionString = serverConnectionString;
        Name = name;
        ConnectionString = new NpgsqlConnectionStringBuilder(serverConnectionString) { Database = name }.ConnectionString;
    }

    private static string Server => Environment.GetEnvironmentVariable("FM_TEST_POSTGRES") is { Length: > 0 } fromEnv
        ? fromEnv
        : LocalDevServer;

    /// <summary>An empty database, with no tables.</summary>
    public static async Task<TestDatabase> CreateAsync()
    {
        // The name is generated here, never from input, so it is safe to put in DDL.
        var db = new TestDatabase(Server, $"fm_test_{Guid.NewGuid():N}");
        await db.ExecuteOnServerAsync($"CREATE DATABASE \"{db.Name}\"");
        return db;
    }

    /// <summary>
    /// A database with the app's schema, as EnsureCreated makes it, still fresh and empty of rows.
    /// It's copied from a template database instead of being built for every test, which is much faster.
    /// </summary>
    public static async Task<TestDatabase> CreateWithSchemaAsync()
    {
        var server = Server;
        var template = await Templates.GetOrAdd(server, s => new Lazy<Task<string>>(() => SchemaTemplateAsync(s))).Value;
        var db = new TestDatabase(server, $"fm_test_{Guid.NewGuid():N}");
        await db.ExecuteOnServerAsync($"CREATE DATABASE \"{db.Name}\" TEMPLATE \"{template}\"");
        return db;
    }

    /// <summary>
    /// The name of a database holding the app's schema and nothing else, creating it if needed. The name
    /// comes from a hash of the schema's DDL, so a changed schema gets a new template and test processes
    /// running side by side share one. It's built under a temporary name and renamed when complete, so
    /// nothing ever copies a half-built template.
    /// </summary>
    private static async Task<string> SchemaTemplateAsync(string server)
    {
        string script;
        await using (var ctx = new AppDbContext(new DbContextOptionsBuilder<AppDbContext>().UseNpgsql(server).Options))
        {
            script = ctx.Database.GenerateCreateScript();
        }
        var hash = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(script)))[..16];
        var name = $"fm_template_{hash}";

        await using (var conn = new NpgsqlConnection(server))
        {
            await conn.OpenAsync();
            await using var exists = new NpgsqlCommand("SELECT 1 FROM pg_database WHERE datname = @name", conn);
            exists.Parameters.AddWithValue("name", name);
            if (await exists.ExecuteScalarAsync() is not null)
            {
                return name;
            }
        }

        var building = $"fm_template_build_{Guid.NewGuid():N}";
        // No pooling, so no idle connection is left on it: a database can't be renamed or copied while
        // anyone is connected to it.
        var buildingConnection = new NpgsqlConnectionStringBuilder(server) { Database = building, Pooling = false }.ConnectionString;
        await ExecuteOnServerAsync(server, $"CREATE DATABASE \"{building}\"");
        try
        {
            await using (var ctx = new AppDbContext(new DbContextOptionsBuilder<AppDbContext>().UseNpgsql(buildingConnection).Options))
            {
                await ctx.Database.EnsureCreatedAsync();
            }
            await ExecuteOnServerAsync(server, $"ALTER DATABASE \"{building}\" RENAME TO \"{name}\"");
        }
        catch (PostgresException e) when (e.SqlState == DuplicateDatabase)
        {
            // Another test process finished the same template first. Use that one.
            await ExecuteOnServerAsync(server, $"DROP DATABASE IF EXISTS \"{building}\" WITH (FORCE)");
        }
        catch
        {
            await ExecuteOnServerAsync(server, $"DROP DATABASE IF EXISTS \"{building}\" WITH (FORCE)");
            throw;
        }
        return name;
    }

    public async Task<List<string>> ListTablesAsync()
    {
        await using var conn = new NpgsqlConnection(ConnectionString);
        await conn.OpenAsync();
        await using var cmd = new NpgsqlCommand(
            "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name", conn);
        await using var reader = await cmd.ExecuteReaderAsync();
        var tables = new List<string>();
        while (await reader.ReadAsync())
        {
            tables.Add(reader.GetString(0));
        }
        return tables;
    }

    public async ValueTask DisposeAsync()
    {
        NpgsqlConnection.ClearAllPools();
        await ExecuteOnServerAsync($"DROP DATABASE IF EXISTS \"{Name}\" WITH (FORCE)");
    }

    private Task ExecuteOnServerAsync(string sql) => ExecuteOnServerAsync(_serverConnectionString, sql);

    private static async Task ExecuteOnServerAsync(string server, string sql)
    {
        await using var conn = new NpgsqlConnection(server);
        await conn.OpenAsync();
        await using var cmd = new NpgsqlCommand(sql, conn);
        await cmd.ExecuteNonQueryAsync();
    }
}
