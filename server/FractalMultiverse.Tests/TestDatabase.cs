using Npgsql;

namespace FractalMultiverse.Tests;

/// <summary>
/// A new, empty Postgres database for one test, dropped afterwards.
/// The server comes from FM_TEST_POSTGRES (a connection string without a database);
/// locally it defaults to the Postgres in compose.dev.yml. Tests never use an in-memory substitute.
/// </summary>
public sealed class TestDatabase : IAsyncDisposable
{
    private const string LocalDevServer = "Host=localhost;Port=5432;Username=fractal;Password=fractal-dev;Database=postgres";

    private readonly string _serverConnectionString;

    public string Name { get; }
    public string ConnectionString { get; }

    private TestDatabase(string serverConnectionString, string name)
    {
        _serverConnectionString = serverConnectionString;
        Name = name;
        ConnectionString = new NpgsqlConnectionStringBuilder(serverConnectionString) { Database = name }.ConnectionString;
    }

    public static async Task<TestDatabase> CreateAsync()
    {
        var server = Environment.GetEnvironmentVariable("FM_TEST_POSTGRES") is { Length: > 0 } fromEnv
            ? fromEnv
            : LocalDevServer;
        // The name is generated here, never from input, so it is safe to put in DDL.
        var db = new TestDatabase(server, $"fm_test_{Guid.NewGuid():N}");
        await db.ExecuteOnServerAsync($"CREATE DATABASE \"{db.Name}\"");
        return db;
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

    private async Task ExecuteOnServerAsync(string sql)
    {
        await using var conn = new NpgsqlConnection(_serverConnectionString);
        await conn.OpenAsync();
        await using var cmd = new NpgsqlCommand(sql, conn);
        await cmd.ExecuteNonQueryAsync();
    }
}
