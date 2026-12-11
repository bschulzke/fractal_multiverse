using System.Collections.Concurrent;
using System.Net;
using System.Text;
using System.Text.Json;
using FractalMultiverse.Api.ApiKeys;
using FractalMultiverse.Api.Data;
using Microsoft.AspNetCore.Authentication.OAuth;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace FractalMultiverse.Tests;

/// <summary>A signed-in browser: its account, and a client that sends its session cookie.</summary>
public sealed record SignedInUser(Guid Id, string Email, string Cookie, HttpClient Client);

/// <summary>
/// The whole app in the Testing environment, on its own Postgres database, signing in through a fake
/// Google and GitHub (<see cref="FakeProviders"/>) and checking keys with <see cref="ScriptedValidator"/>.
/// Requests go through the real pipeline: routing, cookies, authorization, rate limiting, forwarded headers.
/// One host serves every test in a class; each test signs in its own users.
/// </summary>
public sealed class AppHost : IAsyncLifetime
{
    public const string HmacSecret = "unit-test-secret-0123456789abcdef0123456789";
    public static readonly Uri BaseAddress = new("https://localhost");
    private static int _nextAddress;

    private DirectoryInfo? _keyDir;

    public TestDatabase Db { get; private set; } = null!;
    public WebApplicationFactory<Program> Factory { get; private set; } = null!;
    public FakeProviders Providers { get; } = new();
    public ScriptedValidator Validator { get; } = new();
    public CapturedLogs Logs { get; } = new();
    public string KeyPath => _keyDir!.FullName;

    public async ValueTask InitializeAsync()
    {
        // The app's own startup runs EnsureCreated too; on this database it finds the schema in place.
        // HealthEndpointTests covers building the schema on an empty database.
        Db = await TestDatabase.CreateWithSchemaAsync();
        _keyDir = Directory.CreateTempSubdirectory("fm-test-keys-");
        Factory = Create(new Dictionary<string, string?>());
        _ = Factory.Server; // start now, so the schema exists before any test reads it
    }

    /// <summary>
    /// Another instance of the app on the same database and key ring (so sessions carry over), with
    /// <paramref name="settings"/> added or overriding the defaults (a null value leaves a default out).
    /// </summary>
    public WebApplicationFactory<Program> Create(IReadOnlyDictionary<string, string?> settings, Action<IServiceCollection>? services = null)
    {
        var all = new Dictionary<string, string?>
        {
            ["ConnectionStrings:Default"] = Db.ConnectionString,
            ["Database:EnsureCreated"] = "true",
            ["DataProtection:KeyPath"] = _keyDir!.FullName,
            ["ApiKeys:HmacSecret"] = HmacSecret,
            ["Auth:Google:ClientId"] = "fixture-google-client-id",
            ["Auth:Google:ClientSecret"] = "fixture-google-client-secret",
            ["Auth:GitHub:ClientId"] = "fixture-github-client-id",
            ["Auth:GitHub:ClientSecret"] = "fixture-github-client-secret",
            ["Auth:TestProvider:PublicUrl"] = "http://provider.invalid",
            ["Auth:TestProvider:InternalUrl"] = "http://provider-internal.invalid",
            ["Anthropic:BaseUrl"] = "http://anthropic.invalid",
            // Generation tests run the worker themselves, with a scripted Claude.
            ["Generation:RunWorker"] = "false",
            // Keep test output readable: no SQL or lifetime lines.
            ["Logging:LogLevel:Microsoft.EntityFrameworkCore"] = "Warning",
            ["Logging:LogLevel:Microsoft.Hosting.Lifetime"] = "Warning",
        };
        foreach (var (name, value) in settings)
        {
            all[name] = value;
        }
        return new WebApplicationFactory<Program>().WithWebHostBuilder(host =>
        {
            host.UseEnvironment("Testing");
            foreach (var (name, value) in all)
            {
                if (value is not null)
                {
                    host.UseSetting(name, value);
                }
            }
            host.ConfigureTestServices(s =>
            {
                s.Configure<OAuthOptions>("Google", o => o.BackchannelHttpHandler = Providers);
                s.Configure<OAuthOptions>("GitHub", o => o.BackchannelHttpHandler = Providers);
                s.AddSingleton<IAnthropicKeyValidator>(Validator);
                s.AddSingleton<ILoggerProvider>(Logs);
                services?.Invoke(s);
            });
        });
    }

    public async ValueTask DisposeAsync()
    {
        await Factory.DisposeAsync();
        await Db.DisposeAsync();
        _keyDir?.Delete(recursive: true);
    }

    public AppDbContext NewContext() =>
        new(new DbContextOptionsBuilder<AppDbContext>().UseNpgsql(Db.ConnectionString).Options);

    /// <summary>A client address no other client of this test run uses, so per-IP limits never collide.</summary>
    public static string NewAddress()
    {
        var n = Interlocked.Increment(ref _nextAddress);
        return $"10.{(n >> 16) & 255}.{(n >> 8) & 255}.{n & 255}";
    }

    /// <summary>A browser with no session, from its own address. No redirects are followed and no cookies kept.</summary>
    public static HttpClient Browser(WebApplicationFactory<Program> factory, string? cookie = null, string? address = null) =>
        factory.CreateDefaultClient(BaseAddress, new BrowserHeaders(address ?? NewAddress(), cookie));

    public HttpClient Anonymous() => Browser(Factory);

    /// <summary>
    /// Another instance of the app served by real Kestrel on a loopback port, and a browser for it.
    /// Only a real server enforces request size limits; the in-memory test server ignores them.
    /// </summary>
    public (WebApplicationFactory<Program> Factory, HttpClient Browser) Kestrel(string? cookie = null)
    {
        var factory = Create(new Dictionary<string, string?>());
        factory.UseKestrel(o => o.Listen(IPAddress.Loopback, 0));
        factory.StartServer();
        var address = factory.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
        var handler = new BrowserHeaders(NewAddress(), cookie) { InnerHandler = new SocketsHttpHandler { AllowAutoRedirect = false, UseCookies = false } };
        return (factory, new HttpClient(handler) { BaseAddress = new Uri(address) });
    }

    /// <summary>
    /// Runs the whole sign-in: starts it, then brings <paramref name="code"/> back to the callback in
    /// the same browser. Returns the callback's response.
    /// </summary>
    public static async Task<HttpResponseMessage> CompleteSignInAsync(WebApplicationFactory<Program> factory, string provider, string code, string? address = null, string? query = null)
    {
        var ct = TestContext.Current.CancellationToken;
        address ??= NewAddress();
        using var browser = Browser(factory, address: address);
        using var start = await browser.GetAsync(new Uri($"/api/auth/signin/{provider}", UriKind.Relative), ct);
        Assert.Equal(HttpStatusCode.Redirect, start.StatusCode);
        var state = System.Web.HttpUtility.ParseQueryString(start.Headers.Location!.Query)["state"]!;
        var correlation = Http.SetCookies(start).Select(c => c.Split(';')[0]).Single(c => c.StartsWith(".AspNetCore.Correlation.", StringComparison.Ordinal));

        using var callback = Browser(factory, correlation, address);
        var parameters = query ?? $"code={Uri.EscapeDataString(code)}";
        return await callback.GetAsync(new Uri($"/signin-{provider}?{parameters}&state={Uri.EscapeDataString(state)}", UriKind.Relative), ct);
    }

    /// <summary>Signs in a new Google user (or the identity given), and returns its browser.</summary>
    public Task<SignedInUser> SignInAsync(string? providerUserId = null) => SignInAsync(Factory, providerUserId);

    public async Task<SignedInUser> SignInAsync(WebApplicationFactory<Program> factory, string? providerUserId = null)
    {
        var sub = providerUserId ?? Guid.NewGuid().ToString("N");
        var email = $"{sub}@example.test";
        var code = Providers.Google(sub, email);
        using var response = await CompleteSignInAsync(factory, "google", code);
        Assert.Equal("/", response.Headers.Location?.OriginalString);
        var cookie = Http.SessionCookie(response) ?? throw new InvalidOperationException("Signing in set no session cookie.");
        await using var ctx = NewContext();
        var id = await ctx.Users.Where(u => u.ProviderUserId == sub).Select(u => u.Id).SingleAsync(TestContext.Current.CancellationToken);
        return new SignedInUser(id, email, cookie, Browser(factory, cookie));
    }

    private sealed class BrowserHeaders(string address, string? cookie) : DelegatingHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            request.Headers.TryAddWithoutValidation("X-Forwarded-For", address);
            if (cookie is not null && !request.Headers.Contains("Cookie"))
            {
                request.Headers.Add("Cookie", cookie);
            }
            return base.SendAsync(request, ct);
        }
    }
}

/// <summary>Reading responses the way a browser or API client would.</summary>
public static class Http
{
    public static List<string> SetCookies(HttpResponseMessage res) =>
        res.Headers.TryGetValues("Set-Cookie", out var values) ? [.. values] : [];

    /// <summary>The "__Host-fm_session=…" pair the response sets, if it sets a live one.</summary>
    public static string? SessionCookie(HttpResponseMessage res) =>
        SetCookies(res)
            .Where(c => c.StartsWith("__Host-fm_session=", StringComparison.Ordinal) && !ClearsCookie(c))
            .Select(c => c.Split(';')[0])
            .SingleOrDefault();

    public static bool ClearsCookie(string setCookie) =>
        setCookie.Contains("expires=Thu, 01 Jan 1970", StringComparison.OrdinalIgnoreCase);

    public static StringContent Json(string json) => new(json, Encoding.UTF8, "application/json");

    public static async Task<JsonElement> BodyAsync(HttpResponseMessage res)
    {
        var text = await res.Content.ReadAsStringAsync(TestContext.Current.CancellationToken);
        using var doc = JsonDocument.Parse(text);
        return doc.RootElement.Clone();
    }

    /// <summary>A problem response's status and title.</summary>
    public static async Task<(HttpStatusCode Status, string? Title)> ProblemAsync(HttpResponseMessage res)
    {
        var body = await BodyAsync(res);
        Assert.Equal((int)res.StatusCode, body.GetProperty("status").GetInt32());
        return (res.StatusCode, body.GetProperty("title").GetString());
    }
}

/// <summary>
/// Stands in for Google's and GitHub's token and user APIs, whichever host they're called on. Each
/// sign-in brings its own code; the code decides what the token and user endpoints answer. Like the
/// real APIs, the user endpoints answer 401 without the access token issued for that code, GitHub's
/// answer 403 without a User-Agent, and both answer 406 unless JSON is accepted.
/// </summary>
public sealed class FakeProviders : HttpMessageHandler
{
    public sealed record Reply(HttpStatusCode Status, string Json);

    private readonly ConcurrentDictionary<(string Code, string Endpoint), Reply> _replies = new();

    /// <summary>Every URL the app called, in order.</summary>
    public ConcurrentQueue<Uri> Requests { get; } = new();

    public static Reply Ok(string json) => new(HttpStatusCode.OK, json);

    /// <summary>A Google identity; returns the code that signs it in.</summary>
    public string Google(string sub, string? email, bool verified = true) =>
        Script(user: Ok(JsonSerializer.Serialize(new Dictionary<string, object?> { ["sub"] = sub, ["email"] = email, ["email_verified"] = verified })));

    /// <summary>Sets what each endpoint answers for a new code; returns the code.</summary>
    public string Script(Reply? user = null, Reply? emails = null, Reply? token = null)
    {
        var code = "code-" + Guid.NewGuid().ToString("N");
        if (user is not null)
        {
            _replies[(code, "user")] = user;
        }
        if (emails is not null)
        {
            _replies[(code, "emails")] = emails;
        }
        if (token is not null)
        {
            _replies[(code, "token")] = token;
        }
        return code;
    }

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        var ct = cancellationToken;
        var uri = request.RequestUri!;
        Requests.Enqueue(uri);
        var path = uri.AbsolutePath;
        if (path.EndsWith("/token", StringComparison.Ordinal) || path.EndsWith("/access_token", StringComparison.Ordinal))
        {
            var form = System.Web.HttpUtility.ParseQueryString(await request.Content!.ReadAsStringAsync(ct));
            var code = form["code"] ?? "";
            return Respond(_replies.TryGetValue((code, "token"), out var scripted)
                ? scripted
                : Ok($$"""{"access_token":"at-{{code}}","token_type":"Bearer","expires_in":3599}"""));
        }

        var auth = request.Headers.Authorization;
        if (auth is not { Scheme: "Bearer", Parameter: { } token } || !token.StartsWith("at-", StringComparison.Ordinal))
        {
            return Respond(new Reply(HttpStatusCode.Unauthorized, """{"message":"Bad credentials"}"""));
        }
        var isGitHub = uri.Host == "api.github.com" || path.StartsWith("/github/", StringComparison.Ordinal);
        if (isGitHub && request.Headers.UserAgent.Count == 0)
        {
            return Respond(new Reply(HttpStatusCode.Forbidden, """{"message":"Request forbidden by administrative rules."}"""));
        }
        if (!request.Headers.Accept.Any(a => a.MediaType == "application/json"))
        {
            return Respond(new Reply(HttpStatusCode.NotAcceptable, "{}"));
        }
        var endpoint = path.EndsWith("/emails", StringComparison.Ordinal) ? "emails" : "user";
        return Respond(_replies.TryGetValue((token[3..], endpoint), out var reply)
            ? reply
            : new Reply(HttpStatusCode.NotFound, """{"message":"Not Found"}"""));
    }

    private static HttpResponseMessage Respond(Reply reply) =>
        new(reply.Status) { Content = new StringContent(reply.Json, Encoding.UTF8, "application/json") };
}

/// <summary>
/// The Anthropic API stand-in for HTTP tests. A key containing "rejected" is refused, one containing
/// "unavailable" can't be checked, and any other is accepted. Records every key it was asked about.
/// </summary>
public sealed class ScriptedValidator : IAnthropicKeyValidator
{
    public ConcurrentQueue<string> Checked { get; } = new();

    public Task<KeyCheck> CheckAsync(string key, CancellationToken ct)
    {
        Checked.Enqueue(key);
        return Task.FromResult(
            key.Contains("rejected", StringComparison.Ordinal) ? KeyCheck.Rejected
            : key.Contains("unavailable", StringComparison.Ordinal) ? KeyCheck.Unavailable
            : KeyCheck.Valid);
    }
}

/// <summary>Every log entry the app writes, formatted, with its exception.</summary>
public sealed class CapturedLogs : ILoggerProvider
{
    public sealed record Entry(string Category, LogLevel Level, string Message, Exception? Exception);

    public ConcurrentQueue<Entry> Entries { get; } = new();

    public ILogger CreateLogger(string categoryName) => new Logger(this, categoryName);

    public void Dispose()
    {
    }

    private sealed class Logger(CapturedLogs logs, string category) : ILogger
    {
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter) =>
            logs.Entries.Enqueue(new Entry(category, logLevel, formatter(state, exception), exception));
    }
}
