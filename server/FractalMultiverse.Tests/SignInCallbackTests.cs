using System.Net;
using System.Text;
using Microsoft.AspNetCore.Authentication.OAuth;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Npgsql;

namespace FractalMultiverse.Tests;

/// <summary>
/// A sign-in callback works only in the browser that started that sign-in (tests/acceptance/README.md).
/// The provider is replaced by a recording handler, so the test can tell whether the app tried to
/// redeem the code.
/// </summary>
public class SignInCallbackTests
{
    private sealed class FakeGoogle : HttpMessageHandler
    {
        public int Calls;

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Interlocked.Increment(ref Calls);
            var json = request.RequestUri!.AbsolutePath.EndsWith("/token", StringComparison.Ordinal)
                ? """{"access_token":"fixture-access-token","token_type":"Bearer","expires_in":3599}"""
                : """{"sub":"1000","email":"callback@example.test","email_verified":true}""";
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(json, Encoding.UTF8, "application/json") });
        }
    }

    private static string? Header(HttpResponseMessage res, string name) =>
        res.Headers.TryGetValues(name, out var values) ? string.Join("; ", values) : null;

    private static List<string> SetCookies(HttpResponseMessage res) =>
        res.Headers.TryGetValues("Set-Cookie", out var values) ? [.. values] : [];

    [Fact]
    public async Task ACallbackOpenedInAnotherBrowserSignsNoOneInAndRedeemsNoCodeWhileTheStartingBrowserStillCan()
    {
        var ct = TestContext.Current.CancellationToken;
        await using var db = await TestDatabase.CreateAsync();
        var keyPath = Directory.CreateTempSubdirectory("fm-test-keys-");
        var google = new FakeGoogle();
        try
        {
            await using var factory = new WebApplicationFactory<Program>().WithWebHostBuilder(host =>
            {
                host.UseEnvironment("Testing");
                host.UseSetting("ConnectionStrings:Default", db.ConnectionString);
                host.UseSetting("Database:EnsureCreated", "true");
                host.UseSetting("DataProtection:KeyPath", keyPath.FullName);
                host.UseSetting("ApiKeys:HmacSecret", "unit-test-secret-0123456789abcdef0123456789");
                host.UseSetting("Auth:Google:ClientId", "fixture-google-client-id");
                host.UseSetting("Auth:Google:ClientSecret", "fixture-google-client-secret");
                host.UseSetting("Auth:TestProvider:PublicUrl", "http://provider.invalid");
                host.UseSetting("Auth:TestProvider:InternalUrl", "http://provider.invalid");
                host.ConfigureTestServices(services =>
                    services.Configure<OAuthOptions>("Google", o => o.BackchannelHttpHandler = google));
            });
            var options = new WebApplicationFactoryClientOptions
            {
                BaseAddress = new Uri("https://localhost"),
                AllowAutoRedirect = false,
                HandleCookies = false,
            };
            using var browserA = factory.CreateClient(options);
            using var browserB = factory.CreateClient(options);

            // A starts signing in: the app sets a correlation cookie and sends A to the provider.
            using var start = await browserA.GetAsync(new Uri("/api/auth/signin/google", UriKind.Relative), ct);
            Assert.Equal(HttpStatusCode.Redirect, start.StatusCode);
            var authorize = new Uri(Header(start, "Location")!);
            var state = System.Web.HttpUtility.ParseQueryString(authorize.Query)["state"];
            Assert.False(string.IsNullOrEmpty(state));
            var correlation = SetCookies(start).Select(c => c.Split(';')[0]).Single(c => c.StartsWith(".AspNetCore.Correlation.", StringComparison.Ordinal));
            var callback = new Uri($"/signin-google?code=fixture-code&state={Uri.EscapeDataString(state)}", UriKind.Relative);

            // B opens A's callback, without A's correlation cookie.
            using var replayed = await browserB.GetAsync(callback, ct);
            Assert.Equal(HttpStatusCode.Redirect, replayed.StatusCode);
            Assert.Equal("/?signin=failed", Header(replayed, "Location"));
            Assert.DoesNotContain(SetCookies(replayed), c => c.StartsWith("__Host-fm_session=", StringComparison.Ordinal) && !c.Contains("expires=Thu, 01 Jan 1970", StringComparison.OrdinalIgnoreCase));
            Assert.Equal(0, google.Calls);
            Assert.Equal(0L, await CountUsersAsync(db, ct));

            // Control: the same callback in A's browser redeems the code and signs A in.
            using var request = new HttpRequestMessage(HttpMethod.Get, callback);
            request.Headers.Add("Cookie", correlation);
            using var completed = await browserA.SendAsync(request, ct);
            Assert.Equal(HttpStatusCode.Redirect, completed.StatusCode);
            Assert.Equal("/", Header(completed, "Location"));
            var session = Assert.Single(SetCookies(completed), c => c.StartsWith("__Host-fm_session=", StringComparison.Ordinal));
            Assert.Contains("secure", session, StringComparison.OrdinalIgnoreCase);
            Assert.Contains("httponly", session, StringComparison.OrdinalIgnoreCase);
            Assert.Contains("samesite=lax", session, StringComparison.OrdinalIgnoreCase);
            Assert.Equal(2, google.Calls);
            Assert.Equal(1L, await CountUsersAsync(db, ct));
        }
        finally
        {
            keyPath.Delete(recursive: true);
        }
    }

    private static async Task<long> CountUsersAsync(TestDatabase db, CancellationToken ct)
    {
        await using var conn = new NpgsqlConnection(db.ConnectionString);
        await conn.OpenAsync(ct);
        await using var cmd = new NpgsqlCommand("SELECT count(*) FROM users", conn);
        return (long)(await cmd.ExecuteScalarAsync(ct))!;
    }
}
