using System.Net;
using System.Text;
using System.Text.Json;
using FractalMultiverse.Api.Domain;
using FractalMultiverse.Api.Generation;

namespace FractalMultiverse.Tests;

/// <summary>The newest model of each family, read from GET /v1/models at most once a day.</summary>
public class ModelCatalogTests
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;
    private const string Key = "sk-ant-FIXTURE-models-0000";

    private const string List = """
        {"data":[
          {"id":"claude-sonnet-5-0","created_at":"2026-01-01T00:00:00Z"},
          {"id":"claude-sonnet-5-5","created_at":"2026-09-01T00:00:00Z"},
          {"id":"claude-sonnet-5-1","created_at":"2026-04-01T00:00:00Z"},
          {"id":"claude-opus-5-5","created_at":"2026-08-01T00:00:00Z"},
          {"id":"claude-haiku-5-5","created_at":"2026-07-01T00:00:00Z"},
          {"id":"claude-haiku-5-0","created_at":"2026-07-01T00:00:00Z"}
        ]}
        """;

    private sealed class ManualClock : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = new(2026, 12, 1, 0, 0, 0, TimeSpan.Zero);

        public override DateTimeOffset GetUtcNow() => Now;
    }

    /// <summary>Answers each GET /v1/models with the next of <paramref name="answers"/> (the last repeats).</summary>
    private sealed class Models(params Func<HttpResponseMessage>[] answers) : HttpMessageHandler
    {
        public List<HttpRequestMessage> Requests { get; } = [];

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Requests.Add(request);
            return Task.FromResult(answers[Math.Min(Requests.Count, answers.Length) - 1]());
        }
    }

    private static Func<HttpResponseMessage> Ok(string body = List) =>
        () => new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") };

    private static readonly Func<HttpResponseMessage> Fails = () => new HttpResponseMessage(HttpStatusCode.InternalServerError);

    private static ModelCatalog Catalog(HttpMessageHandler handler, TimeProvider clock) =>
        new(new HttpClient(handler) { BaseAddress = new Uri("http://anthropic.test/") }, clock);

    [Fact]
    public async Task EachFamilyGetsItsNewestModelByCreatedAt()
    {
        using var catalog = Catalog(new Models(Ok()), new ManualClock());
        Assert.Equal("claude-sonnet-5-5", await catalog.NewestAsync(ModelFamily.Sonnet, Key, Ct));
        Assert.Equal("claude-opus-5-5", await catalog.NewestAsync(ModelFamily.Opus, Key, Ct));
        // A tie keeps the first listed.
        Assert.Equal("claude-haiku-5-5", await catalog.NewestAsync(ModelFamily.Haiku, Key, Ct));
    }

    [Fact]
    public async Task TheListIsReadWithTheCallersKeyAtMostOnceADay()
    {
        var models = new Models(Ok());
        var clock = new ManualClock();
        using var catalog = Catalog(models, clock);
        await catalog.NewestAsync(ModelFamily.Sonnet, Key, Ct);
        clock.Now += ModelCatalog.RefreshAfter - TimeSpan.FromSeconds(1);
        await catalog.NewestAsync(ModelFamily.Opus, "sk-ant-FIXTURE-other", Ct);
        var request = Assert.Single(models.Requests);
        Assert.Equal(HttpMethod.Get, request.Method);
        Assert.Equal("http://anthropic.test/v1/models?limit=1000", request.RequestUri!.ToString());
        Assert.Equal(Key, request.Headers.GetValues("x-api-key").Single());
        Assert.Equal("2023-06-01", request.Headers.GetValues("anthropic-version").Single());

        clock.Now += TimeSpan.FromSeconds(1);
        await catalog.NewestAsync(ModelFamily.Opus, Key, Ct);
        Assert.Equal(2, models.Requests.Count);
        Assert.Equal(TimeSpan.FromDays(1), ModelCatalog.RefreshAfter);
    }

    [Fact]
    public async Task SimultaneousCallsReadTheListOnce()
    {
        var models = new Models(Ok());
        using var catalog = Catalog(models, new ManualClock());
        var all = await Task.WhenAll(Enumerable.Range(0, 8).Select(_ => catalog.NewestAsync(ModelFamily.Sonnet, Key, Ct)));
        Assert.All(all, m => Assert.Equal("claude-sonnet-5-5", m));
        Assert.Single(models.Requests);
    }

    [Fact]
    public async Task AFailedFirstReadGivesNoModelAndIsTriedAgainNextTime()
    {
        var models = new Models(Fails, Ok());
        using var catalog = Catalog(models, new ManualClock());
        Assert.Null(await catalog.NewestAsync(ModelFamily.Sonnet, Key, Ct));
        Assert.Equal("claude-sonnet-5-5", await catalog.NewestAsync(ModelFamily.Sonnet, Key, Ct));
        Assert.Equal(2, models.Requests.Count);
    }

    [Fact]
    public async Task AListThatCantBeRefreshedStaysInUse()
    {
        var models = new Models(Ok(), Fails);
        var clock = new ManualClock();
        using var catalog = Catalog(models, clock);
        await catalog.NewestAsync(ModelFamily.Sonnet, Key, Ct);
        clock.Now += TimeSpan.FromDays(2);
        Assert.Equal("claude-sonnet-5-5", await catalog.NewestAsync(ModelFamily.Sonnet, Key, Ct));
        // Still stale, so the next call tries again.
        await catalog.NewestAsync(ModelFamily.Sonnet, Key, Ct);
        Assert.Equal(3, models.Requests.Count);
    }

    [Theory]
    [InlineData("not json")]
    [InlineData("""{"data":[]}""")]
    public async Task AnUnreadableOrEmptyListGivesNoModel(string body)
    {
        using var catalog = Catalog(new Models(Ok(body)), new ManualClock());
        Assert.Null(await catalog.NewestAsync(ModelFamily.Sonnet, Key, Ct));
    }

    [Fact]
    public async Task AnUnreachableApiGivesNoModel()
    {
        using var catalog = Catalog(new Models(() => throw new HttpRequestException("down")), new ManualClock());
        Assert.Null(await catalog.NewestAsync(ModelFamily.Sonnet, Key, Ct));
    }

    [Fact]
    public async Task AFamilyTheListLacksGetsNoModel()
    {
        using var catalog = Catalog(new Models(Ok("""{"data":[{"id":"claude-opus-5-5","created_at":"2026-08-01T00:00:00Z"}]}""")), new ManualClock());
        Assert.Null(await catalog.NewestAsync(ModelFamily.Haiku, Key, Ct));
        Assert.Equal("claude-opus-5-5", await catalog.NewestAsync(ModelFamily.Opus, Key, Ct));
    }

    [Theory]
    [InlineData("[]")]
    [InlineData("""{"models":[]}""")]
    [InlineData("""{"data":{}}""")]
    [InlineData("""{"data":[1,{"id":2,"created_at":"2026-01-01T00:00:00Z"},{"id":"claude-sonnet-x"},{"id":"claude-sonnet-y","created_at":5},{"id":"claude-sonnet-z","created_at":"yesterday"},{"id":"gpt-sonnet","created_at":"2026-01-01T00:00:00Z"}]}""")]
    public void AListWithoutUsableModelsHasNoNewest(string json)
    {
        var newest = ModelCatalog.Newest(JsonSerializer.Deserialize<JsonElement>(json));
        if (json.Contains("gpt-sonnet", StringComparison.Ordinal))
        {
            // Entries without a string ID and a readable date are skipped; a family name anywhere in the ID counts.
            Assert.Equal("gpt-sonnet", Assert.Single(newest!).Value);
        }
        else
        {
            Assert.Null(newest);
        }
    }

    [Theory]
    [InlineData("claude-sonnet-5-5", ModelFamily.Sonnet)]
    [InlineData("claude-OPUS-9", ModelFamily.Opus)]
    [InlineData("claude-haiku-5-5", ModelFamily.Haiku)]
    [InlineData("claude-fable-5-2", null)]
    public void AModelsFamilyIsTheFamilyNamedInItsId(string id, ModelFamily? family)
    {
        Assert.Equal(family, ModelCatalog.FamilyOf(id));
        Assert.Throws<ArgumentNullException>(() => ModelCatalog.FamilyOf(null!));
    }
}
