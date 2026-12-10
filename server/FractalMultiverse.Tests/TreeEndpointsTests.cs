using System.Net;
using System.Security.Cryptography;
using System.Text.Json;
using FractalMultiverse.Api.Domain;
using Microsoft.EntityFrameworkCore;

namespace FractalMultiverse.Tests;

/// <summary>
/// The /api/trees routes over HTTP, against the running app and its database: who may call each one,
/// every validation refusal with its status and message, and what a successful call returns and stores.
/// Another user's tree or node must look exactly like one that doesn't exist, and change nothing.
/// </summary>
public class TreeEndpointsTests(AppHost app) : IClassFixture<AppHost>
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private const string ValidTree = """
        {"title":"  Fixture tree  ","seed":"A synthetic seed event.","breadth":3,"depth":2,"tone":40,
         "timeMode":"fixed","timeStep":2.5,"generationMode":"lazy","model":"haiku"}
        """;

    private static Uri U(string path) => new(path, UriKind.Relative);

    /// <summary>A signed-in user whose account has a key, so it may create trees and nodes.</summary>
    private async Task<SignedInUser> ActivatedUserAsync()
    {
        var user = await app.SignInAsync();
        await using var ctx = app.NewContext();
        ctx.ApiKeys.Add(new ApiKey { UserId = user.Id, KeyHash = RandomNumberGenerator.GetBytes(32), EncryptedKey = "fixture", KeyHint = "ABCD", ValidatedAt = DateTimeOffset.UtcNow });
        await ctx.SaveChangesAsync(Ct);
        return user;
    }

    private static async Task<JsonElement> CreateTreeAsync(SignedInUser user, string json = ValidTree)
    {
        using var res = await user.Client.PostAsync(U("/api/trees"), Http.Json(json), Ct);
        Assert.Equal(HttpStatusCode.Created, res.StatusCode);
        return await Http.BodyAsync(res);
    }

    private static Guid IdOf(JsonElement e) => e.GetProperty("id").GetGuid();

    private static Guid SeedOf(JsonElement tree) => IdOf(tree.GetProperty("nodes")[0]);

    private static async Task<JsonElement> AddChildAsync(SignedInUser user, Guid tree, Guid parent, string json = """{"title":"Child"}""")
    {
        using var res = await user.Client.PostAsync(U($"/api/trees/{tree}/nodes/{parent}/children"), Http.Json(json), Ct);
        Assert.Equal(HttpStatusCode.Created, res.StatusCode);
        return await Http.BodyAsync(res);
    }

    private async Task<int> NodeCountAsync(Guid user)
    {
        await using var ctx = app.NewContext();
        return await ctx.Users.Where(u => u.Id == user).Select(u => u.NodeCount).SingleAsync(Ct);
    }

    private async Task<Tree?> StoredTreeAsync(Guid tree)
    {
        await using var ctx = app.NewContext();
        return await ctx.Trees.AsNoTracking().SingleOrDefaultAsync(t => t.Id == tree, Ct);
    }

    private async Task<int> StoredNodesAsync(Guid tree)
    {
        await using var ctx = app.NewContext();
        return await ctx.Nodes.CountAsync(n => n.TreeId == tree, Ct);
    }

    private static async Task AssertProblemAsync(HttpResponseMessage res, HttpStatusCode status, string title)
    {
        Assert.Equal(status, res.StatusCode);
        Assert.Equal((status, title), await Http.ProblemAsync(res));
    }

    // --- Signed out -------------------------------------------------------

    public static TheoryData<string, string> EveryRoute() => new()
    {
        { "GET", "/api/trees" },
        { "POST", "/api/trees" },
        { "GET", $"/api/trees/{Guid.NewGuid()}" },
        { "PATCH", $"/api/trees/{Guid.NewGuid()}" },
        { "DELETE", $"/api/trees/{Guid.NewGuid()}" },
        { "GET", $"/api/trees/{Guid.NewGuid()}/export" },
        { "POST", $"/api/trees/{Guid.NewGuid()}/nodes/{Guid.NewGuid()}/children" },
        { "DELETE", $"/api/trees/{Guid.NewGuid()}/nodes/{Guid.NewGuid()}" },
    };

    [Theory]
    [MemberData(nameof(EveryRoute))]
    public async Task ASignedOutCallerGets401FromEveryTreeRouteInsteadOfARedirect(string method, string path)
    {
        using var browser = app.Anonymous();
        using var request = new HttpRequestMessage(new HttpMethod(method), U(path));
        if (method is "POST" or "PATCH")
        {
            request.Content = Http.Json(ValidTree);
        }
        using var res = await browser.SendAsync(request, Ct);
        Assert.Equal(HttpStatusCode.Unauthorized, res.StatusCode);
        Assert.Null(res.Headers.Location);
    }

    [Fact]
    public async Task ASignedOutPostCreatesNoTree()
    {
        await using (var before = app.NewContext())
        {
            var count = await before.Trees.CountAsync(Ct);
            using var browser = app.Anonymous();
            using var res = await browser.PostAsync(U("/api/trees"), Http.Json(ValidTree), Ct);
            Assert.Equal(HttpStatusCode.Unauthorized, res.StatusCode);
            await using var after = app.NewContext();
            Assert.Equal(count, await after.Trees.CountAsync(Ct));
        }
    }

    // --- Listing ----------------------------------------------------------

    [Fact]
    public async Task TheTreeListShowsOnlyTheCallersTreesMostRecentlyChangedFirst()
    {
        var user = await ActivatedUserAsync();
        var other = await ActivatedUserAsync();
        var older = await CreateTreeAsync(user, ValidTree.Replace("Fixture tree", "Older", StringComparison.Ordinal));
        var newer = await CreateTreeAsync(user, ValidTree.Replace("Fixture tree", "Newer", StringComparison.Ordinal));
        await CreateTreeAsync(other);
        // Adding a node touches the older tree, so it moves to the top.
        await AddChildAsync(user, IdOf(older), SeedOf(older));

        using var res = await user.Client.GetAsync(U("/api/trees"), Ct);

        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        var list = (await Http.BodyAsync(res)).EnumerateArray().ToList();
        Assert.Equal([IdOf(older), IdOf(newer)], list.Select(IdOf));
        Assert.Equal(["Older", "Newer"], list.Select(t => t.GetProperty("title").GetString()));
        Assert.All(list, t =>
        {
            Assert.Equal(["id", "title", "createdAt", "updatedAt"], t.EnumerateObject().Select(p => p.Name));
            Assert.True(t.GetProperty("updatedAt").GetDateTimeOffset() >= t.GetProperty("createdAt").GetDateTimeOffset());
        });
    }

    [Fact]
    public async Task ANewUserHasAnEmptyTreeList()
    {
        var user = await app.SignInAsync();
        using var res = await user.Client.GetAsync(U("/api/trees"), Ct);
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        Assert.Equal(0, (await Http.BodyAsync(res)).GetArrayLength());
    }

    // --- Creating ---------------------------------------------------------

    [Fact]
    public async Task CreatingATreeReturns201WithItsLocationSettingsAndSeedAndStoresIt()
    {
        var user = await ActivatedUserAsync();

        using var res = await user.Client.PostAsync(U("/api/trees"), Http.Json(ValidTree), Ct);

        Assert.Equal(HttpStatusCode.Created, res.StatusCode);
        var tree = await Http.BodyAsync(res);
        var id = IdOf(tree);
        Assert.Equal($"/api/trees/{id}", res.Headers.Location?.OriginalString);
        Assert.Equal("Fixture tree", tree.GetProperty("title").GetString());
        Assert.Equal(3, tree.GetProperty("breadth").GetInt32());
        Assert.Equal(2, tree.GetProperty("depth").GetInt32());
        Assert.Equal(40, tree.GetProperty("tone").GetInt32());
        Assert.Equal("fixed", tree.GetProperty("timeMode").GetString());
        Assert.Equal(2.5, tree.GetProperty("timeStep").GetDouble());
        Assert.Equal("lazy", tree.GetProperty("generationMode").GetString());
        Assert.Equal("haiku", tree.GetProperty("model").GetString());
        var seed = Assert.Single(tree.GetProperty("nodes").EnumerateArray());
        Assert.Equal("A synthetic seed event.", seed.GetProperty("summary").GetString());
        Assert.Equal(JsonValueKind.Null, seed.GetProperty("parentId").ValueKind);

        var stored = await StoredTreeAsync(id);
        Assert.NotNull(stored);
        Assert.Equal((user.Id, "Fixture tree"), (stored.UserId, stored.Title));
        Assert.Equal(1, await StoredNodesAsync(id));
        Assert.Equal(1, await NodeCountAsync(user.Id));
    }

    [Fact]
    public async Task ATreeBodyThatIsNotJsonGets400AndCreatesNothing()
    {
        var user = await ActivatedUserAsync();

        using var plain = await user.Client.PostAsync(U("/api/trees"), new StringContent(ValidTree), Ct);
        await AssertProblemAsync(plain, HttpStatusCode.BadRequest, "Send the tree's settings as a JSON object.");
        using var malformed = await user.Client.PostAsync(U("/api/trees"), Http.Json("""{"title":"""), Ct);
        await AssertProblemAsync(malformed, HttpStatusCode.BadRequest, "Send the tree's settings as a JSON object.");
        using var array = await user.Client.PostAsync(U("/api/trees"), Http.Json("[1,2]"), Ct);
        await AssertProblemAsync(array, HttpStatusCode.BadRequest, "Send the tree's settings as a JSON object.");

        Assert.Equal(0, await NodeCountAsync(user.Id));
    }

    [Theory]
    [InlineData("""{"seed":"s","breadth":3,"depth":2,"tone":0,"timeMode":"fixed","timeStep":1,"generationMode":"full"}""", "Title is required.")]
    [InlineData("""{"title":"t","seed":"s","breadth":9,"depth":2,"tone":0,"timeMode":"fixed","timeStep":1,"generationMode":"full"}""", "Breadth must be a whole number from 1 to 5.")]
    [InlineData("""{"title":"t","seed":"s","breadth":3,"depth":2,"tone":0,"timeMode":"adaptive","minJump":5,"maxJump":1,"generationMode":"full"}""", "The minimum jump can't be larger than the maximum jump.")]
    [InlineData("""{"title":"t","seed":"s","breadth":3,"depth":2,"tone":0,"timeMode":"fixed","timeStep":1,"generationMode":"full","model":"gpt"}""", "Model must be one of: haiku, sonnet, opus.")]
    public async Task AnInvalidTreeGets400WithTheReasonAndCreatesNothing(string json, string reason)
    {
        var user = await ActivatedUserAsync();
        using var res = await user.Client.PostAsync(U("/api/trees"), Http.Json(json), Ct);
        await AssertProblemAsync(res, HttpStatusCode.BadRequest, reason);
        Assert.Equal(0, await NodeCountAsync(user.Id));
    }

    [Fact]
    public async Task ATreeBodyOverTheSizeLimitGets400AndOneJustUnderIsAccepted()
    {
        var user = await ActivatedUserAsync();
        var (server, browser) = app.Kestrel(user.Cookie);
        await using var _ = server;
        using var __ = browser;
        static StringContent Padded(int bytes) =>
            Http.Json(ValidTree.Replace("\"lazy\"", $"\"lazy\",\"pad\":\"{new string('x', bytes)}\"", StringComparison.Ordinal));

        using var over = await browser.PostAsync(U("/api/trees"), Padded(65 * 1024), Ct);
        await AssertProblemAsync(over, HttpStatusCode.BadRequest, "Send the tree's settings as a JSON object.");
        Assert.Equal(0, await NodeCountAsync(user.Id));

        using var under = await browser.PostAsync(U("/api/trees"), Padded(63 * 1024), Ct);
        Assert.Equal(HttpStatusCode.Created, under.StatusCode);
    }

    [Fact]
    public async Task AUserWithoutAKeyGets403WhenCreatingATreeAndNothingIsStored()
    {
        var user = await app.SignInAsync();
        using var res = await user.Client.PostAsync(U("/api/trees"), Http.Json(ValidTree), Ct);
        await AssertProblemAsync(res, HttpStatusCode.Forbidden, "Add your Anthropic API key in settings before creating trees or nodes.");
        Assert.Equal(0, await NodeCountAsync(user.Id));
    }

    [Fact]
    public async Task AUserAtTheNodeLimitGets409WithTheNumbersWhenCreatingATree()
    {
        var user = await ActivatedUserAsync();
        await using (var ctx = app.NewContext())
        {
            await ctx.Users.Where(u => u.Id == user.Id).ExecuteUpdateAsync(s => s.SetProperty(u => u.NodeCount, Limits.NodesPerUser), Ct);
        }

        using var res = await user.Client.PostAsync(U("/api/trees"), Http.Json(ValidTree), Ct);

        await AssertProblemAsync(res, HttpStatusCode.Conflict, "Node limit reached");
        var body = await Http.BodyAsync(res);
        Assert.Equal("This needs 1 node, but your account has 0 of its 5,000 nodes left. Delete some nodes or trees to make room.", body.GetProperty("error").GetString());
        Assert.Equal(1, body.GetProperty("requested").GetInt32());
        Assert.Equal(0, body.GetProperty("remaining").GetInt32());
        Assert.Equal(Limits.NodesPerUser, await NodeCountAsync(user.Id));
        await using var check = app.NewContext();
        Assert.False(await check.Trees.AnyAsync(t => t.UserId == user.Id, Ct));
    }

    // --- Reading and exporting --------------------------------------------

    [Fact]
    public async Task ReadingYourTreeReturnsItWithItsNodesInOrder()
    {
        var user = await ActivatedUserAsync();
        var tree = await CreateTreeAsync(user);
        var child = await AddChildAsync(user, IdOf(tree), SeedOf(tree), """{"title":"First child"}""");

        using var res = await user.Client.GetAsync(U($"/api/trees/{IdOf(tree)}"), Ct);

        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        var body = await Http.BodyAsync(res);
        Assert.Equal(IdOf(tree), IdOf(body));
        Assert.Equal([SeedOf(tree), IdOf(child)], body.GetProperty("nodes").EnumerateArray().Select(IdOf));
    }

    [Fact]
    public async Task ATreeListsItsNodesByDepthThenInTheOrderTheyWereAdded()
    {
        var user = await ActivatedUserAsync();
        var tree = await CreateTreeAsync(user, ValidTree.Replace("\"depth\":2", "\"depth\":3", StringComparison.Ordinal));
        var first = await AddChildAsync(user, IdOf(tree), SeedOf(tree), """{"title":"First"}""");
        var second = await AddChildAsync(user, IdOf(tree), SeedOf(tree), """{"title":"Second"}""");
        var grandchild = await AddChildAsync(user, IdOf(tree), IdOf(second), """{"title":"Grandchild"}""");
        var third = await AddChildAsync(user, IdOf(tree), SeedOf(tree), """{"title":"Third"}""");

        using var res = await user.Client.GetAsync(U($"/api/trees/{IdOf(tree)}"), Ct);

        var nodes = (await Http.BodyAsync(res)).GetProperty("nodes").EnumerateArray().ToList();
        Assert.Equal([SeedOf(tree), IdOf(first), IdOf(second), IdOf(third), IdOf(grandchild)], nodes.Select(IdOf));
        Assert.Equal([0, 1, 1, 1, 2], nodes.Select(n => n.GetProperty("depth").GetInt32()));
        Assert.Equal([0, 0, 1, 2, 0], nodes.Select(n => n.GetProperty("sortOrder").GetInt32()));
        Assert.Equal(2, grandchild.GetProperty("depth").GetInt32());
        Assert.All(nodes, n => Assert.False(n.GetProperty("pinned").GetBoolean()));
        var seed = nodes[0];
        Assert.Equal(("", "", 0.0), (seed.GetProperty("timeLabel").GetString(), seed.GetProperty("divergence").GetString(), seed.GetProperty("timeOffset").GetDouble()));
    }

    [Fact]
    public async Task ANodeWithoutATimeOffsetTakesItsParentsAndBlankTextFields()
    {
        var user = await ActivatedUserAsync();
        var tree = await CreateTreeAsync(user);
        var parent = await AddChildAsync(user, IdOf(tree), SeedOf(tree), """{"title":"Later","timeOffset":12.5}""");

        var child = await AddChildAsync(user, IdOf(tree), IdOf(parent), """{"title":"Same time"}""");

        Assert.Equal(12.5, child.GetProperty("timeOffset").GetDouble());
        Assert.Equal(("", "", ""), (child.GetProperty("summary").GetString(), child.GetProperty("timeLabel").GetString(), child.GetProperty("divergence").GetString()));
    }

    [Fact]
    public async Task AnotherUsersTreeAndAMissingTreeBothGet404WhenRead()
    {
        var owner = await ActivatedUserAsync();
        var intruder = await app.SignInAsync();
        var tree = await CreateTreeAsync(owner);

        using var theirs = await intruder.Client.GetAsync(U($"/api/trees/{IdOf(tree)}"), Ct);
        using var missing = await owner.Client.GetAsync(U($"/api/trees/{Guid.NewGuid()}"), Ct);
        using var theirExport = await intruder.Client.GetAsync(U($"/api/trees/{IdOf(tree)}/export"), Ct);
        using var missingExport = await owner.Client.GetAsync(U($"/api/trees/{Guid.NewGuid()}/export"), Ct);

        Assert.Equal(HttpStatusCode.NotFound, theirs.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, theirExport.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, missingExport.StatusCode);
    }

    [Fact]
    public async Task ExportingATreeDownloadsTheSameJsonAsReadingIt()
    {
        var user = await ActivatedUserAsync();
        var tree = await CreateTreeAsync(user);
        await AddChildAsync(user, IdOf(tree), SeedOf(tree));
        var id = IdOf(tree);

        using var export = await user.Client.GetAsync(U($"/api/trees/{id}/export"), Ct);
        using var read = await user.Client.GetAsync(U($"/api/trees/{id}"), Ct);

        Assert.Equal(HttpStatusCode.OK, export.StatusCode);
        Assert.Equal("application/json", export.Content.Headers.ContentType?.MediaType);
        Assert.Equal($"multiverse-tree-{id}.json", export.Content.Headers.ContentDisposition?.FileNameStar ?? export.Content.Headers.ContentDisposition?.FileName);
        Assert.Equal("attachment", export.Content.Headers.ContentDisposition?.DispositionType);
        Assert.Equal(
            await read.Content.ReadAsStringAsync(Ct),
            await export.Content.ReadAsStringAsync(Ct));
    }

    // --- Renaming ---------------------------------------------------------

    [Fact]
    public async Task RenamingYourTreeReturnsTheTreeWithTheTrimmedTitleAndStoresIt()
    {
        var user = await ActivatedUserAsync();
        var tree = await CreateTreeAsync(user);

        using var res = await user.Client.PatchAsync(U($"/api/trees/{IdOf(tree)}"), Http.Json("""{"title":"  Renamed  ","breadth":5}"""), Ct);

        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
        var body = await Http.BodyAsync(res);
        Assert.Equal(IdOf(tree), IdOf(body));
        Assert.Equal("Renamed", body.GetProperty("title").GetString());
        Assert.Equal(3, body.GetProperty("breadth").GetInt32());
        Assert.Single(body.GetProperty("nodes").EnumerateArray());
        var stored = await StoredTreeAsync(IdOf(tree));
        Assert.Equal(("Renamed", 3), (stored!.Title, stored.Breadth));
    }

    [Fact]
    public async Task RenamingAnotherUsersTreeGets404AndLeavesItsTitle()
    {
        var owner = await ActivatedUserAsync();
        var intruder = await app.SignInAsync();
        var tree = await CreateTreeAsync(owner);

        using var res = await intruder.Client.PatchAsync(U($"/api/trees/{IdOf(tree)}"), Http.Json("""{"title":"Hijacked"}"""), Ct);
        using var missing = await owner.Client.PatchAsync(U($"/api/trees/{Guid.NewGuid()}"), Http.Json("""{"title":"Nothing"}"""), Ct);

        Assert.Equal(HttpStatusCode.NotFound, res.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);
        Assert.Equal("Fixture tree", (await StoredTreeAsync(IdOf(tree)))!.Title);
    }

    [Fact]
    public async Task AnInvalidRenameGets400WithTheReasonAndLeavesTheTitle()
    {
        var user = await ActivatedUserAsync();
        var tree = await CreateTreeAsync(user);
        var path = U($"/api/trees/{IdOf(tree)}");

        using var plain = await user.Client.PatchAsync(path, new StringContent("""{"title":"x"}"""), Ct);
        await AssertProblemAsync(plain, HttpStatusCode.BadRequest, "Send the new title as a JSON object.");
        using var notObject = await user.Client.PatchAsync(path, Http.Json("\"x\""), Ct);
        await AssertProblemAsync(notObject, HttpStatusCode.BadRequest, "Send the new title as a JSON object.");
        using var blank = await user.Client.PatchAsync(path, Http.Json("""{"title":"   "}"""), Ct);
        await AssertProblemAsync(blank, HttpStatusCode.BadRequest, "Title can't be empty.");
        using var tooLong = await user.Client.PatchAsync(path, Http.Json($$"""{"title":"{{new string('t', 121)}}"}"""), Ct);
        await AssertProblemAsync(tooLong, HttpStatusCode.BadRequest, "Title can be at most 120 characters.");

        Assert.Equal("Fixture tree", (await StoredTreeAsync(IdOf(tree)))!.Title);
    }

    // --- Deleting a tree --------------------------------------------------

    [Fact]
    public async Task DeletingYourTreeReturns204RemovesItsNodesAndFreesThem()
    {
        var user = await ActivatedUserAsync();
        var tree = await CreateTreeAsync(user);
        await AddChildAsync(user, IdOf(tree), SeedOf(tree));
        Assert.Equal(2, await NodeCountAsync(user.Id));

        using var res = await user.Client.DeleteAsync(U($"/api/trees/{IdOf(tree)}"), Ct);

        Assert.Equal(HttpStatusCode.NoContent, res.StatusCode);
        Assert.Null(await StoredTreeAsync(IdOf(tree)));
        Assert.Equal(0, await StoredNodesAsync(IdOf(tree)));
        Assert.Equal(0, await NodeCountAsync(user.Id));
        using var gone = await user.Client.GetAsync(U($"/api/trees/{IdOf(tree)}"), Ct);
        Assert.Equal(HttpStatusCode.NotFound, gone.StatusCode);
    }

    [Fact]
    public async Task DeletingAnotherUsersTreeGets404AndKeepsIt()
    {
        var owner = await ActivatedUserAsync();
        var intruder = await app.SignInAsync();
        var tree = await CreateTreeAsync(owner);

        using var res = await intruder.Client.DeleteAsync(U($"/api/trees/{IdOf(tree)}"), Ct);
        using var missing = await owner.Client.DeleteAsync(U($"/api/trees/{Guid.NewGuid()}"), Ct);

        Assert.Equal(HttpStatusCode.NotFound, res.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);
        Assert.NotNull(await StoredTreeAsync(IdOf(tree)));
        Assert.Equal(1, await NodeCountAsync(owner.Id));
    }

    // --- Adding a node ----------------------------------------------------

    [Fact]
    public async Task AddingANodeReturns201WithTheNodeAndStoresIt()
    {
        var user = await ActivatedUserAsync();
        var tree = await CreateTreeAsync(user);

        using var res = await user.Client.PostAsync(
            U($"/api/trees/{IdOf(tree)}/nodes/{SeedOf(tree)}/children"),
            Http.Json("""{"title":" A turn ","summary":"What changed.","timeLabel":"1999","timeOffset":3.5,"divergence":"Rain","origin":"generated"}"""),
            Ct);

        Assert.Equal(HttpStatusCode.Created, res.StatusCode);
        Assert.Equal($"/api/trees/{IdOf(tree)}", res.Headers.Location?.OriginalString);
        var node = await Http.BodyAsync(res);
        Assert.Equal(SeedOf(tree), node.GetProperty("parentId").GetGuid());
        Assert.Equal(1, node.GetProperty("depth").GetInt32());
        Assert.Equal("A turn", node.GetProperty("title").GetString());
        Assert.Equal("What changed.", node.GetProperty("summary").GetString());
        Assert.Equal("1999", node.GetProperty("timeLabel").GetString());
        Assert.Equal(3.5, node.GetProperty("timeOffset").GetDouble());
        Assert.Equal("Rain", node.GetProperty("divergence").GetString());
        Assert.Equal("custom", node.GetProperty("origin").GetString());
        Assert.Equal(2, await StoredNodesAsync(IdOf(tree)));
        Assert.Equal(2, await NodeCountAsync(user.Id));
    }

    [Fact]
    public async Task AnInvalidNodeGets400WithTheReasonAndAddsNothing()
    {
        var user = await ActivatedUserAsync();
        var tree = await CreateTreeAsync(user);
        var path = U($"/api/trees/{IdOf(tree)}/nodes/{SeedOf(tree)}/children");

        using var plain = await user.Client.PostAsync(path, new StringContent("""{"title":"x"}"""), Ct);
        await AssertProblemAsync(plain, HttpStatusCode.BadRequest, "Send the node as a JSON object.");
        using var notObject = await user.Client.PostAsync(path, Http.Json("3"), Ct);
        await AssertProblemAsync(notObject, HttpStatusCode.BadRequest, "Send the node as a JSON object.");
        using var noTitle = await user.Client.PostAsync(path, Http.Json("""{"summary":"x"}"""), Ct);
        await AssertProblemAsync(noTitle, HttpStatusCode.BadRequest, "Title is required.");
        using var badOffset = await user.Client.PostAsync(path, Http.Json("""{"title":"x","timeOffset":"soon"}"""), Ct);
        await AssertProblemAsync(badOffset, HttpStatusCode.BadRequest, "Time offset must be a number.");

        Assert.Equal(1, await StoredNodesAsync(IdOf(tree)));
        Assert.Equal(1, await NodeCountAsync(user.Id));
    }

    [Fact]
    public async Task AddingANodeToAnotherUsersTreeGets404AndAddsNothing()
    {
        var owner = await ActivatedUserAsync();
        var intruder = await ActivatedUserAsync();
        var tree = await CreateTreeAsync(owner);

        using var res = await intruder.Client.PostAsync(U($"/api/trees/{IdOf(tree)}/nodes/{SeedOf(tree)}/children"), Http.Json("""{"title":"Mine now"}"""), Ct);

        Assert.Equal(HttpStatusCode.NotFound, res.StatusCode);
        Assert.Equal(1, await StoredNodesAsync(IdOf(tree)));
        Assert.Equal((1, 0), (await NodeCountAsync(owner.Id), await NodeCountAsync(intruder.Id)));
    }

    [Fact]
    public async Task AddingANodeUnderAMissingParentGets404()
    {
        var user = await ActivatedUserAsync();
        var tree = await CreateTreeAsync(user);
        var otherTree = await CreateTreeAsync(user);

        using var missing = await user.Client.PostAsync(U($"/api/trees/{IdOf(tree)}/nodes/{Guid.NewGuid()}/children"), Http.Json("""{"title":"x"}"""), Ct);
        // A node of another tree, even the user's own, isn't a parent in this one.
        using var elsewhere = await user.Client.PostAsync(U($"/api/trees/{IdOf(tree)}/nodes/{SeedOf(otherTree)}/children"), Http.Json("""{"title":"x"}"""), Ct);

        Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, elsewhere.StatusCode);
        Assert.Equal(2, await NodeCountAsync(user.Id));
    }

    [Fact]
    public async Task AddingANodeBelowTheTreesDepthGets400AndAddsNothing()
    {
        var user = await ActivatedUserAsync();
        var tree = await CreateTreeAsync(user, ValidTree.Replace("\"depth\":2", "\"depth\":1", StringComparison.Ordinal));
        var child = await AddChildAsync(user, IdOf(tree), SeedOf(tree));

        using var res = await user.Client.PostAsync(U($"/api/trees/{IdOf(tree)}/nodes/{IdOf(child)}/children"), Http.Json("""{"title":"Too deep"}"""), Ct);

        await AssertProblemAsync(res, HttpStatusCode.BadRequest, "This node is already at the tree's depth of 1, so it can't have children.");
        Assert.Equal(2, await StoredNodesAsync(IdOf(tree)));
    }

    [Fact]
    public async Task AUserWhoseKeyWasDeletedGets403WhenAddingANode()
    {
        var user = await ActivatedUserAsync();
        var tree = await CreateTreeAsync(user);
        await using (var ctx = app.NewContext())
        {
            await ctx.ApiKeys.Where(k => k.UserId == user.Id).ExecuteDeleteAsync(Ct);
        }

        using var res = await user.Client.PostAsync(U($"/api/trees/{IdOf(tree)}/nodes/{SeedOf(tree)}/children"), Http.Json("""{"title":"x"}"""), Ct);

        await AssertProblemAsync(res, HttpStatusCode.Forbidden, "Add your Anthropic API key in settings before creating trees or nodes.");
        Assert.Equal(1, await StoredNodesAsync(IdOf(tree)));
    }

    [Fact]
    public async Task AUserAtTheNodeLimitGets409WhenAddingANode()
    {
        var user = await ActivatedUserAsync();
        var tree = await CreateTreeAsync(user);
        await using (var ctx = app.NewContext())
        {
            await ctx.Users.Where(u => u.Id == user.Id).ExecuteUpdateAsync(s => s.SetProperty(u => u.NodeCount, Limits.NodesPerUser), Ct);
        }

        using var res = await user.Client.PostAsync(U($"/api/trees/{IdOf(tree)}/nodes/{SeedOf(tree)}/children"), Http.Json("""{"title":"x"}"""), Ct);

        await AssertProblemAsync(res, HttpStatusCode.Conflict, "Node limit reached");
        var body = await Http.BodyAsync(res);
        Assert.Equal((1, 0), (body.GetProperty("requested").GetInt32(), body.GetProperty("remaining").GetInt32()));
        Assert.Equal(1, await StoredNodesAsync(IdOf(tree)));
    }

    // --- Deleting a node --------------------------------------------------

    [Fact]
    public async Task DeletingANodeReturns204AndRemovesItsWholeSubtree()
    {
        var user = await ActivatedUserAsync();
        var tree = await CreateTreeAsync(user);
        var child = await AddChildAsync(user, IdOf(tree), SeedOf(tree));
        await AddChildAsync(user, IdOf(tree), IdOf(child));
        Assert.Equal(3, await NodeCountAsync(user.Id));

        using var res = await user.Client.DeleteAsync(U($"/api/trees/{IdOf(tree)}/nodes/{IdOf(child)}"), Ct);

        Assert.Equal(HttpStatusCode.NoContent, res.StatusCode);
        Assert.Equal(1, await StoredNodesAsync(IdOf(tree)));
        Assert.Equal(1, await NodeCountAsync(user.Id));
    }

    [Fact]
    public async Task DeletingANodeMovesItsTreeToTheTopOfTheList()
    {
        var user = await ActivatedUserAsync();
        var older = await CreateTreeAsync(user, ValidTree.Replace("Fixture tree", "Older", StringComparison.Ordinal));
        var child = await AddChildAsync(user, IdOf(older), SeedOf(older));
        var newer = await CreateTreeAsync(user, ValidTree.Replace("Fixture tree", "Newer", StringComparison.Ordinal));

        using var res = await user.Client.DeleteAsync(U($"/api/trees/{IdOf(older)}/nodes/{IdOf(child)}"), Ct);
        using var list = await user.Client.GetAsync(U("/api/trees"), Ct);

        Assert.Equal(HttpStatusCode.NoContent, res.StatusCode);
        Assert.Equal([IdOf(older), IdOf(newer)], (await Http.BodyAsync(list)).EnumerateArray().Select(IdOf));
    }

    [Fact]
    public async Task DeletingTheSeedNodeGets400AndKeepsIt()
    {
        var user = await ActivatedUserAsync();
        var tree = await CreateTreeAsync(user);

        using var res = await user.Client.DeleteAsync(U($"/api/trees/{IdOf(tree)}/nodes/{SeedOf(tree)}"), Ct);

        await AssertProblemAsync(res, HttpStatusCode.BadRequest, "The seed node can't be deleted on its own. Delete the tree instead.");
        Assert.Equal(1, await StoredNodesAsync(IdOf(tree)));
    }

    [Fact]
    public async Task DeletingAnotherUsersNodeOrAMissingNodeGets404AndKeepsEverything()
    {
        var owner = await ActivatedUserAsync();
        var intruder = await app.SignInAsync();
        var tree = await CreateTreeAsync(owner);
        var child = await AddChildAsync(owner, IdOf(tree), SeedOf(tree));

        using var theirs = await intruder.Client.DeleteAsync(U($"/api/trees/{IdOf(tree)}/nodes/{IdOf(child)}"), Ct);
        using var missing = await owner.Client.DeleteAsync(U($"/api/trees/{IdOf(tree)}/nodes/{Guid.NewGuid()}"), Ct);

        Assert.Equal(HttpStatusCode.NotFound, theirs.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);
        Assert.Equal(2, await StoredNodesAsync(IdOf(tree)));
        Assert.Equal(2, await NodeCountAsync(owner.Id));
    }
}
