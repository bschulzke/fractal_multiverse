using System.Net;
using System.Security.Cryptography;
using FractalMultiverse.Api.ApiKeys;
using FractalMultiverse.Api.Domain;
using FractalMultiverse.Api.Generation;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.EntityFrameworkCore;

namespace FractalMultiverse.Tests;

/// <summary>
/// Signing in and out, /api/me, and the account's API key, over HTTP against the running app and its
/// database. The key routes belong to the account's owner only: anyone else gets 404 and changes nothing.
/// Keys are synthetic, and the Anthropic API is <see cref="ScriptedValidator"/>.
/// </summary>
public class AccountEndpointsTests(AppHost app) : IClassFixture<AppHost>
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static Uri U(string path) => new(path, UriKind.Relative);

    private static string NewKey(string tag = "") => $"sk-ant-FIXTURE-{tag}{Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(12))}";

    private static Uri KeyPath(Guid account) => U($"/api/accounts/{account}/api-key");

    private static StringContent KeyBody(string key) => Http.Json($$"""{"key":"{{key}}"}""");

    private async Task<ApiKey?> StoredKeyAsync(Guid user)
    {
        await using var ctx = app.NewContext();
        return await ctx.ApiKeys.AsNoTracking().SingleOrDefaultAsync(k => k.UserId == user, Ct);
    }

    private static DateTimeOffset Microseconds(DateTimeOffset t) => new(t.Ticks - (t.Ticks % 10), t.Offset);

    private static async Task AssertProblemAsync(HttpResponseMessage res, HttpStatusCode status, string title)
    {
        Assert.Equal(status, res.StatusCode);
        Assert.Equal((status, title), await Http.ProblemAsync(res));
    }

    private static async Task RegisterAsync(SignedInUser user, string key)
    {
        using var res = await user.Client.PutAsync(KeyPath(user.Id), KeyBody(key), Ct);
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
    }

    // --- Signed out -------------------------------------------------------

    public static TheoryData<string, string> SignedInRoutes() => new()
    {
        { "POST", "/api/auth/signout" },
        { "GET", "/api/me" },
        { "GET", $"/api/accounts/{Guid.NewGuid()}/api-key" },
        { "PUT", $"/api/accounts/{Guid.NewGuid()}/api-key" },
        { "DELETE", $"/api/accounts/{Guid.NewGuid()}/api-key" },
    };

    [Theory]
    [MemberData(nameof(SignedInRoutes))]
    public async Task ASignedOutCallerGets401FromEveryAccountRoute(string method, string path)
    {
        using var browser = app.Anonymous();
        using var request = new HttpRequestMessage(new HttpMethod(method), U(path));
        if (method == "PUT")
        {
            request.Content = KeyBody(NewKey());
        }
        using var res = await browser.SendAsync(request, Ct);
        Assert.Equal(HttpStatusCode.Unauthorized, res.StatusCode);
    }

    // --- Starting sign-in -------------------------------------------------

    [Fact]
    public async Task SigningInWithAnUnknownProviderGets404()
    {
        using var browser = app.Anonymous();
        using var res = await browser.GetAsync(U("/api/auth/signin/myspace"), Ct);
        Assert.Equal(HttpStatusCode.NotFound, res.StatusCode);
    }

    [Theory]
    [InlineData("google", "http://provider.invalid/google/o/oauth2/v2/auth", "fixture-google-client-id", "openid email profile", "/signin-google")]
    [InlineData("GitHub", "http://provider.invalid/github/login/oauth/authorize", "fixture-github-client-id", "read:user user:email", "/signin-github")]
    public async Task StartingSignInSendsTheBrowserToTheProviderWithPkceAndACorrelationCookie(string provider, string authorize, string clientId, string scope, string callback)
    {
        using var browser = app.Anonymous();
        using var res = await browser.GetAsync(U($"/api/auth/signin/{provider}"), Ct);

        Assert.Equal(HttpStatusCode.Redirect, res.StatusCode);
        var location = res.Headers.Location!;
        Assert.Equal(authorize, location.GetLeftPart(UriPartial.Path));
        var query = System.Web.HttpUtility.ParseQueryString(location.Query);
        Assert.Equal(clientId, query["client_id"]);
        Assert.Equal(scope, query["scope"]);
        Assert.Equal($"https://localhost{callback}", query["redirect_uri"]);
        Assert.Equal("S256", query["code_challenge_method"]);
        Assert.False(string.IsNullOrEmpty(query["code_challenge"]));
        var correlation = Assert.Single(Http.SetCookies(res), c => c.StartsWith(".AspNetCore.Correlation.", StringComparison.Ordinal));
        Assert.Contains("secure", correlation, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("httponly", correlation, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("samesite=lax", correlation, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task WithoutTheHmacSecretSignInAnswers503ButUnknownProvidersStill404()
    {
        await using var noSecret = app.Create(new Dictionary<string, string?> { ["ApiKeys:HmacSecret"] = "" });
        using var browser = AppHost.Browser(noSecret);

        using var google = await browser.GetAsync(U("/api/auth/signin/google"), Ct);
        using var unknown = await browser.GetAsync(U("/api/auth/signin/myspace"), Ct);

        await AssertProblemAsync(google, HttpStatusCode.ServiceUnavailable, "Sign-in isn't available right now.");
        Assert.Equal(HttpStatusCode.NotFound, unknown.StatusCode);
    }

    // --- Signing out and /me ----------------------------------------------

    [Fact]
    public async Task MeReturnsTheSignedInAccountAndItsActivation()
    {
        var user = await app.SignInAsync();

        using var before = await user.Client.GetAsync(U("/api/me"), Ct);
        Assert.Equal(HttpStatusCode.OK, before.StatusCode);
        var me = await Http.BodyAsync(before);
        Assert.Equal(user.Id, me.GetProperty("id").GetGuid());
        Assert.Equal(user.Email, me.GetProperty("email").GetString());
        Assert.Equal("google", me.GetProperty("provider").GetString());
        Assert.Equal(System.Text.Json.JsonValueKind.Null, me.GetProperty("activatedAt").ValueKind);

        await RegisterAsync(user, NewKey());
        using var after = await user.Client.GetAsync(U("/api/me"), Ct);
        Assert.NotEqual(System.Text.Json.JsonValueKind.Null, (await Http.BodyAsync(after)).GetProperty("activatedAt").ValueKind);
    }

    [Fact]
    public async Task SigningOutReturns204ClearsTheCookieAndEndsTheSessionForGood()
    {
        var user = await app.SignInAsync();
        var other = await app.SignInAsync();

        using var res = await user.Client.PostAsync(U("/api/auth/signout"), null, Ct);

        Assert.Equal(HttpStatusCode.NoContent, res.StatusCode);
        Assert.Contains(Http.SetCookies(res), c => c.StartsWith("__Host-fm_session=", StringComparison.Ordinal) && Http.ClearsCookie(c));
        await using (var ctx = app.NewContext())
        {
            Assert.False(await ctx.Sessions.AnyAsync(s => s.UserId == user.Id, Ct));
            Assert.True(await ctx.Sessions.AnyAsync(s => s.UserId == other.Id, Ct));
        }
        // A copy of the old cookie no longer works.
        using var replay = await user.Client.GetAsync(U("/api/me"), Ct);
        Assert.Equal(HttpStatusCode.Unauthorized, replay.StatusCode);
        using var stillIn = await other.Client.GetAsync(U("/api/me"), Ct);
        Assert.Equal(HttpStatusCode.OK, stillIn.StatusCode);
    }

    // --- Reading the key --------------------------------------------------

    [Fact]
    public async Task ReadingYourKeyShowsOnlyItsLastFourCharactersAndWhenItWasChecked()
    {
        var user = await app.SignInAsync();
        using var none = await user.Client.GetAsync(KeyPath(user.Id), Ct);
        Assert.Equal(HttpStatusCode.NotFound, none.StatusCode);

        var key = NewKey();
        await RegisterAsync(user, key);
        using var res = await user.Client.GetAsync(KeyPath(user.Id), Ct);

        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        var body = await Http.BodyAsync(res);
        Assert.Equal(["hint", "validatedAt"], body.EnumerateObject().Select(p => p.Name));
        Assert.Equal(key[^4..], body.GetProperty("hint").GetString());
        Assert.Equal((await StoredKeyAsync(user.Id))!.ValidatedAt, body.GetProperty("validatedAt").GetDateTimeOffset());
        Assert.DoesNotContain(key, await res.Content.ReadAsStringAsync(Ct), StringComparison.Ordinal);
    }

    [Fact]
    public async Task ReadingAnotherAccountsKeyGets404()
    {
        var owner = await app.SignInAsync();
        var intruder = await app.SignInAsync();
        await RegisterAsync(owner, NewKey());

        using var res = await intruder.Client.GetAsync(KeyPath(owner.Id), Ct);
        using var missing = await intruder.Client.GetAsync(KeyPath(Guid.NewGuid()), Ct);

        Assert.Equal(HttpStatusCode.NotFound, res.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);
        Assert.Equal("", await res.Content.ReadAsStringAsync(Ct));
    }

    // --- Registering a key ------------------------------------------------

    [Fact]
    public async Task RegisteringAKeyReturnsItsHintStoresItEncryptedAndActivatesTheAccount()
    {
        var user = await app.SignInAsync();
        var key = NewKey();

        using var res = await user.Client.PutAsync(KeyPath(user.Id), Http.Json($$"""{"key":"  {{key}}\n","note":"ignored"}"""), Ct);

        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        var body = await Http.BodyAsync(res);
        Assert.Equal(key[^4..], body.GetProperty("hint").GetString());
        var stored = await StoredKeyAsync(user.Id);
        Assert.NotNull(stored);
        // Postgres keeps microseconds; the response has the full .NET precision.
        Assert.Equal(stored.ValidatedAt, Microseconds(body.GetProperty("validatedAt").GetDateTimeOffset()));
        Assert.Equal(new KeyedHasher(AppHost.HmacSecret).HashApiKey(key), stored.KeyHash);
        Assert.DoesNotContain(key, stored.EncryptedKey, StringComparison.Ordinal);
        var protector = DataProtectionProvider.Create(new DirectoryInfo(app.KeyPath), b => b.SetApplicationName("FractalMultiverse"))
            .CreateProtector(ApiKeyService.ProtectorPurpose);
        Assert.Equal(key, protector.Unprotect(stored.EncryptedKey));
        Assert.Contains(key, app.Validator.Checked);
        await using var ctx = app.NewContext();
        Assert.Equal(stored.ValidatedAt, await ctx.Users.Where(u => u.Id == user.Id).Select(u => u.ActivatedAt).SingleAsync(Ct));
    }

    [Fact]
    public async Task ReplacingYourKeyOverwritesTheOldOneAndKeepsTheFirstActivationTime()
    {
        var user = await app.SignInAsync();
        await RegisterAsync(user, NewKey());
        var first = await StoredKeyAsync(user.Id);
        var replacement = NewKey();

        await RegisterAsync(user, replacement);

        var stored = await StoredKeyAsync(user.Id);
        Assert.Equal(replacement[^4..], stored!.KeyHint);
        Assert.True(stored.ValidatedAt > first!.ValidatedAt);
        await using var ctx = app.NewContext();
        Assert.Equal(1, await ctx.ApiKeys.CountAsync(k => k.UserId == user.Id, Ct));
        Assert.Equal(first.ValidatedAt, await ctx.Users.Where(u => u.Id == user.Id).Select(u => u.ActivatedAt).SingleAsync(Ct));
    }

    [Fact]
    public async Task RegisteringTheSameKeyAgainOnYourOwnAccountSucceeds()
    {
        var user = await app.SignInAsync();
        var key = NewKey();
        await RegisterAsync(user, key);
        var first = await StoredKeyAsync(user.Id);

        using var res = await user.Client.PutAsync(KeyPath(user.Id), KeyBody(key), Ct);

        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        Assert.True((await StoredKeyAsync(user.Id))!.ValidatedAt > first!.ValidatedAt);
    }

    public static TheoryData<string> MalformedKeys() => new()
    {
        "sk-ant-abcd",                                  // the prefix and only 4 more characters
        "sk-ant-" + new string('a', 250),               // 257 characters
        "SK-ANT-FIXTURE-0123456789",                    // the prefix is lower case
        "xsk-ant-FIXTURE-0123456789",                   // not at the start
        "sk-ant-FIXTURE-0123 456789",                   // a space inside
        "sk-ant-FIXTURE-0123456789!",                   // a character keys never contain
        "sk-ant-FIXTURE-é123456789",                    // a non-ASCII letter
    };

    [Theory]
    [MemberData(nameof(MalformedKeys))]
    public async Task AKeyOfTheWrongShapeGets400AndIsNeverSentToAnthropic(string key)
    {
        var user = await app.SignInAsync();
        using var res = await user.Client.PutAsync(KeyPath(user.Id), Http.Json(System.Text.Json.JsonSerializer.Serialize(new { key })), Ct);
        await AssertProblemAsync(res, HttpStatusCode.BadRequest, "That doesn't look like an Anthropic API key.");
        Assert.DoesNotContain(key.Trim(), app.Validator.Checked);
    }

    [Theory]
    [InlineData(12)]
    [InlineData(256)]
    public async Task KeysAtTheShortestAndLongestAllowedLengthsAreAccepted(int length)
    {
        var user = await app.SignInAsync();
        // Random hex after the prefix, so no other test holds the same key.
        var key = "sk-ant-" + Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(length))[..(length - "sk-ant-".Length)];

        using var res = await user.Client.PutAsync(KeyPath(user.Id), KeyBody(key), Ct);

        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        Assert.Equal(key[^4..], (await StoredKeyAsync(user.Id))!.KeyHint);
    }

    [Fact]
    public async Task RegisteringAKeyOnAnotherAccountGets404ChecksNothingAndLeavesTheirKey()
    {
        var owner = await app.SignInAsync();
        var intruder = await app.SignInAsync();
        var ownersKey = NewKey();
        await RegisterAsync(owner, ownersKey);
        var attackersKey = NewKey();

        using var res = await intruder.Client.PutAsync(KeyPath(owner.Id), KeyBody(attackersKey), Ct);

        Assert.Equal(HttpStatusCode.NotFound, res.StatusCode);
        Assert.Equal(ownersKey[^4..], (await StoredKeyAsync(owner.Id))!.KeyHint);
        Assert.Null(await StoredKeyAsync(intruder.Id));
        Assert.DoesNotContain(attackersKey, app.Validator.Checked);
    }

    [Theory]
    [InlineData("text/plain", """{"key":"sk-ant-FIXTURE-plain0000"}""")]
    [InlineData("application/json", """{"key":""")]
    [InlineData("application/json", """["sk-ant-FIXTURE-array0000"]""")]
    [InlineData("application/json", """{"token":"sk-ant-FIXTURE-other0000"}""")]
    [InlineData("application/json", """{"key":12345678901234}""")]
    [InlineData("application/json", """{"key":null}""")]
    public async Task AKeyRequestWithoutAKeyStringGets400AndChecksNothing(string contentType, string body)
    {
        var user = await app.SignInAsync();
        using var content = new StringContent(body, System.Text.Encoding.UTF8, contentType);

        using var res = await user.Client.PutAsync(KeyPath(user.Id), content, Ct);

        await AssertProblemAsync(res, HttpStatusCode.BadRequest, "Send a JSON body with your key in a \"key\" field.");
        Assert.Null(await StoredKeyAsync(user.Id));
    }

    [Fact]
    public async Task AKeyRequestOverTheSizeLimitGets400AndOneJustUnderIsAccepted()
    {
        var user = await app.SignInAsync();
        var (server, browser) = app.Kestrel(user.Cookie);
        await using var _ = server;
        using var __ = browser;
        static StringContent Padded(int bytes) => Http.Json($$"""{"key":"{{NewKey()}}","pad":"{{new string('x', bytes)}}"}""");

        using var over = await browser.PutAsync(KeyPath(user.Id), Padded(9 * 1024), Ct);
        await AssertProblemAsync(over, HttpStatusCode.BadRequest, "Send a JSON body with your key in a \"key\" field.");
        Assert.Null(await StoredKeyAsync(user.Id));

        using var under = await browser.PutAsync(KeyPath(user.Id), Padded(7 * 1024), Ct);
        Assert.Equal(HttpStatusCode.OK, under.StatusCode);
    }

    [Fact]
    public async Task AMalformedKeyGets400AndIsNeverSentToAnthropic()
    {
        var user = await app.SignInAsync();
        const string malformed = "sk-proj-FIXTURE-0123456789";

        using var res = await user.Client.PutAsync(KeyPath(user.Id), KeyBody(malformed), Ct);

        await AssertProblemAsync(res, HttpStatusCode.BadRequest, "That doesn't look like an Anthropic API key.");
        Assert.DoesNotContain(malformed, app.Validator.Checked);
        Assert.Null(await StoredKeyAsync(user.Id));
    }

    [Fact]
    public async Task AKeyAnthropicRefusesGets400AndIsNotStored()
    {
        var user = await app.SignInAsync();
        using var res = await user.Client.PutAsync(KeyPath(user.Id), KeyBody(NewKey("rejected-")), Ct);
        await AssertProblemAsync(res, HttpStatusCode.BadRequest, "The Anthropic API didn't accept this key. Check it in the Anthropic Console and try again.");
        Assert.Null(await StoredKeyAsync(user.Id));
    }

    [Fact]
    public async Task WhenAnthropicCantBeReachedTheKeyGets502AndIsNotStored()
    {
        var user = await app.SignInAsync();
        using var res = await user.Client.PutAsync(KeyPath(user.Id), KeyBody(NewKey("unavailable-")), Ct);
        await AssertProblemAsync(res, HttpStatusCode.BadGateway, "We couldn't reach the Anthropic API to check your key. Please try again in a few minutes.");
        Assert.Null(await StoredKeyAsync(user.Id));
    }

    [Fact]
    public async Task AKeyAlreadyOnAnotherAccountGets409AndStaysWithThatAccount()
    {
        var first = await app.SignInAsync();
        var second = await app.SignInAsync();
        var key = NewKey();
        await RegisterAsync(first, key);

        using var res = await second.Client.PutAsync(KeyPath(second.Id), KeyBody(key), Ct);

        await AssertProblemAsync(res, HttpStatusCode.Conflict, "This key is already registered to another account. Create a separate key for this app.");
        Assert.Null(await StoredKeyAsync(second.Id));
        Assert.NotNull(await StoredKeyAsync(first.Id));
        // Refused before it is sent to Anthropic: only the first account's registration checked it.
        Assert.Single(app.Validator.Checked, k => k == key);
    }

    [Fact]
    public async Task WithoutTheHmacSecretRegisteringAKeyAnswers503AndStoresNothing()
    {
        var user = await app.SignInAsync();
        // The same database and key ring, so the session signed in above is still valid here.
        await using var noSecret = app.Create(new Dictionary<string, string?> { ["ApiKeys:HmacSecret"] = "" });
        using var browser = AppHost.Browser(noSecret, user.Cookie);
        var key = NewKey();

        using var res = await browser.PutAsync(KeyPath(user.Id), KeyBody(key), Ct);
        using var others = await browser.PutAsync(KeyPath(Guid.NewGuid()), KeyBody(key), Ct);

        await AssertProblemAsync(res, HttpStatusCode.ServiceUnavailable, "Key registration isn't available right now.");
        Assert.Equal(HttpStatusCode.NotFound, others.StatusCode);
        Assert.Null(await StoredKeyAsync(user.Id));
    }

    // --- Deleting the key -------------------------------------------------

    [Fact]
    public async Task DeletingYourKeyReturns204RemovesItAndCancelsYourQueuedAndRunningJobsOnly()
    {
        var user = await app.SignInAsync();
        var other = await app.SignInAsync();
        await RegisterAsync(user, NewKey());
        var (mine, running) = await AddJobsAsync(user.Id);
        var (theirs, _) = await AddJobsAsync(other.Id);

        using var res = await user.Client.DeleteAsync(KeyPath(user.Id), Ct);

        Assert.Equal(HttpStatusCode.NoContent, res.StatusCode);
        Assert.Null(await StoredKeyAsync(user.Id));
        await using var ctx = app.NewContext();
        var statuses = await ctx.GenerationJobs.ToDictionaryAsync(j => j.Id, j => j.Status, Ct);
        Assert.Equal(JobStatus.Cancelled, statuses[mine]);
        Assert.Equal(JobStatus.Cancelled, statuses[running]);
        Assert.Equal(JobStatus.Queued, statuses[theirs]);
        // The parent of a cancelled job says why, and offers retry.
        var parent = await ctx.GenerationJobs.Where(j => j.Id == mine).Select(j => j.ParentNodeId).SingleAsync(Ct);
        var node = await ctx.Nodes.SingleAsync(n => n.Id == parent, Ct);
        Assert.Equal((NodeStatus.Error, GenerationMessages.KeyDeleted), (node.Status, node.Error));

        // Deleting again, with no key left, still succeeds.
        using var again = await user.Client.DeleteAsync(KeyPath(user.Id), Ct);
        Assert.Equal(HttpStatusCode.NoContent, again.StatusCode);
    }

    [Fact]
    public async Task DeletingAnotherAccountsKeyGets404AndKeepsIt()
    {
        var owner = await app.SignInAsync();
        var intruder = await app.SignInAsync();
        await RegisterAsync(owner, NewKey());
        var (job, _) = await AddJobsAsync(owner.Id);

        using var res = await intruder.Client.DeleteAsync(KeyPath(owner.Id), Ct);

        Assert.Equal(HttpStatusCode.NotFound, res.StatusCode);
        Assert.NotNull(await StoredKeyAsync(owner.Id));
        await using var ctx = app.NewContext();
        Assert.Equal(JobStatus.Queued, await ctx.GenerationJobs.Where(j => j.Id == job).Select(j => j.Status).SingleAsync(Ct));
    }

    /// <summary>A tree for the user with one queued and one running generation job; returns their IDs.</summary>
    private async Task<(Guid Queued, Guid Running)> AddJobsAsync(Guid user)
    {
        await using var ctx = app.NewContext();
        var now = DateTimeOffset.UtcNow;
        var tree = new Tree { Id = Guid.NewGuid(), UserId = user, Title = "Jobs", Breadth = 2, Depth = 2, CreatedAt = now, UpdatedAt = now };
        var seed = new Node { Id = Guid.NewGuid(), TreeId = tree.Id, Title = "Seed", Origin = NodeOrigin.Custom, Status = NodeStatus.Generating, CreatedAt = now };
        var queued = new GenerationJob { Id = Guid.NewGuid(), TreeId = tree.Id, ParentNodeId = seed.Id, ParentVersion = 1, Status = JobStatus.Queued, CreatedAt = now };
        var running = new GenerationJob { Id = Guid.NewGuid(), TreeId = tree.Id, ParentNodeId = seed.Id, ParentVersion = 1, Status = JobStatus.Running, CreatedAt = now };
        ctx.Trees.Add(tree);
        ctx.Nodes.Add(seed);
        ctx.GenerationJobs.AddRange(queued, running);
        await ctx.SaveChangesAsync(Ct);
        return (queued.Id, running.Id);
    }
}
