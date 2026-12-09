using System.Net.Http.Headers;
using System.Security.Claims;
using System.Text.Json;
using FractalMultiverse.Api.Configuration;
using FractalMultiverse.Api.Domain;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Authentication.OAuth;

namespace FractalMultiverse.Api.Auth;

/// <summary>Claims in the app's own session cookie.</summary>
public static class AppClaims
{
    public const string UserId = ClaimTypes.NameIdentifier;
    public const string SessionId = "fm:sid";

    public static Guid? UserIdOf(ClaimsPrincipal principal) =>
        Guid.TryParse(principal.FindFirstValue(UserId), out var id) ? id : null;

    public static Guid? SessionIdOf(ClaimsPrincipal principal) =>
        Guid.TryParse(principal.FindFirstValue(SessionId), out var id) ? id : null;
}

/// <summary>The sign-in providers that are configured, by their route name ("google", "github").</summary>
public sealed class SignInProviders(IReadOnlyDictionary<string, string> schemesByName)
{
    public string? SchemeFor(string name) =>
        schemesByName.TryGetValue(name.ToLowerInvariant(), out var scheme) ? scheme : null;
}

/// <summary>Where the browser lands after a sign-in that didn't sign anyone in.</summary>
public static class SignInErrors
{
    public const string Cancelled = "/?signin=cancelled";
    public const string Failed = "/?signin=failed";
    public const string Limit = "/?signin=limit";
}

public static partial class AuthSetup
{
    public const string GoogleScheme = "Google";
    public const string GitHubScheme = "GitHub";
    private const string ProviderUserIdClaim = "fm:provider-user-id";
    private const string EmailClaim = "fm:email";

    private sealed record ProviderEndpoints(string Authorize, string Token, string UserInfo, string? Emails = null);

    /// <summary>
    /// Cookie sessions backed by the sessions table, plus Google and GitHub sign-in for each provider
    /// whose client ID and secret are set. A provider without them is left out, and signing in with it gets 404.
    /// </summary>
    public static void AddAppAuthentication(this IServiceCollection services, IConfiguration config, IHostEnvironment env)
    {
        var auth = services
            .AddAuthentication(CookieAuthenticationDefaults.AuthenticationScheme)
            .AddCookie(options =>
            {
                // __Host-: only ever sent over HTTPS, to this host, for every path.
                options.Cookie.Name = "__Host-fm_session";
                options.Cookie.HttpOnly = true;
                options.Cookie.SecurePolicy = CookieSecurePolicy.Always;
                options.Cookie.SameSite = SameSiteMode.Lax;
                options.ExpireTimeSpan = AccountService.SessionLifetime;
                options.SlidingExpiration = false;
                options.Events = new CookieAuthenticationEvents
                {
                    OnValidatePrincipal = ValidateSessionAsync,
                    OnRedirectToLogin = ctx => Status(ctx, StatusCodes.Status401Unauthorized),
                    OnRedirectToAccessDenied = ctx => Status(ctx, StatusCodes.Status403Forbidden),
                };
            });

        // The fake provider replaces both real ones, only where StartupChecks allows it.
        var testPublic = config["Auth:TestProvider:PublicUrl"]?.TrimEnd('/');
        var testInternal = config["Auth:TestProvider:InternalUrl"]?.TrimEnd('/');
        var useTestProvider = StartupChecks.AllowsTestSettings(env)
            && !string.IsNullOrEmpty(testPublic) && !string.IsNullOrEmpty(testInternal);

        var google = useTestProvider
            ? new ProviderEndpoints($"{testPublic}/google/o/oauth2/v2/auth", $"{testInternal}/google/token", $"{testInternal}/google/oauth2/v3/userinfo")
            : new ProviderEndpoints("https://accounts.google.com/o/oauth2/v2/auth", "https://oauth2.googleapis.com/token", "https://www.googleapis.com/oauth2/v3/userinfo");
        var github = useTestProvider
            ? new ProviderEndpoints($"{testPublic}/github/login/oauth/authorize", $"{testInternal}/github/login/oauth/access_token", $"{testInternal}/github/api/user", $"{testInternal}/github/api/user/emails")
            : new ProviderEndpoints("https://github.com/login/oauth/authorize", "https://github.com/login/oauth/access_token", "https://api.github.com/user", "https://api.github.com/user/emails");

        var schemes = new Dictionary<string, string>();
        if (AddProvider(auth, config, GoogleScheme, "/signin-google", google, ["openid", "email", "profile"], ReadGoogleUserAsync))
        {
            schemes["google"] = GoogleScheme;
        }
        if (AddProvider(auth, config, GitHubScheme, "/signin-github", github, ["read:user", "user:email"], ReadGitHubUserAsync))
        {
            schemes["github"] = GitHubScheme;
        }
        services.AddSingleton(new SignInProviders(schemes));
    }

    private static bool AddProvider(
        AuthenticationBuilder auth,
        IConfiguration config,
        string scheme,
        string callbackPath,
        ProviderEndpoints endpoints,
        string[] scopes,
        Func<OAuthCreatingTicketContext, ProviderEndpoints, Task> readUser)
    {
        var clientId = config[$"Auth:{scheme}:ClientId"];
        var clientSecret = config[$"Auth:{scheme}:ClientSecret"];
        if (string.IsNullOrEmpty(clientId) || string.IsNullOrEmpty(clientSecret))
        {
            return false;
        }

        auth.AddOAuth(scheme, options =>
        {
            options.ClientId = clientId;
            options.ClientSecret = clientSecret;
            options.CallbackPath = callbackPath;
            options.AuthorizationEndpoint = endpoints.Authorize;
            options.TokenEndpoint = endpoints.Token;
            options.UserInformationEndpoint = endpoints.UserInfo;
            options.UsePkce = true;
            foreach (var s in scopes)
            {
                options.Scope.Add(s);
            }
            // The correlation cookie ties the callback to the browser that started the sign-in,
            // and is checked before the code is redeemed.
            options.CorrelationCookie.HttpOnly = true;
            options.CorrelationCookie.SecurePolicy = CookieSecurePolicy.Always;
            options.CorrelationCookie.SameSite = SameSiteMode.Lax;
            options.Events = new OAuthEvents
            {
                OnCreatingTicket = ctx => readUser(ctx, endpoints),
                OnTicketReceived = CompleteSignInAsync,
                OnAccessDenied = ctx =>
                {
                    ctx.Response.Redirect(SignInErrors.Cancelled);
                    ctx.HandleResponse();
                    return Task.CompletedTask;
                },
                OnRemoteFailure = ctx =>
                {
                    var logger = ctx.HttpContext.RequestServices.GetRequiredService<ILoggerFactory>().CreateLogger(typeof(AuthSetup));
                    LogSignInFailed(logger, ctx.Scheme.Name, ctx.Failure);
                    ctx.Response.Redirect(SignInErrors.Failed);
                    ctx.HandleResponse();
                    return Task.CompletedTask;
                },
            };
        });
        return true;
    }

    /// <summary>Turns the provider identity into an app session, or refuses the signup.</summary>
    private static async Task CompleteSignInAsync(TicketReceivedContext ctx)
    {
        var providerUserId = ctx.Principal?.FindFirstValue(ProviderUserIdClaim);
        var email = ctx.Principal?.FindFirstValue(EmailClaim);
        if (string.IsNullOrEmpty(providerUserId) || string.IsNullOrEmpty(email))
        {
            ctx.Response.Redirect(SignInErrors.Failed);
            ctx.HandleResponse();
            return;
        }

        var provider = ctx.Scheme.Name == GoogleScheme ? AuthProvider.Google : AuthProvider.GitHub;
        var services = ctx.HttpContext.RequestServices;
        var result = await services.GetRequiredService<AccountService>().SignInAsync(
            provider, providerUserId, email, ctx.HttpContext.Connection.RemoteIpAddress, ctx.HttpContext.RequestAborted);
        if (result.Outcome == SignInOutcome.SignupLimitReached)
        {
            ctx.Response.Redirect(SignInErrors.Limit);
            ctx.HandleResponse();
            return;
        }

        ctx.Principal = new ClaimsPrincipal(new ClaimsIdentity(
            [
                new Claim(AppClaims.UserId, result.UserId.ToString()),
                new Claim(AppClaims.SessionId, result.SessionId.ToString()),
            ],
            CookieAuthenticationDefaults.AuthenticationScheme));
        ctx.ReturnUri = "/";
    }

    private static async Task ValidateSessionAsync(CookieValidatePrincipalContext ctx)
    {
        var userId = ctx.Principal is null ? null : AppClaims.UserIdOf(ctx.Principal);
        var sessionId = ctx.Principal is null ? null : AppClaims.SessionIdOf(ctx.Principal);
        var accounts = ctx.HttpContext.RequestServices.GetRequiredService<AccountService>();
        if (userId is null || sessionId is null
            || !await accounts.IsSessionActiveAsync(sessionId.Value, userId.Value, ctx.HttpContext.RequestAborted))
        {
            ctx.RejectPrincipal();
            await ctx.HttpContext.SignOutAsync(CookieAuthenticationDefaults.AuthenticationScheme);
        }
    }

    private static Task Status(RedirectContext<CookieAuthenticationOptions> ctx, int status)
    {
        ctx.Response.StatusCode = status;
        return Task.CompletedTask;
    }

    // --- Provider user info ------------------------------------------------

    private static async Task ReadGoogleUserAsync(OAuthCreatingTicketContext ctx, ProviderEndpoints endpoints)
    {
        using var info = await GetJsonAsync(ctx, endpoints.UserInfo);
        var root = info.RootElement;
        var verified = root.TryGetProperty("email_verified", out var v) && v.ValueKind == JsonValueKind.True;
        AddIdentity(ctx, StringOf(root, "sub"), verified ? StringOf(root, "email") : null);
    }

    private static async Task ReadGitHubUserAsync(OAuthCreatingTicketContext ctx, ProviderEndpoints endpoints)
    {
        using var user = await GetJsonAsync(ctx, endpoints.UserInfo);
        using var emails = await GetJsonAsync(ctx, endpoints.Emails!);
        string? email = null;
        if (emails.RootElement.ValueKind == JsonValueKind.Array)
        {
            foreach (var e in emails.RootElement.EnumerateArray())
            {
                if (e.TryGetProperty("primary", out var p) && p.ValueKind == JsonValueKind.True
                    && e.TryGetProperty("verified", out var v) && v.ValueKind == JsonValueKind.True)
                {
                    email = StringOf(e, "email");
                    break;
                }
            }
        }
        AddIdentity(ctx, StringOf(user.RootElement, "id"), email);
    }

    private static void AddIdentity(OAuthCreatingTicketContext ctx, string? providerUserId, string? email)
    {
        if (ctx.Identity is null || string.IsNullOrEmpty(providerUserId) || providerUserId.Length > 128)
        {
            return;
        }
        ctx.Identity.AddClaim(new Claim(ProviderUserIdClaim, providerUserId));
        if (!string.IsNullOrEmpty(email) && email.Length <= 320)
        {
            ctx.Identity.AddClaim(new Claim(EmailClaim, email));
        }
    }

    private static async Task<JsonDocument> GetJsonAsync(OAuthCreatingTicketContext ctx, string url)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", ctx.AccessToken);
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        // GitHub's API refuses requests without a User-Agent.
        request.Headers.UserAgent.Add(new ProductInfoHeaderValue("FractalMultiverse", "1.0"));
        using var response = await ctx.Backchannel.SendAsync(request, ctx.HttpContext.RequestAborted);
        response.EnsureSuccessStatusCode();
        await using var body = await response.Content.ReadAsStreamAsync(ctx.HttpContext.RequestAborted);
        return await JsonDocument.ParseAsync(body, cancellationToken: ctx.HttpContext.RequestAborted);
    }

    /// <summary>A string or number property as a string (GitHub user IDs are numbers).</summary>
    private static string? StringOf(JsonElement obj, string name) =>
        obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(name, out var value)
            ? value.ValueKind switch
            {
                JsonValueKind.String => value.GetString(),
                JsonValueKind.Number => value.GetRawText(),
                _ => null,
            }
            : null;

    // The failure's message and stack trace go through the redacting log formatter like everything else.
    [LoggerMessage(Level = LogLevel.Information, Message = "Sign-in with {Scheme} failed")]
    private static partial void LogSignInFailed(ILogger logger, string scheme, Exception? failure);
}
