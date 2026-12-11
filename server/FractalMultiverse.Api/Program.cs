using System.Threading.RateLimiting;
using FractalMultiverse.Api.ApiKeys;
using FractalMultiverse.Api.Auth;
using FractalMultiverse.Api.Configuration;
using FractalMultiverse.Api.Data;
using FractalMultiverse.Api.Endpoints;
using FractalMultiverse.Api.Generation;
using FractalMultiverse.Api.Logging;
using FractalMultiverse.Api.Trees;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Console;

var builder = WebApplication.CreateBuilder(args);

// Settings that must never reach a real deployment stop the app before it starts.
var startupErrors = StartupChecks.Validate(builder.Configuration, builder.Environment);
if (startupErrors.Count > 0)
{
    foreach (var error in startupErrors)
    {
        await Console.Error.WriteLineAsync($"Refusing to start: {error}");
    }
    return 1;
}

// One log output, and every line of it passes the sk-ant- filter (SPEC.md, "Handling rules").
builder.Logging.ClearProviders();
builder.Logging.AddConsole(options => options.FormatterName = RedactingConsoleFormatter.FormatterName)
    .AddConsoleFormatter<RedactingConsoleFormatter, ConsoleFormatterOptions>();

builder.Services.AddProblemDetails();
builder.Services.AddSingleton(TimeProvider.System);
builder.Services.AddDbContext<AppDbContext>(options =>
    options.UseNpgsql(builder.Configuration.GetConnectionString("Default")));

// The key ring lives outside the database, so a database dump alone can't decrypt API keys.
var keyPath = builder.Configuration["DataProtection:KeyPath"]
    ?? Path.Combine(builder.Environment.ContentRootPath, ".keys");
builder.Services.AddDataProtection()
    .SetApplicationName("FractalMultiverse")
    .PersistKeysToFileSystem(new DirectoryInfo(keyPath));

// The app is only reachable through Caddy, which sets X-Forwarded-For to the client's address.
// No other client-IP header is read.
builder.Services.Configure<ForwardedHeadersOptions>(options =>
{
    options.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto;
    options.KnownProxies.Clear();
    options.KnownIPNetworks.Clear();
});

// Without ApiKeys:HmacSecret the app still starts, but sign-in and key registration answer 503.
builder.Services.AddSingleton(new KeyedHasher(builder.Configuration["ApiKeys:HmacSecret"]));
var anthropicBaseUrl = builder.Configuration["Anthropic:BaseUrl"] is { Length: > 0 } configuredUrl
    ? configuredUrl
    : StartupChecks.AnthropicProductionUrl;
builder.Services.AddHttpClient<IAnthropicKeyValidator, AnthropicKeyValidator>(http =>
{
    http.BaseAddress = new Uri(anthropicBaseUrl.TrimEnd('/') + "/");
    http.Timeout = TimeSpan.FromSeconds(15);
});
// Calls to Claude carry the user's key, anthropic-version and content headers, and nothing else:
// no trace context (traceparent), which would tie a call to this app's requests.
static SocketsHttpHandler AnthropicHandler() => new()
{
    ActivityHeadersPropagator = null,
    PooledConnectionLifetime = TimeSpan.FromMinutes(5),
};
builder.Services.AddHttpClient(ClaudeClient.HttpClientName, http =>
{
    http.BaseAddress = new Uri(anthropicBaseUrl.TrimEnd('/') + "/");
    // ClaudeClient applies Anthropic:TimeoutSeconds to each call itself.
    http.Timeout = Timeout.InfiniteTimeSpan;
}).ConfigurePrimaryHttpMessageHandler(AnthropicHandler);
builder.Services.AddHttpClient(nameof(ModelCatalog), http =>
{
    http.BaseAddress = new Uri(anthropicBaseUrl.TrimEnd('/') + "/");
    http.Timeout = TimeSpan.FromSeconds(15);
}).ConfigurePrimaryHttpMessageHandler(AnthropicHandler);
builder.Services.AddSingleton(ClaudeClientOptions.From(builder.Configuration));
builder.Services.AddSingleton<IClaudeClient>(sp => new ClaudeClient(
    sp.GetRequiredService<IHttpClientFactory>().CreateClient(ClaudeClient.HttpClientName),
    sp.GetRequiredService<ClaudeClientOptions>()));
// One models list per app, read at most once a day.
builder.Services.AddSingleton<IModelCatalog>(sp => new ModelCatalog(
    sp.GetRequiredService<IHttpClientFactory>().CreateClient(nameof(ModelCatalog)),
    sp.GetRequiredService<TimeProvider>()));
builder.Services.AddSingleton<GenerationSignal>();
builder.Services.AddSingleton<JobStore>();
builder.Services.AddSingleton<IRetryDelay, RetryDelay>();
builder.Services.AddSingleton<TreeEventHub>();
builder.Services.AddScoped<GenerationService>();
builder.Services.AddHostedService<TreeEventListener>();
if (builder.Configuration.GetValue("Generation:RunWorker", true))
{
    builder.Services.AddHostedService<GenerationWorker>();
}
builder.Services.AddScoped<ApiKeyService>();
builder.Services.AddScoped<AccountService>();
builder.Services.AddScoped<TreeService>();
builder.Services.AddScoped<EditingService>();
builder.Services.AddAppAuthentication(builder.Configuration, builder.Environment);
builder.Services.AddAuthorization();

// 60 API requests per minute, per signed-in user or, for anonymous calls, per client IP.
builder.Services.AddRateLimiter(options =>
{
    options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
    options.OnRejected = async (context, ct) =>
    {
        // Tell the client when to try again, in whole seconds (at least 1).
        if (context.Lease.TryGetMetadata(MetadataName.RetryAfter, out var retryAfter))
        {
            context.HttpContext.Response.Headers.RetryAfter =
                Math.Max(1, (int)Math.Ceiling(retryAfter.TotalSeconds)).ToString(System.Globalization.CultureInfo.InvariantCulture);
        }
        context.HttpContext.Response.ContentType = "application/problem+json";
        await context.HttpContext.Response.WriteAsJsonAsync(
            new { title = "Too many requests. Wait a minute and try again.", status = StatusCodes.Status429TooManyRequests },
            ct);
    };
    options.AddPolicy("api", context => RateLimitPartition.GetFixedWindowLimiter(
        AppClaims.UserIdOf(context.User) is { } userId
            ? $"user:{userId}"
            : $"ip:{context.Connection.RemoteIpAddress?.ToString() ?? "unknown"}",
        _ => new FixedWindowRateLimiterOptions { PermitLimit = 60, Window = TimeSpan.FromMinutes(1) }));
});

var app = builder.Build();

if (app.Configuration.GetValue<bool>("Database:EnsureCreated"))
{
    using var scope = app.Services.CreateScope();
    var database = scope.ServiceProvider.GetRequiredService<AppDbContext>().Database;
    await database.EnsureCreatedAsync();
    await database.ExecuteSqlRawAsync(AppDbContext.AddedColumnsSql);
}

app.UseForwardedHeaders();
// Unexpected errors get a generic problem response: no stack trace, query or key.
app.UseExceptionHandler();
app.UseDefaultFiles();
app.UseStaticFiles();
app.UseRouting();
app.UseAuthentication();
app.UseAuthorization();
app.UseRateLimiter();

var api = app.MapGroup("/api").RequireRateLimiting("api");

api.MapGet("/health", async (AppDbContext db, CancellationToken ct) =>
    await db.Database.CanConnectAsync(ct)
        ? Results.Ok(new { status = "ok" })
        : Results.Problem("Database unavailable", statusCode: StatusCodes.Status503ServiceUnavailable));

api.MapAccountEndpoints();
api.MapTreeEndpoints();
api.MapGenerationEndpoints();
api.MapEditingEndpoints();

if (app.Environment.IsEnvironment("Testing"))
{
    api.MapTestEndpoints();
}

// The Vue app handles every other route. Routed for any method, as the authorization matrix
// documents it; only GET and HEAD get the page.
app.MapFallback((HttpContext http, IWebHostEnvironment env) =>
{
    if (!HttpMethods.IsGet(http.Request.Method) && !HttpMethods.IsHead(http.Request.Method))
    {
        http.Response.Headers.Allow = "GET, HEAD";
        return Results.StatusCode(StatusCodes.Status405MethodNotAllowed);
    }
    var page = env.WebRootFileProvider.GetFileInfo("index.html");
    return page.Exists
        ? Results.Stream(page.CreateReadStream(), "text/html; charset=utf-8")
        : Results.NotFound();
});

await app.RunAsync();
return 0;
