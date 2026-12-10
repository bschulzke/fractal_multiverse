using System.Net;
using System.Security.Claims;
using FractalMultiverse.Api.Auth;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using static FractalMultiverse.Tests.FakeProviders;

namespace FractalMultiverse.Tests;

/// <summary>
/// Signing in through Google and GitHub, and which session cookies the app accepts afterwards, over
/// HTTP against the running app. The providers are <see cref="FakeProviders"/>; identities are synthetic.
/// </summary>
public class SignInAndSessionTests(AppHost app) : IClassFixture<AppHost>
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static Uri U(string path) => new(path, UriKind.Relative);

    private static string NewId() => Guid.NewGuid().ToString("N");

    private async Task<int> UsersWithAsync(string providerUserId)
    {
        await using var ctx = app.NewContext();
        return await ctx.Users.CountAsync(u => u.ProviderUserId == providerUserId, Ct);
    }

    private static async Task<HttpStatusCode> MeStatusAsync(HttpClient browser)
    {
        using var res = await browser.GetAsync(U("/api/me"), Ct);
        return res.StatusCode;
    }

    private static string GitHubUser(object id) => System.Text.Json.JsonSerializer.Serialize(new { id, login = "fixture" });

    // --- Sessions ---------------------------------------------------------

    [Fact]
    public async Task AnExpiredSessionIsRefusedAndItsCookieCleared()
    {
        var user = await app.SignInAsync();
        await using (var ctx = app.NewContext())
        {
            await ctx.Sessions.Where(s => s.UserId == user.Id)
                .ExecuteUpdateAsync(s => s.SetProperty(x => x.ExpiresAt, DateTimeOffset.UtcNow.AddSeconds(-1)), Ct);
        }

        using var res = await user.Client.GetAsync(U("/api/me"), Ct);

        Assert.Equal(HttpStatusCode.Unauthorized, res.StatusCode);
        Assert.Contains(Http.SetCookies(res), c => c.StartsWith("__Host-fm_session=", StringComparison.Ordinal) && Http.ClearsCookie(c));
    }

    [Fact]
    public async Task ASessionThatHasNotExpiredYetIsAccepted()
    {
        var user = await app.SignInAsync();
        await using (var ctx = app.NewContext())
        {
            await ctx.Sessions.Where(s => s.UserId == user.Id)
                .ExecuteUpdateAsync(s => s.SetProperty(x => x.ExpiresAt, DateTimeOffset.UtcNow.AddMinutes(1)), Ct);
        }

        using var res = await user.Client.GetAsync(U("/api/me"), Ct);

        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        Assert.DoesNotContain(Http.SetCookies(res), c => c.StartsWith("__Host-fm_session=", StringComparison.Ordinal));
    }

    private sealed class FixedClock(DateTimeOffset now) : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = now;

        public override DateTimeOffset GetUtcNow() => Now;
    }

    /// <summary>Now, to the microsecond Postgres stores.</summary>
    private static DateTimeOffset Microseconds(DateTimeOffset t) => new(t.Ticks - (t.Ticks % 10), t.Offset);

    [Fact]
    public async Task ASessionIsRefusedAtTheMomentItExpires()
    {
        var clock = new FixedClock(Microseconds(DateTimeOffset.UtcNow));
        await using var factory = app.Create(new Dictionary<string, string?>(), s => s.AddSingleton<TimeProvider>(clock));
        var user = await app.SignInAsync(factory);
        Assert.Equal(HttpStatusCode.OK, await MeStatusAsync(user.Client));

        await using (var ctx = app.NewContext())
        {
            await ctx.Sessions.Where(s => s.UserId == user.Id).ExecuteUpdateAsync(s => s.SetProperty(x => x.ExpiresAt, clock.Now), Ct);
        }

        Assert.Equal(HttpStatusCode.Unauthorized, await MeStatusAsync(user.Client));
    }

    [Fact]
    public async Task UsingASessionDoesNotExtendIt()
    {
        var clock = new FixedClock(Microseconds(DateTimeOffset.UtcNow));
        await using var factory = app.Create(new Dictionary<string, string?>(), s => s.AddSingleton<TimeProvider>(clock));
        var user = await app.SignInAsync(factory);

        // Past half of the 14 days, when a sliding session would be renewed.
        clock.Now += TimeSpan.FromDays(8);
        using var res = await user.Client.GetAsync(U("/api/me"), Ct);

        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        Assert.DoesNotContain(Http.SetCookies(res), c => c.StartsWith("__Host-fm_session=", StringComparison.Ordinal));
    }

    [Fact]
    public async Task ARevokedSessionIsRefused()
    {
        var user = await app.SignInAsync();
        await using (var ctx = app.NewContext())
        {
            await ctx.Sessions.Where(s => s.UserId == user.Id).ExecuteDeleteAsync(Ct);
        }
        Assert.Equal(HttpStatusCode.Unauthorized, await MeStatusAsync(user.Client));
    }

    [Fact]
    public async Task ASessionThatBelongsToAnotherAccountIsRefused()
    {
        var user = await app.SignInAsync();
        var other = await app.SignInAsync();
        // The cookie names the user and the session; the session row now says it's someone else's.
        await using (var ctx = app.NewContext())
        {
            await ctx.Sessions.Where(s => s.UserId == user.Id).ExecuteUpdateAsync(s => s.SetProperty(x => x.UserId, other.Id), Ct);
        }
        Assert.Equal(HttpStatusCode.Unauthorized, await MeStatusAsync(user.Client));
    }

    [Fact]
    public async Task ACookieWithoutASessionOrUserIdIsRefusedEvenWhenSignedByTheApp()
    {
        var user = await app.SignInAsync();
        await using var ctx = app.NewContext();
        var session = await ctx.Sessions.Where(s => s.UserId == user.Id).Select(s => s.Id).SingleAsync(Ct);

        // Cookies sealed with the app's own key ring, as an older version of the app could have issued them.
        var noSession = Cookie(new Claim(AppClaims.UserId, user.Id.ToString()));
        var noUser = Cookie(new Claim(AppClaims.SessionId, session.ToString()));
        var both = Cookie(new Claim(AppClaims.UserId, user.Id.ToString()), new Claim(AppClaims.SessionId, session.ToString()));

        Assert.Equal(HttpStatusCode.Unauthorized, await MeStatusAsync(AppHost.Browser(app.Factory, noSession)));
        Assert.Equal(HttpStatusCode.Unauthorized, await MeStatusAsync(AppHost.Browser(app.Factory, noUser)));
        // Control: with both claims the same sealing is accepted.
        Assert.Equal(HttpStatusCode.OK, await MeStatusAsync(AppHost.Browser(app.Factory, both)));
    }

    private string Cookie(params Claim[] claims)
    {
        var options = app.Factory.Services.GetRequiredService<IOptionsMonitor<CookieAuthenticationOptions>>()
            .Get(CookieAuthenticationDefaults.AuthenticationScheme);
        var principal = new ClaimsPrincipal(new ClaimsIdentity(claims, CookieAuthenticationDefaults.AuthenticationScheme));
        var properties = new AuthenticationProperties { ExpiresUtc = DateTimeOffset.UtcNow.AddHours(1) };
        return "__Host-fm_session=" + options.TicketDataFormat.Protect(new AuthenticationTicket(principal, properties, CookieAuthenticationDefaults.AuthenticationScheme));
    }

    // --- Completing sign-in -----------------------------------------------

    [Fact]
    public async Task SigningInSetsASecureHostOnlySessionCookieAndLandsOnTheHomePage()
    {
        var code = app.Providers.Google(NewId(), $"{NewId()}@example.test");
        using var res = await AppHost.CompleteSignInAsync(app.Factory, "google", code);

        Assert.Equal(HttpStatusCode.Redirect, res.StatusCode);
        Assert.Equal("/", res.Headers.Location?.OriginalString);
        var cookie = Assert.Single(Http.SetCookies(res), c => c.StartsWith("__Host-fm_session=", StringComparison.Ordinal));
        Assert.Contains("path=/", cookie, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("secure", cookie, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("httponly", cookie, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("samesite=lax", cookie, StringComparison.OrdinalIgnoreCase);
        // A browser session cookie: the server-side session row decides when it ends.
        Assert.DoesNotContain("expires=", cookie, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task ASessionLastsFourteenDays()
    {
        var user = await app.SignInAsync();
        await using var ctx = app.NewContext();
        var session = await ctx.Sessions.SingleAsync(s => s.UserId == user.Id, Ct);
        Assert.Equal(TimeSpan.FromDays(14), session.ExpiresAt - session.CreatedAt);
    }

    [Fact]
    public async Task ASecondSignInWithTheSameIdentityOpensANewSessionOnTheSameAccount()
    {
        var sub = NewId();
        var first = await app.SignInAsync(sub);
        var second = await app.SignInAsync(sub);

        Assert.Equal(first.Id, second.Id);
        Assert.NotEqual(first.Cookie, second.Cookie);
        await using var ctx = app.NewContext();
        Assert.Equal(2, await ctx.Sessions.CountAsync(s => s.UserId == first.Id, Ct));
        Assert.Equal(HttpStatusCode.OK, await MeStatusAsync(first.Client));
        Assert.Equal(HttpStatusCode.OK, await MeStatusAsync(second.Client));
    }

    [Fact]
    public async Task AGoogleAccountWithAnUnverifiedEmailCantSignIn()
    {
        var sub = NewId();
        var code = app.Providers.Google(sub, $"{sub}@example.test", verified: false);
        using var res = await AppHost.CompleteSignInAsync(app.Factory, "google", code);

        Assert.Equal("/?signin=failed", res.Headers.Location?.OriginalString);
        Assert.Null(Http.SessionCookie(res));
        Assert.Equal(0, await UsersWithAsync(sub));
    }

    [Fact]
    public async Task AGoogleAnswerWithoutAUserIdCantSignIn()
    {
        var email = $"{NewId()}@example.test";
        var code = app.Providers.Script(user: Ok($$"""{"email":"{{email}}","email_verified":true}"""));
        using var res = await AppHost.CompleteSignInAsync(app.Factory, "google", code);

        Assert.Equal("/?signin=failed", res.Headers.Location?.OriginalString);
        await using var ctx = app.NewContext();
        Assert.False(await ctx.Users.AnyAsync(u => u.Email == email, Ct));
    }

    [Fact]
    public async Task AProviderUserIdOf128CharactersSignsInAndOneOf129DoesNot()
    {
        var longest = new string('7', 96) + NewId(); // 128 characters
        var tooLong = new string('8', 97) + NewId(); // 129 characters

        using var ok = await AppHost.CompleteSignInAsync(app.Factory, "google", app.Providers.Google(longest, $"{NewId()}@example.test"));
        using var refused = await AppHost.CompleteSignInAsync(app.Factory, "google", app.Providers.Google(tooLong, $"{NewId()}@example.test"));

        Assert.Equal("/", ok.Headers.Location?.OriginalString);
        Assert.Equal(1, await UsersWithAsync(longest));
        Assert.Equal("/?signin=failed", refused.Headers.Location?.OriginalString);
        Assert.Equal(0, await UsersWithAsync(tooLong));
    }

    [Fact]
    public async Task AnEmailOf320CharactersSignsInAndOneOf321DoesNot()
    {
        static string EmailOf(int length)
        {
            var local = NewId() + new string('e', length - 32 - "@example.test".Length);
            return local + "@example.test";
        }
        var (okSub, refusedSub) = (NewId(), NewId());

        using var ok = await AppHost.CompleteSignInAsync(app.Factory, "google", app.Providers.Google(okSub, EmailOf(320)));
        using var refused = await AppHost.CompleteSignInAsync(app.Factory, "google", app.Providers.Google(refusedSub, EmailOf(321)));

        Assert.Equal("/", ok.Headers.Location?.OriginalString);
        Assert.Equal(1, await UsersWithAsync(okSub));
        Assert.Equal("/?signin=failed", refused.Headers.Location?.OriginalString);
        Assert.Equal(0, await UsersWithAsync(refusedSub));
    }

    [Fact]
    public async Task TheFourthNewAccountFromOneAddressInADayIsRefusedButReturningUsersAreNot()
    {
        var address = AppHost.NewAddress();
        var subs = Enumerable.Range(0, 4).Select(_ => NewId()).ToList();
        foreach (var sub in subs.Take(3))
        {
            using var signedUp = await AppHost.CompleteSignInAsync(app.Factory, "google", app.Providers.Google(sub, $"{sub}@example.test"), address);
            Assert.Equal("/", signedUp.Headers.Location?.OriginalString);
        }

        using var fourth = await AppHost.CompleteSignInAsync(app.Factory, "google", app.Providers.Google(subs[3], $"{subs[3]}@example.test"), address);
        using var returning = await AppHost.CompleteSignInAsync(app.Factory, "google", app.Providers.Google(subs[0], $"{subs[0]}@example.test"), address);

        Assert.Equal("/?signin=limit", fourth.Headers.Location?.OriginalString);
        Assert.Null(Http.SessionCookie(fourth));
        Assert.Equal(0, await UsersWithAsync(subs[3]));
        Assert.Equal("/", returning.Headers.Location?.OriginalString);
        Assert.NotNull(Http.SessionCookie(returning));
    }

    [Fact]
    public async Task CancellingAtTheProviderLandsOnTheCancelledPageAndSignsNoOneIn()
    {
        using var res = await AppHost.CompleteSignInAsync(app.Factory, "google", "", query: "error=access_denied");

        Assert.Equal("/?signin=cancelled", res.Headers.Location?.OriginalString);
        Assert.Null(Http.SessionCookie(res));
    }

    [Fact]
    public async Task AFailedCodeExchangeLandsOnTheFailedPageAndIsLoggedWithoutTheCode()
    {
        var code = app.Providers.Script(token: new Reply(HttpStatusCode.BadRequest, """{"error":"invalid_grant"}"""));

        using var res = await AppHost.CompleteSignInAsync(app.Factory, "github", code);

        Assert.Equal("/?signin=failed", res.Headers.Location?.OriginalString);
        Assert.Null(Http.SessionCookie(res));
        var entry = Assert.Single(app.Logs.Entries, e => e.Message == "Sign-in with GitHub failed");
        Assert.Equal(LogLevel.Information, entry.Level);
        Assert.Equal("FractalMultiverse.Api.Auth.AuthSetup", entry.Category);
        Assert.NotNull(entry.Exception);
    }

    [Fact]
    public async Task AProviderErrorAnswerIsNotTakenAsAnIdentity()
    {
        var sub = NewId();
        // The user endpoint fails, though its body looks like an identity.
        var code = app.Providers.Script(user: new Reply(HttpStatusCode.InternalServerError, $$"""{"sub":"{{sub}}","email":"{{sub}}@example.test","email_verified":true}"""));

        using var res = await AppHost.CompleteSignInAsync(app.Factory, "google", code);

        Assert.Equal("/?signin=failed", res.Headers.Location?.OriginalString);
        Assert.Equal(0, await UsersWithAsync(sub));
    }

    // --- GitHub -----------------------------------------------------------

    [Fact]
    public async Task AGitHubUserSignsInWithTheirNumericIdAndPrimaryVerifiedEmail()
    {
        var id = Random.Shared.NextInt64(1_000_000, 9_000_000_000);
        var email = $"{NewId()}@example.test";
        var code = app.Providers.Script(
            user: Ok(GitHubUser(id)),
            emails: Ok($$"""
                [{"email":"secondary-{{NewId()}}@example.test","primary":false,"verified":true},
                 {"email":"{{email}}","primary":true,"verified":true}]
                """));

        using var res = await AppHost.CompleteSignInAsync(app.Factory, "github", code);

        Assert.Equal("/", res.Headers.Location?.OriginalString);
        using var browser = AppHost.Browser(app.Factory, Http.SessionCookie(res));
        using var me = await browser.GetAsync(U("/api/me"), Ct);
        var body = await Http.BodyAsync(me);
        Assert.Equal("github", body.GetProperty("provider").GetString());
        Assert.Equal(email, body.GetProperty("email").GetString());
        Assert.Equal(1, await UsersWithAsync(id.ToString(System.Globalization.CultureInfo.InvariantCulture)));
    }

    [Fact]
    public async Task AGitHubUserIdGivenAsTextIsKeptAsIs()
    {
        var id = "gh-" + NewId();
        var code = app.Providers.Script(user: Ok(GitHubUser(id)), emails: Ok($$"""[{"email":"{{NewId()}}@example.test","primary":true,"verified":true}]"""));

        using var res = await AppHost.CompleteSignInAsync(app.Factory, "github", code);

        Assert.Equal("/", res.Headers.Location?.OriginalString);
        Assert.Equal(1, await UsersWithAsync(id));
    }

    public static TheoryData<string> EmailListsWithoutAUsableAddress() => new()
    {
        """[{"email":"a@example.test","primary":true,"verified":false}]""",
        """[{"email":"b@example.test","primary":false,"verified":true}]""",
        """[{"email":"c@example.test","primary":"true","verified":true}]""",
        """[{"email":"d@example.test","primary":true,"verified":"true"}]""",
        """[{"email":"e@example.test","verified":true}]""",
        """[{"email":"f@example.test","primary":true}]""",
        """[]""",
        """{"email":"g@example.test","primary":true,"verified":true}""",
    };

    [Theory]
    [MemberData(nameof(EmailListsWithoutAUsableAddress))]
    public async Task AGitHubUserWithoutAPrimaryVerifiedEmailCantSignIn(string emails)
    {
        var id = Random.Shared.NextInt64(1_000_000, 9_000_000_000).ToString(System.Globalization.CultureInfo.InvariantCulture);
        var code = app.Providers.Script(user: Ok(GitHubUser(long.Parse(id, System.Globalization.CultureInfo.InvariantCulture))), emails: Ok(emails));

        using var res = await AppHost.CompleteSignInAsync(app.Factory, "github", code);

        Assert.Equal("/?signin=failed", res.Headers.Location?.OriginalString);
        Assert.Equal(0, await UsersWithAsync(id));
    }

    [Theory]
    [InlineData("""{"id":true}""")]
    [InlineData("""{"id":null}""")]
    [InlineData("""{"login":"no-id"}""")]
    [InlineData("""[{"id":1}]""")]
    public async Task AGitHubAnswerWithoutAUsableIdCantSignIn(string user)
    {
        var email = $"{NewId()}@example.test";
        var code = app.Providers.Script(user: Ok(user), emails: Ok($$"""[{"email":"{{email}}","primary":true,"verified":true}]"""));

        using var res = await AppHost.CompleteSignInAsync(app.Factory, "github", code);

        Assert.Equal("/?signin=failed", res.Headers.Location?.OriginalString);
        await using var ctx = app.NewContext();
        Assert.False(await ctx.Users.AnyAsync(u => u.Email == email, Ct));
    }

    // --- Provider configuration -------------------------------------------

    [Fact]
    public async Task AProviderMissingItsClientIdOrSecretIsLeftOut()
    {
        await using var noGitHubSecret = app.Create(new Dictionary<string, string?> { ["Auth:GitHub:ClientSecret"] = "" });
        await using var noGoogleId = app.Create(new Dictionary<string, string?> { ["Auth:Google:ClientId"] = "" });

        using var a = AppHost.Browser(noGitHubSecret);
        using var github = await a.GetAsync(U("/api/auth/signin/github"), Ct);
        using var google = await a.GetAsync(U("/api/auth/signin/google"), Ct);
        using var b = AppHost.Browser(noGoogleId);
        using var googleWithoutId = await b.GetAsync(U("/api/auth/signin/google"), Ct);

        Assert.Equal(HttpStatusCode.NotFound, github.StatusCode);
        Assert.Equal(HttpStatusCode.Redirect, google.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, googleWithoutId.StatusCode);
    }

    [Fact]
    public async Task TheTestProviderAddressesMayEndWithASlash()
    {
        await using var slashed = app.Create(new Dictionary<string, string?>
        {
            ["Auth:TestProvider:PublicUrl"] = "http://provider.invalid/",
            ["Auth:TestProvider:InternalUrl"] = "http://provider-internal.invalid/",
        });
        var sub = NewId();
        using var res = await AppHost.CompleteSignInAsync(slashed, "google", app.Providers.Google(sub, $"{sub}@example.test"));
        using var browser = AppHost.Browser(slashed);
        using var start = await browser.GetAsync(U("/api/auth/signin/google"), Ct);

        Assert.Equal("http://provider.invalid/google/o/oauth2/v2/auth", start.Headers.Location!.GetLeftPart(UriPartial.Path));
        Assert.Equal("/", res.Headers.Location?.OriginalString);
        Assert.Contains(new Uri("http://provider-internal.invalid/google/token"), app.Providers.Requests);
        Assert.Contains(new Uri("http://provider-internal.invalid/google/oauth2/v3/userinfo"), app.Providers.Requests);
    }

    public static TheoryData<string?, string?> IncompleteTestProviderSettings() => new()
    {
        { null, null },
        { "http://provider.invalid", null },
        { null, "http://provider-internal.invalid" },
    };

    [Theory]
    [MemberData(nameof(IncompleteTestProviderSettings))]
    public async Task WithoutBothTestProviderAddressesSignInUsesTheRealGoogleAndGitHub(string? publicUrl, string? internalUrl)
    {
        await using var real = app.Create(new Dictionary<string, string?>
        {
            ["Auth:TestProvider:PublicUrl"] = publicUrl,
            ["Auth:TestProvider:InternalUrl"] = internalUrl,
        });
        using var browser = AppHost.Browser(real);
        using var google = await browser.GetAsync(U("/api/auth/signin/google"), Ct);
        using var github = await browser.GetAsync(U("/api/auth/signin/github"), Ct);

        Assert.Equal("https://accounts.google.com/o/oauth2/v2/auth", google.Headers.Location!.GetLeftPart(UriPartial.Path));
        Assert.Equal("https://github.com/login/oauth/authorize", github.Headers.Location!.GetLeftPart(UriPartial.Path));
    }

    [Fact]
    public async Task WithoutTheTestProviderTheCodeIsRedeemedAtGooglesAndGitHubsRealEndpoints()
    {
        await using var real = app.Create(new Dictionary<string, string?>
        {
            ["Auth:TestProvider:PublicUrl"] = null,
            ["Auth:TestProvider:InternalUrl"] = null,
        });
        var sub = NewId();
        var githubId = Random.Shared.NextInt64(1_000_000, 9_000_000_000);

        // The provider stand-in answers whatever host it is asked: nothing leaves the machine.
        using var google = await AppHost.CompleteSignInAsync(real, "google", app.Providers.Google(sub, $"{sub}@example.test"));
        using var github = await AppHost.CompleteSignInAsync(real, "github", app.Providers.Script(
            user: Ok(GitHubUser(githubId)),
            emails: Ok($$"""[{"email":"{{NewId()}}@example.test","primary":true,"verified":true}]""")));

        Assert.Equal("/", google.Headers.Location?.OriginalString);
        Assert.Equal("/", github.Headers.Location?.OriginalString);
        var called = app.Providers.Requests.ToList();
        Assert.Contains(new Uri("https://oauth2.googleapis.com/token"), called);
        Assert.Contains(new Uri("https://www.googleapis.com/oauth2/v3/userinfo"), called);
        Assert.Contains(new Uri("https://github.com/login/oauth/access_token"), called);
        Assert.Contains(new Uri("https://api.github.com/user"), called);
        Assert.Contains(new Uri("https://api.github.com/user/emails"), called);
    }
}
