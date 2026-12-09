using System.Net;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;

namespace FractalMultiverse.Tests;

public class HealthEndpointTests
{
    [Fact]
    public async Task HealthReturns200AfterSchemaIsCreatedOnAnEmptyDatabase()
    {
        var ct = TestContext.Current.CancellationToken;
        await using var db = await TestDatabase.CreateAsync();
        Assert.Empty(await db.ListTablesAsync());

        var keyPath = Directory.CreateTempSubdirectory("fm-test-keys-");
        try
        {
            await using var factory = new WebApplicationFactory<Program>().WithWebHostBuilder(host =>
            {
                host.UseEnvironment("Testing");
                host.UseSetting("ConnectionStrings:Default", db.ConnectionString);
                // The same startup path docker-compose.yml uses (no migrations exist yet).
                host.UseSetting("Database:EnsureCreated", "true");
                host.UseSetting("DataProtection:KeyPath", keyPath.FullName);
            });
            using var client = factory.CreateClient();

            using var response = await client.GetAsync(new Uri("/api/health", UriKind.Relative), ct);

            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.Equal("""{"status":"ok"}""", await response.Content.ReadAsStringAsync(ct));
            Assert.Equal(
                ["api_keys", "generation_jobs", "nodes", "sessions", "signups", "trees", "users"],
                await db.ListTablesAsync());
        }
        finally
        {
            keyPath.Delete(recursive: true);
        }
    }
}
