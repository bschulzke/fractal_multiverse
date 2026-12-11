using System.Net;
using System.Security.Cryptography;
using System.Text;
using FractalMultiverse.Api.Domain;
using Microsoft.EntityFrameworkCore;

namespace FractalMultiverse.Tests;

/// <summary>The editing routes through the whole app (tests/acceptance/README.md, "Editing and regeneration"). The worker is off.</summary>
public class EditingEndpointsTests(AppHost app) : IClassFixture<AppHost>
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

    /// <summary>A breadth-2, depth-2 tree whose seed has two generated children. Returns the tree, the seed and the first child.</summary>
    private async Task<(Guid Tree, Guid Seed, Guid Child)> TreeAsync(SignedInUser user)
    {
        const string json = """
            {"title":"Fixture tree","seed":"A synthetic seed event.","breadth":2,"depth":2,"tone":40,
             "timeMode":"fixed","timeStep":2.5,"generationMode":"full","model":"haiku"}
            """;
        using var res = await user.Client.PostAsync(U("/api/trees"), Http.Json(json), Ct);
        Assert.Equal(HttpStatusCode.Created, res.StatusCode);
        var tree = await Http.BodyAsync(res);
        var (treeId, seed) = (tree.GetProperty("id").GetGuid(), tree.GetProperty("nodes")[0].GetProperty("id").GetGuid());
        await using var ctx = app.NewContext();
        var children = Enumerable.Range(0, 2).Select(i => new Node
        {
            Id = Guid.NewGuid(), TreeId = treeId, ParentId = seed, Title = $"Child {i}", Summary = "S", TimeLabel = "T",
            Divergence = "D", Origin = NodeOrigin.Generated, Status = NodeStatus.Ready, SortOrder = i, Version = 1,
            CreatedAt = DateTimeOffset.UtcNow,
        }).ToList();
        ctx.Nodes.AddRange(children);
        await ctx.Users.Where(u => u.Id == user.Id).ExecuteUpdateAsync(s => s.SetProperty(u => u.NodeCount, u => u.NodeCount + 2), Ct);
        await ctx.SaveChangesAsync(Ct);
        return (treeId, seed, children[0].Id);
    }

    private static async Task<(HttpStatusCode Status, string Body)> SendAsync(SignedInUser user, HttpMethod method, string path, string? json = null)
    {
        using var request = new HttpRequestMessage(method, U(path)) { Content = json is null ? null : Http.Json(json) };
        using var res = await user.Client.SendAsync(request, Ct);
        return (res.StatusCode, await res.Content.ReadAsStringAsync(Ct));
    }

    [Fact]
    public async Task ThePreviewAnswersTheSizeAndAnEditAnswers202WithTheSizeAndTheNode()
    {
        var user = await ActivatedUserAsync();
        var (tree, seed, _) = await TreeAsync(user);
        var path = $"/api/trees/{tree}/nodes/{seed}";

        Assert.Equal((HttpStatusCode.OK, """{"projectedNodes":6,"projectedCalls":3,"removedNodes":2}"""), await SendAsync(user, HttpMethod.Get, path + "/regeneration"));
        Assert.Equal(HttpStatusCode.NotFound, (await SendAsync(user, HttpMethod.Get, $"/api/trees/{tree}/nodes/{Guid.NewGuid()}/regeneration")).Status);

        var (status, body) = await SendAsync(user, HttpMethod.Patch, path, """{"version":1,"summary":"A new seed."}""");
        Assert.Equal(HttpStatusCode.Accepted, status);
        Assert.StartsWith("""{"projectedNodes":6,"projectedCalls":3,"removedNodes":2,"node":{""", body, StringComparison.Ordinal);
        Assert.Contains("\"summary\":\"A new seed.\"", body, StringComparison.Ordinal);
        Assert.Contains("\"stale\":false", body, StringComparison.Ordinal);

        Assert.Equal(HttpStatusCode.Conflict, (await SendAsync(user, HttpMethod.Patch, path, """{"version":1,"summary":"Again."}""")).Status);
    }

    [Theory]
    [InlineData("{not json", "Send the request as a JSON object.")]
    [InlineData("""{"version":2}""", "Change at least one of")]
    public async Task ABadEditAnswers400(string json, string message)
    {
        var user = await ActivatedUserAsync();
        var (tree, seed, _) = await TreeAsync(user);
        var (status, body) = await SendAsync(user, HttpMethod.Patch, $"/api/trees/{tree}/nodes/{seed}", json);
        Assert.Equal(HttpStatusCode.BadRequest, status);
        Assert.Contains(message, body, StringComparison.Ordinal);
    }

    [Fact]
    public async Task AnEditWithoutABodyAnswers400()
    {
        var user = await ActivatedUserAsync();
        var (tree, seed, _) = await TreeAsync(user);
        using var content = new StringContent("hello", Encoding.UTF8, "text/plain");
        using var res = await user.Client.PatchAsync(U($"/api/trees/{tree}/nodes/{seed}"), content, Ct);
        Assert.Equal(HttpStatusCode.BadRequest, res.StatusCode);
    }

    [Fact]
    public async Task RerollPinUnpinAndKeepAnswerWithTheNode()
    {
        var user = await ActivatedUserAsync();
        var (tree, seed, child) = await TreeAsync(user);
        var node = $"/api/trees/{tree}/nodes/{child}";

        var pinned = await SendAsync(user, HttpMethod.Put, node + "/pin");
        Assert.Equal(HttpStatusCode.OK, pinned.Status);
        Assert.Contains("\"pinned\":true", pinned.Body, StringComparison.Ordinal);
        var unpinned = await SendAsync(user, HttpMethod.Delete, node + "/pin");
        Assert.Equal(HttpStatusCode.OK, unpinned.Status);
        Assert.Contains("\"pinned\":false", unpinned.Body, StringComparison.Ordinal);
        Assert.Equal(HttpStatusCode.BadRequest, (await SendAsync(user, HttpMethod.Put, $"/api/trees/{tree}/nodes/{seed}/pin")).Status);

        Assert.Equal(HttpStatusCode.Conflict, (await SendAsync(user, HttpMethod.Post, node + "/keep")).Status);
        await using (var ctx = app.NewContext())
        {
            await ctx.Nodes.Where(n => n.Id == child).ExecuteUpdateAsync(s => s.SetProperty(n => n.Stale, true), Ct);
        }
        var kept = await SendAsync(user, HttpMethod.Post, node + "/keep");
        Assert.Equal(HttpStatusCode.OK, kept.Status);
        Assert.Contains("\"stale\":false", kept.Body, StringComparison.Ordinal);

        Assert.Equal(HttpStatusCode.Conflict, (await SendAsync(user, HttpMethod.Post, node + "/reroll")).Status);
        var reroll = await SendAsync(user, HttpMethod.Post, $"/api/trees/{tree}/nodes/{seed}/reroll");
        Assert.Equal(HttpStatusCode.Accepted, reroll.Status);
        Assert.StartsWith("""{"projectedNodes":6,"projectedCalls":3,"removedNodes":2,"node":{""", reroll.Body, StringComparison.Ordinal);
    }

    [Fact]
    public async Task AnotherUserGets404OnEveryRoute()
    {
        var owner = await ActivatedUserAsync();
        var (tree, seed, _) = await TreeAsync(owner);
        var other = await ActivatedUserAsync();
        var node = $"/api/trees/{tree}/nodes/{seed}";
        foreach (var (method, path, json) in new[]
        {
            (HttpMethod.Patch, node, """{"version":1,"title":"Mine"}"""),
            (HttpMethod.Get, node + "/regeneration", null),
            (HttpMethod.Post, node + "/reroll", null),
            (HttpMethod.Put, node + "/pin", null),
            (HttpMethod.Delete, node + "/pin", null),
            (HttpMethod.Post, node + "/keep", null),
        })
        {
            Assert.Equal(HttpStatusCode.NotFound, (await SendAsync(other, method, path, json)).Status);
        }
    }
}
