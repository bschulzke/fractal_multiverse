using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using FractalMultiverse.Api.Domain;
using FractalMultiverse.Api.Generation;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace FractalMultiverse.Tests;

/// <summary>The generation routes through the whole app (tests/acceptance/README.md, "Generation"). The worker is off.</summary>
public class GenerationEndpointsTests(AppHost app) : IClassFixture<AppHost>
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static Uri U(string path) => new(path, UriKind.Relative);

    private async Task<SignedInUser> ActivatedUserAsync()
    {
        var user = await app.SignInAsync();
        await using var ctx = app.NewContext();
        ctx.ApiKeys.Add(new ApiKey { UserId = user.Id, KeyHash = RandomNumberGenerator.GetBytes(32), EncryptedKey = "fixture", KeyHint = "ABCD", ValidatedAt = DateTimeOffset.UtcNow });
        await ctx.SaveChangesAsync(Ct);
        return user;
    }

    private static async Task<(Guid Tree, Guid Seed)> CreateTreeAsync(SignedInUser user, string mode = "full", int breadth = 2, int depth = 2)
    {
        var json = $$"""
            {"title":"Fixture tree","seed":"A synthetic seed event.","breadth":{{breadth}},"depth":{{depth}},"tone":40,
             "timeMode":"fixed","timeStep":2.5,"generationMode":"{{mode}}","model":"haiku"}
            """;
        using var res = await user.Client.PostAsync(U("/api/trees"), Http.Json(json), Ct);
        Assert.Equal(HttpStatusCode.Created, res.StatusCode);
        var tree = await Http.BodyAsync(res);
        return (tree.GetProperty("id").GetGuid(), tree.GetProperty("nodes")[0].GetProperty("id").GetGuid());
    }

    private static Task<HttpResponseMessage> PostAsync(SignedInUser user, string path, string? json = "{}") =>
        user.Client.PostAsync(U(path), json is null ? null : Http.Json(json), Ct);

    private async Task SetStatusAsync(Guid node, NodeStatus status, string? error = null)
    {
        await using var ctx = app.NewContext();
        await ctx.Nodes.Where(n => n.Id == node).ExecuteUpdateAsync(s => s.SetProperty(n => n.Status, status).SetProperty(n => n.Error, error), Ct);
    }

    [Fact]
    public async Task StartingAnswers202WithTheProjectionAndQueuesTheJob()
    {
        var user = await ActivatedUserAsync();
        var (tree, seed) = await CreateTreeAsync(user, breadth: 3, depth: 2);
        using var res = await PostAsync(user, $"/api/trees/{tree}/generate", """{"idempotencyKey":"k1"}""");
        Assert.Equal(HttpStatusCode.Accepted, res.StatusCode);
        Assert.Equal("""{"projectedNodes":12,"projectedCalls":4}""", await res.Content.ReadAsStringAsync(Ct));
        await using var ctx = app.NewContext();
        Assert.Equal(seed, (await ctx.GenerationJobs.SingleAsync(j => j.TreeId == tree, Ct)).ParentNodeId);

        // The same key again: the same answer.
        using var again = await PostAsync(user, $"/api/trees/{tree}/generate", """{"idempotencyKey":"k1"}""");
        Assert.Equal(HttpStatusCode.Accepted, again.StatusCode);
        Assert.Equal("""{"projectedNodes":12,"projectedCalls":4}""", await again.Content.ReadAsStringAsync(Ct));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("text/plain")]
    public async Task AStartWithoutAJsonBodyIsAStartWithoutAKey(string? contentType)
    {
        var user = await ActivatedUserAsync();
        var (tree, _) = await CreateTreeAsync(user);
        using var content = contentType is null ? null : new StringContent("hello", Encoding.UTF8, contentType);
        using var res = await user.Client.PostAsync(U($"/api/trees/{tree}/generate"), content, Ct);
        Assert.Equal(HttpStatusCode.Accepted, res.StatusCode);
    }

    [Theory]
    [InlineData("{not json", "Send the request as a JSON object.")]
    [InlineData("[]", "Send the request as a JSON object.")]
    [InlineData("""{"idempotencyKey":7}""", "idempotencyKey must be a string of 1 to 100 characters.")]
    public async Task ABadStartBodyGets400AndStartsNothing(string json, string title)
    {
        var user = await ActivatedUserAsync();
        var (tree, _) = await CreateTreeAsync(user);
        using var res = await PostAsync(user, $"/api/trees/{tree}/generate", json);
        Assert.Equal(HttpStatusCode.BadRequest, res.StatusCode);
        Assert.Equal(title, (await Http.BodyAsync(res)).GetProperty("title").GetString());
        await using var ctx = app.NewContext();
        Assert.False(await ctx.GenerationJobs.AnyAsync(j => j.TreeId == tree, Ct));
    }

    [Fact]
    public async Task ARefusedStartGets409WithTheMessageAsError()
    {
        var user = await ActivatedUserAsync();
        var (tree, _) = await CreateTreeAsync(user);
        (await PostAsync(user, $"/api/trees/{tree}/generate")).Dispose();
        using var res = await PostAsync(user, $"/api/trees/{tree}/generate");
        Assert.Equal(HttpStatusCode.Conflict, res.StatusCode);
        var body = await Http.BodyAsync(res);
        Assert.Equal(GenerationService.AlreadyGenerating, body.GetProperty("error").GetString());
        Assert.Equal(GenerationService.AlreadyGenerating, body.GetProperty("title").GetString());
    }

    [Fact]
    public async Task AStartOverTheQuotaGets409WithBothNumbers()
    {
        var user = await ActivatedUserAsync();
        var (tree, _) = await CreateTreeAsync(user, breadth: 3, depth: 2);
        await using (var ctx = app.NewContext())
        {
            await ctx.Users.Where(u => u.Id == user.Id).ExecuteUpdateAsync(s => s.SetProperty(u => u.NodeCount, Limits.NodesPerUser - 5), Ct);
        }
        using var res = await PostAsync(user, $"/api/trees/{tree}/generate");
        Assert.Equal(HttpStatusCode.Conflict, res.StatusCode);
        var body = await Http.BodyAsync(res);
        Assert.Equal((12, 5), (body.GetProperty("requested").GetInt32(), body.GetProperty("remaining").GetInt32()));
        Assert.Equal(NodeQuota.RefusalMessage(12, 5), body.GetProperty("error").GetString());
        Assert.Equal("Node limit reached", body.GetProperty("title").GetString());
    }

    [Fact]
    public async Task WithoutAKeyGeneratingGets403()
    {
        var user = await ActivatedUserAsync();
        var (tree, seed) = await CreateTreeAsync(user, mode: "lazy");
        await using (var ctx = app.NewContext())
        {
            await ctx.ApiKeys.Where(k => k.UserId == user.Id).ExecuteDeleteAsync(Ct);
        }
        foreach (var path in new[] { $"/api/trees/{tree}/generate", $"/api/trees/{tree}/nodes/{seed}/expand", $"/api/trees/{tree}/nodes/{seed}/retry" })
        {
            using var res = await PostAsync(user, path);
            Assert.Equal(HttpStatusCode.Forbidden, res.StatusCode);
            Assert.Equal("Add your Anthropic API key in settings before generating.", (await Http.BodyAsync(res)).GetProperty("title").GetString());
        }
    }

    [Fact]
    public async Task AnotherUsersTreeGets404OnEveryGenerationRoute()
    {
        var owner = await ActivatedUserAsync();
        var other = await ActivatedUserAsync();
        var (tree, seed) = await CreateTreeAsync(owner, mode: "lazy");
        foreach (var path in new[] { $"/api/trees/{tree}/generate", $"/api/trees/{tree}/nodes/{seed}/expand", $"/api/trees/{tree}/nodes/{seed}/retry" })
        {
            using var res = await PostAsync(other, path);
            Assert.Equal(HttpStatusCode.NotFound, res.StatusCode);
        }
        using var events = await other.Client.GetAsync(U($"/api/trees/{tree}/events"), Ct);
        Assert.Equal(HttpStatusCode.NotFound, events.StatusCode);
    }

    [Theory]
    [InlineData("POST", "/api/trees/00000000-0000-0000-0000-000000000001/generate")]
    [InlineData("POST", "/api/trees/00000000-0000-0000-0000-000000000001/nodes/00000000-0000-0000-0000-000000000002/expand")]
    [InlineData("POST", "/api/trees/00000000-0000-0000-0000-000000000001/nodes/00000000-0000-0000-0000-000000000002/retry")]
    [InlineData("GET", "/api/trees/00000000-0000-0000-0000-000000000001/events")]
    public async Task ASignedOutCallerGets401(string method, string path)
    {
        using var client = app.Anonymous();
        using var res = await client.SendAsync(new HttpRequestMessage(new HttpMethod(method), U(path)), Ct);
        Assert.Equal(HttpStatusCode.Unauthorized, res.StatusCode);
    }

    [Fact]
    public async Task ExpandingAndRetryingAnswerWithTheirProjectionsAndRefusals()
    {
        var user = await ActivatedUserAsync();
        var (lazy, lazySeed) = await CreateTreeAsync(user, mode: "lazy", breadth: 3, depth: 1);
        using (var expand = await PostAsync(user, $"/api/trees/{lazy}/nodes/{lazySeed}/expand"))
        {
            Assert.Equal(HttpStatusCode.Accepted, expand.StatusCode);
            Assert.Equal("""{"projectedNodes":3,"projectedCalls":1}""", await expand.Content.ReadAsStringAsync(Ct));
        }
        using (var twice = await PostAsync(user, $"/api/trees/{lazy}/nodes/{lazySeed}/expand"))
        {
            Assert.Equal(HttpStatusCode.Conflict, twice.StatusCode);
            Assert.Equal(GenerationService.NotReady, (await Http.BodyAsync(twice)).GetProperty("error").GetString());
        }

        var (full, fullSeed) = await CreateTreeAsync(user, breadth: 2, depth: 1);
        using (var inFull = await PostAsync(user, $"/api/trees/{full}/nodes/{fullSeed}/expand"))
        {
            Assert.Equal(HttpStatusCode.Conflict, inFull.StatusCode);
        }
        using (var notFailed = await PostAsync(user, $"/api/trees/{full}/nodes/{fullSeed}/retry"))
        {
            Assert.Equal(HttpStatusCode.Conflict, notFailed.StatusCode);
            Assert.Equal(GenerationService.NotFailed, (await Http.BodyAsync(notFailed)).GetProperty("error").GetString());
        }
        await SetStatusAsync(fullSeed, NodeStatus.Error, "failed");
        using (var retry = await PostAsync(user, $"/api/trees/{full}/nodes/{fullSeed}/retry"))
        {
            Assert.Equal(HttpStatusCode.Accepted, retry.StatusCode);
            Assert.Equal("""{"projectedNodes":2,"projectedCalls":1}""", await retry.Content.ReadAsStringAsync(Ct));
        }
    }

    [Fact]
    public async Task ExpandingANodeAtTheTreesDepthGets400()
    {
        var user = await ActivatedUserAsync();
        var (tree, seed) = await CreateTreeAsync(user, mode: "lazy", breadth: 1, depth: 1);
        using var child = await user.Client.PostAsync(U($"/api/trees/{tree}/nodes/{seed}/children"), Http.Json("""{"title":"Leaf"}"""), Ct);
        var leaf = (await Http.BodyAsync(child)).GetProperty("id").GetGuid();
        using var res = await PostAsync(user, $"/api/trees/{tree}/nodes/{leaf}/expand");
        Assert.Equal(HttpStatusCode.BadRequest, res.StatusCode);
        Assert.Equal("This node is already at the tree's depth of 1, so it can't have children.", (await Http.BodyAsync(res)).GetProperty("title").GetString());
    }

    [Fact]
    public async Task ATreeShowsAFailedNodesMessageAndNoneForOtherNodes()
    {
        var user = await ActivatedUserAsync();
        var (tree, seed) = await CreateTreeAsync(user);
        using var child = await user.Client.PostAsync(U($"/api/trees/{tree}/nodes/{seed}/children"), Http.Json("""{"title":"Kept"}"""), Ct);
        var kept = (await Http.BodyAsync(child)).GetProperty("id").GetGuid();
        await SetStatusAsync(seed, NodeStatus.Error, "Shown to the user.");
        await using (var ctx = app.NewContext())
        {
            // A message left on a node that is no longer in error isn't shown.
            await ctx.Nodes.Where(n => n.Id == kept).ExecuteUpdateAsync(s => s.SetProperty(n => n.Error, "old"), Ct);
        }
        using var res = await user.Client.GetAsync(U($"/api/trees/{tree}"), Ct);
        var nodes = (await Http.BodyAsync(res)).GetProperty("nodes").EnumerateArray().ToDictionary(n => n.GetProperty("id").GetGuid());
        Assert.Equal(("error", "Shown to the user."), (nodes[seed].GetProperty("status").GetString(), nodes[seed].GetProperty("error").GetString()));
        Assert.Equal(JsonValueKind.Null, nodes[kept].GetProperty("error").ValueKind);
    }

    // --- Server-sent events -------------------------------------------------

    /// <summary>Reads the stream until <paramref name="until"/> appears in what has arrived, or the timeout passes.</summary>
    private static async Task<string> ReadUntilAsync(Stream stream, string until, TimeSpan timeout)
    {
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(Ct);
        cts.CancelAfter(timeout);
        var text = new StringBuilder();
        var buffer = new byte[4096];
        try
        {
            while (!text.ToString().Contains(until, StringComparison.Ordinal))
            {
                var n = await stream.ReadAsync(buffer, cts.Token);
                if (n == 0)
                {
                    break;
                }
                text.Append(Encoding.UTF8.GetString(buffer, 0, n));
            }
        }
        catch (OperationCanceledException) when (!Ct.IsCancellationRequested)
        {
            // Timed out: return what arrived.
        }
        return text.ToString();
    }

    [Fact]
    public async Task TheEventStreamSendsEachChangedNodeOfTheTreeAsTheTreeShowsIt()
    {
        var user = await ActivatedUserAsync();
        var (tree, seed) = await CreateTreeAsync(user);
        var (other, otherSeed) = await CreateTreeAsync(user);
        using var request = new HttpRequestMessage(HttpMethod.Get, U($"/api/trees/{tree}/events"));
        using var res = await user.Client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, Ct);
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        Assert.Equal("text/event-stream", res.Content.Headers.ContentType!.MediaType);
        Assert.Contains("no-transform", res.Headers.CacheControl!.ToString(), StringComparison.Ordinal);
        Assert.True(res.Headers.CacheControl.NoCache);
        Assert.Equal("no", res.Headers.GetValues("X-Accel-Buffering").Single());
        await using var stream = await res.Content.ReadAsStreamAsync(Ct);
        Assert.StartsWith(": connected\n\n", await ReadUntilAsync(stream, "\n\n", TimeSpan.FromSeconds(10)), StringComparison.Ordinal);

        // A change to another tree, then to this one.
        await NotifyAsync(other, otherSeed);
        await NotifyAsync(tree, Guid.NewGuid()); // a node that doesn't exist is skipped
        await SetStatusAsync(seed, NodeStatus.Error, "Shown to the user.");
        await NotifyAsync(tree, seed);

        var text = await ReadUntilAsync(stream, "}\n\n", TimeSpan.FromSeconds(15));
        Assert.StartsWith("event: node\ndata: {", text, StringComparison.Ordinal);
        var data = JsonSerializer.Deserialize<JsonElement>(text["event: node\ndata: ".Length..].TrimEnd('\n'));
        Assert.Equal(seed, data.GetProperty("id").GetGuid());
        Assert.Equal(("error", "Shown to the user.", 0), (data.GetProperty("status").GetString(), data.GetProperty("error").GetString(), data.GetProperty("depth").GetInt32()));
        Assert.DoesNotContain(otherSeed.ToString(), text, StringComparison.Ordinal);
    }

    private async Task NotifyAsync(Guid tree, Guid node)
    {
        await using var ctx = app.NewContext();
        await TreeEvents.NotifyAsync(ctx, tree, [node], Ct);
    }

    [Fact]
    public async Task ClosingTheStreamUnsubscribesIt()
    {
        var user = await ActivatedUserAsync();
        var (tree, _) = await CreateTreeAsync(user);
        var hub = app.Factory.Services.GetRequiredService<TreeEventHub>();
        using (var request = new HttpRequestMessage(HttpMethod.Get, U($"/api/trees/{tree}/events")))
        using (var res = await user.Client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, Ct))
        {
            await using var stream = await res.Content.ReadAsStreamAsync(Ct);
            await ReadUntilAsync(stream, "\n\n", TimeSpan.FromSeconds(10));
            Assert.Equal(1, hub.Count(tree));
        }
        var deadline = DateTimeOffset.UtcNow.AddSeconds(10);
        while (hub.Count(tree) > 0 && DateTimeOffset.UtcNow < deadline)
        {
            await Task.Delay(50, Ct);
        }
        Assert.Equal(0, hub.Count(tree));
    }

    [Fact]
    public void ResponsesNeedAResult() =>
        Assert.Throws<ArgumentNullException>(() => FractalMultiverse.Api.Endpoints.GenerationEndpoints.Respond(null!));
}
