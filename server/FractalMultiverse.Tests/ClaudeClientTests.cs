using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json.Nodes;
using FractalMultiverse.Api.Generation;
using Microsoft.Extensions.Configuration;

namespace FractalMultiverse.Tests;

/// <summary>One call to POST /v1/messages and how its answer is classified (tests/acceptance/README.md, "Retries").</summary>
public class ClaudeClientTests
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;
    private const string Key = "sk-ant-FIXTURE-claude-client-0000";

    private const string ValidAnswer = """
        {"stop_reason":"tool_use","content":[{"type":"tool_use","name":"record_children","input":{"children":[
          {"title":"T","summary":"S","timeLabel":"L","timeOffset":2,"divergence":"D"}]}}]}
        """;

    /// <summary>Answers each request with <paramref name="answer"/>, and keeps what was sent.</summary>
    private sealed class Stub(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> answer) : HttpMessageHandler
    {
        public List<(HttpRequestMessage Request, string Body)> Sent { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Sent.Add((request, request.Content is null ? "" : await request.Content.ReadAsStringAsync(ct)));
            return await answer(request, ct);
        }
    }

    private static Stub Answering(HttpStatusCode status, string body = "{}", Action<HttpResponseMessage>? headers = null) =>
        new((_, _) =>
        {
            var res = new HttpResponseMessage(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
            headers?.Invoke(res);
            return Task.FromResult(res);
        });

    private static ClaudeClient Client(HttpMessageHandler handler, TimeSpan? timeout = null) =>
        new(new HttpClient(handler) { BaseAddress = new Uri("http://anthropic.test/") }, new ClaudeClientOptions(timeout ?? TimeSpan.FromSeconds(30)));

    private static Task<CallResult> SendAsync(HttpMessageHandler handler, Action? onSent = null, TimeSpan? timeout = null, CancellationToken? ct = null) =>
        Client(handler, timeout).SendAsync(Key, new JsonObject { ["model"] = "m" }, 1, onSent, ct ?? Ct);

    [Fact]
    public async Task AValidAnswerGivesItsChildren()
    {
        var result = await SendAsync(Answering(HttpStatusCode.OK, ValidAnswer));
        Assert.Equal(CallOutcome.Ok, result.Outcome);
        Assert.Equal("ok", result.Reason);
        Assert.Equal(new GeneratedChild("T", "S", "L", 2, "D"), Assert.Single(result.Children!));
        Assert.False(result.IsTimeout);
    }

    [Fact]
    public async Task TheCallPostsTheRequestWithTheKeyAndApiVersionOnly()
    {
        var stub = Answering(HttpStatusCode.OK, ValidAnswer);
        var sent = 0;
        await SendAsync(stub, () => sent++);
        var (request, body) = Assert.Single(stub.Sent);
        Assert.Equal(HttpMethod.Post, request.Method);
        Assert.Equal("http://anthropic.test/v1/messages", request.RequestUri!.ToString());
        Assert.Equal("""{"model":"m"}""", body);
        Assert.Equal(Key, request.Headers.GetValues("x-api-key").Single());
        Assert.Equal("2023-06-01", request.Headers.GetValues("anthropic-version").Single());
        Assert.Equal(["anthropic-version", "x-api-key"], request.Headers.Select(h => h.Key.ToLowerInvariant()).Order(StringComparer.Ordinal));
        Assert.Null(request.Headers.Authorization);
        Assert.Equal("application/json", request.Content!.Headers.ContentType!.MediaType);
        Assert.Equal(body.Length, request.Content.Headers.ContentLength);
        Assert.Equal(1, sent);
    }

    [Theory]
    [InlineData(HttpStatusCode.Unauthorized, CallOutcome.KeyRejected)]
    [InlineData(HttpStatusCode.Forbidden, CallOutcome.KeyRejected)]
    [InlineData(HttpStatusCode.TooManyRequests, CallOutcome.Transient)]
    [InlineData(HttpStatusCode.RequestTimeout, CallOutcome.Transient)]
    [InlineData(HttpStatusCode.InternalServerError, CallOutcome.Transient)]
    [InlineData((HttpStatusCode)529, CallOutcome.Transient)]
    [InlineData(HttpStatusCode.BadRequest, CallOutcome.Failed)]
    [InlineData(HttpStatusCode.NotFound, CallOutcome.Failed)]
    [InlineData((HttpStatusCode)499, CallOutcome.Failed)]
    public async Task AnErrorStatusIsClassifiedAndItsBodyIsNeverKept(HttpStatusCode status, CallOutcome outcome)
    {
        var result = await SendAsync(Answering(status, "{\"error\":{\"message\":\"bad key " + Key + "\"}}"));
        Assert.Equal(outcome, result.Outcome);
        Assert.Equal($"HTTP {(int)status}", result.Reason);
        Assert.Null(result.Children);
    }

    [Fact]
    public async Task A429sRetryAfterIsKept()
    {
        var result = await SendAsync(Answering(HttpStatusCode.TooManyRequests, headers: r => r.Headers.TryAddWithoutValidation("retry-after", "7")));
        Assert.Equal(TimeSpan.FromSeconds(7), result.RetryAfter);
    }

    [Fact]
    public async Task ATransientFailureWithoutRetryAfterHasNone() =>
        Assert.Null((await SendAsync(Answering(HttpStatusCode.ServiceUnavailable))).RetryAfter);

    [Theory]
    [InlineData("not json")]
    [InlineData("")]
    public async Task ASuccessThatIsNotJsonIsMalformed(string body)
    {
        var result = await SendAsync(Answering(HttpStatusCode.OK, body));
        Assert.Equal((CallOutcome.Malformed, "the answer is not JSON"), (result.Outcome, result.Reason));
    }

    [Fact]
    public async Task AnAnswerThatFailsValidationIsMalformedWithTheParsersReason()
    {
        var result = await SendAsync(Answering(HttpStatusCode.OK, """{"stop_reason":"end_turn","content":[]}"""));
        Assert.Equal((CallOutcome.Malformed, "stop_reason is not tool_use"), (result.Outcome, result.Reason));
    }

    [Fact]
    public async Task ADroppedConnectionIsTransient()
    {
        var result = await SendAsync(new Stub((_, _) => throw new HttpRequestException(HttpRequestError.ResponseEnded, "dropped")));
        Assert.Equal(CallOutcome.Transient, result.Outcome);
        Assert.Equal("connection failed (ResponseEnded)", result.Reason);
        Assert.False(result.IsTimeout);
    }

    [Fact]
    public async Task ACallThatTakesLongerThanTheTimeoutIsTransient()
    {
        var stub = new Stub(async (_, ct) =>
        {
            await Task.Delay(Timeout.Infinite, ct);
            return new HttpResponseMessage(HttpStatusCode.OK);
        });
        var result = await SendAsync(stub, timeout: TimeSpan.FromMilliseconds(100));
        Assert.Equal((CallOutcome.Transient, ClaudeClient.TimeoutReason), (result.Outcome, result.Reason));
        Assert.True(result.IsTimeout);
    }

    [Fact]
    public async Task CancellingTheCallThrowsInsteadOfCountingAsATimeout()
    {
        using var cts = new CancellationTokenSource();
        var stub = new Stub(async (_, ct) =>
        {
            await cts.CancelAsync();
            await Task.Delay(Timeout.Infinite, ct);
            return new HttpResponseMessage(HttpStatusCode.OK);
        });
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => SendAsync(stub, ct: cts.Token));
    }

    [Fact]
    public async Task SendingNeedsARequest() =>
        await Assert.ThrowsAsync<ArgumentNullException>(() => Client(Answering(HttpStatusCode.OK)).SendAsync(Key, null!, 1, null, Ct));

    [Fact]
    public void OnlyRateLimitsTimeoutsAndServerErrorsAreTransient()
    {
        Assert.True(ClaudeClient.IsTransient(HttpStatusCode.TooManyRequests));
        Assert.True(ClaudeClient.IsTransient(HttpStatusCode.RequestTimeout));
        Assert.True(ClaudeClient.IsTransient(HttpStatusCode.InternalServerError));
        Assert.True(ClaudeClient.IsTransient((HttpStatusCode)529));
        Assert.False(ClaudeClient.IsTransient((HttpStatusCode)499));
        Assert.False(ClaudeClient.IsTransient(HttpStatusCode.BadRequest));
        Assert.False(ClaudeClient.IsTransient(HttpStatusCode.Unauthorized));
    }

    private static HttpResponseHeaders Headers(Action<HttpResponseHeaders> set)
    {
        var res = new HttpResponseMessage();
        set(res.Headers);
        return res.Headers;
    }

    [Fact]
    public void RetryAfterIsReadAsSecondsOrADate()
    {
        Assert.Equal(TimeSpan.FromSeconds(12), ClaudeClient.RetryAfterOf(Headers(h => h.RetryAfter = new RetryConditionHeaderValue(TimeSpan.FromSeconds(12)))));
        var inTenSeconds = ClaudeClient.RetryAfterOf(Headers(h => h.RetryAfter = new RetryConditionHeaderValue(DateTimeOffset.UtcNow.AddSeconds(10))));
        Assert.InRange(inTenSeconds!.Value, TimeSpan.FromSeconds(8), TimeSpan.FromSeconds(10));
        Assert.Equal(TimeSpan.Zero, ClaudeClient.RetryAfterOf(Headers(h => h.RetryAfter = new RetryConditionHeaderValue(DateTimeOffset.UtcNow.AddSeconds(-10)))));
        Assert.Equal(TimeSpan.FromSeconds(1.5), ClaudeClient.RetryAfterOf(Headers(h => h.TryAddWithoutValidation("retry-after", "1.5"))));
        Assert.Null(ClaudeClient.RetryAfterOf(Headers(h => h.TryAddWithoutValidation("retry-after", "-1"))));
        Assert.Null(ClaudeClient.RetryAfterOf(Headers(h => h.TryAddWithoutValidation("retry-after", "soon"))));
        Assert.Null(ClaudeClient.RetryAfterOf(Headers(_ => { })));
        Assert.Throws<ArgumentNullException>(() => ClaudeClient.RetryAfterOf(null!));
    }

    private static ClaudeClientOptions Options(string? seconds) =>
        ClaudeClientOptions.From(new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["Anthropic:TimeoutSeconds"] = seconds }).Build());

    [Theory]
    [InlineData("6", 6)]
    [InlineData("1", 1)]
    [InlineData("120", 120)]
    [InlineData(null, 60)]
    [InlineData("", 60)]
    [InlineData("0", 60)]
    [InlineData("121", 60)]
    [InlineData("-5", 60)]
    [InlineData("2.5", 60)]
    [InlineData("six", 60)]
    public void TheTimeoutComesFromAnthropicTimeoutSecondsWithinOneToOneHundredTwenty(string? configured, int seconds) =>
        Assert.Equal(TimeSpan.FromSeconds(seconds), Options(configured).Timeout);

    [Fact]
    public void TheDefaultTimeoutIsAMinute()
    {
        Assert.Equal(60, ClaudeClientOptions.DefaultTimeoutSeconds);
        Assert.Equal(120, ClaudeClientOptions.MaxTimeoutSeconds);
        Assert.Throws<ArgumentNullException>(() => ClaudeClientOptions.From(null!));
    }
}
