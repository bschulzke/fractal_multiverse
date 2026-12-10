using System.Net;
using FractalMultiverse.Api.ApiKeys;
using Microsoft.Extensions.Logging;

namespace FractalMultiverse.Tests;

/// <summary>
/// The one request that checks a key with the Anthropic API, against a stand-in handler: the real API
/// is never called. Whatever the API answers, the key must not reach a log line or an error.
/// </summary>
public class AnthropicKeyValidatorTests
{
    private const string Key = "sk-ant-FIXTURE-validator-0123456789abcdef";
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private sealed class Upstream(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> answer) : HttpMessageHandler
    {
        public List<HttpRequestMessage> Requests { get; } = [];

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Requests.Add(request);
            return answer(request, ct);
        }
    }

    private sealed class Logs : ILogger<AnthropicKeyValidator>
    {
        public List<(LogLevel Level, string Message, Exception? Exception)> Entries { get; } = [];

        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter) =>
            Entries.Add((logLevel, formatter(state, exception), exception));

        public void AssertNoKey()
        {
            foreach (var (_, message, exception) in Entries)
            {
                Assert.DoesNotContain("sk-ant-", message, StringComparison.OrdinalIgnoreCase);
                Assert.DoesNotContain("sk-ant-", exception?.ToString() ?? "", StringComparison.OrdinalIgnoreCase);
            }
        }
    }

    /// <summary>An upstream error that echoes the key, as some APIs do.</summary>
    private static StringContent EchoingBody() => new($$$"""{"error":{"message":"invalid x-api-key {{{Key}}}"}}""");

    private static (AnthropicKeyValidator Validator, Upstream Upstream, Logs Logs) Create(
        Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> answer, TimeSpan? timeout = null)
    {
        var upstream = new Upstream(answer);
        var http = new HttpClient(upstream) { BaseAddress = new Uri("https://anthropic.example.test/"), Timeout = timeout ?? TimeSpan.FromSeconds(10) };
        var logs = new Logs();
        return (new AnthropicKeyValidator(http, logs), upstream, logs);
    }

    private static (AnthropicKeyValidator Validator, Upstream Upstream, Logs Logs) Answering(HttpStatusCode status) =>
        Create((_, _) => Task.FromResult(new HttpResponseMessage(status) { Content = EchoingBody() }));

    [Fact]
    public async Task TheCheckIsOneModelsListRequestWithTheKeyAndApiVersionHeaders()
    {
        var (validator, upstream, logs) = Answering(HttpStatusCode.OK);

        Assert.Equal(KeyCheck.Valid, await validator.CheckAsync(Key, Ct));

        var request = Assert.Single(upstream.Requests);
        Assert.Equal(HttpMethod.Get, request.Method);
        Assert.Equal(new Uri("https://anthropic.example.test/v1/models"), request.RequestUri);
        Assert.Equal([Key], request.Headers.GetValues("x-api-key"));
        Assert.Equal(["2023-06-01"], request.Headers.GetValues("anthropic-version"));
        Assert.Null(request.Headers.Authorization);
        Assert.Empty(logs.Entries);
    }

    [Theory]
    [InlineData(HttpStatusCode.Unauthorized)]
    [InlineData(HttpStatusCode.Forbidden)]
    public async Task AKeyTheApiRefusesIsRejectedWithoutALogLine(HttpStatusCode status)
    {
        var (validator, _, logs) = Answering(status);
        Assert.Equal(KeyCheck.Rejected, await validator.CheckAsync(Key, Ct));
        Assert.Empty(logs.Entries);
    }

    [Theory]
    [InlineData(HttpStatusCode.BadRequest)]
    [InlineData(HttpStatusCode.NotFound)]
    [InlineData(HttpStatusCode.TooManyRequests)]
    [InlineData(HttpStatusCode.InternalServerError)]
    [InlineData(HttpStatusCode.ServiceUnavailable)]
    [InlineData((HttpStatusCode)529)]
    public async Task AnyOtherFailureLeavesTheKeyUncheckedAndLogsOnlyTheStatus(HttpStatusCode status)
    {
        var (validator, _, logs) = Answering(status);

        Assert.Equal(KeyCheck.Unavailable, await validator.CheckAsync(Key, Ct));

        var entry = Assert.Single(logs.Entries);
        Assert.Equal(LogLevel.Warning, entry.Level);
        Assert.Equal($"Anthropic API key check failed with HTTP {(int)status}", entry.Message);
        logs.AssertNoKey();
    }

    [Fact]
    public async Task AnUnreachableApiLeavesTheKeyUncheckedAndLogsWhyWithoutTheKey()
    {
        var (validator, _, logs) = Create((_, _) =>
            throw new HttpRequestException(HttpRequestError.ConnectionError, $"connection refused while sending {Key}"));

        Assert.Equal(KeyCheck.Unavailable, await validator.CheckAsync(Key, Ct));

        var entry = Assert.Single(logs.Entries);
        Assert.Equal(LogLevel.Warning, entry.Level);
        Assert.Equal("Anthropic API key check couldn't reach the API (ConnectionError)", entry.Message);
        Assert.Null(entry.Exception);
        logs.AssertNoKey();
    }

    [Fact]
    public async Task ATimeoutLeavesTheKeyUncheckedAndIsLogged()
    {
        var (validator, _, logs) = Create(async (_, ct) =>
        {
            await Task.Delay(Timeout.Infinite, ct);
            return new HttpResponseMessage(HttpStatusCode.OK);
        }, TimeSpan.FromMilliseconds(200));

        Assert.Equal(KeyCheck.Unavailable, await validator.CheckAsync(Key, Ct));

        var entry = Assert.Single(logs.Entries);
        Assert.Equal((LogLevel.Warning, "Anthropic API key check timed out"), (entry.Level, entry.Message));
        Assert.Null(entry.Exception);
    }

    [Fact]
    public async Task WhenTheCallerGivesUpTheCheckIsCancelledNotReportedAsAnOutage()
    {
        var (validator, _, logs) = Create(async (_, ct) =>
        {
            await Task.Delay(Timeout.Infinite, ct);
            return new HttpResponseMessage(HttpStatusCode.OK);
        });
        using var caller = new CancellationTokenSource(TimeSpan.FromMilliseconds(100));

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => validator.CheckAsync(Key, caller.Token));
        Assert.Empty(logs.Entries);
    }

    [Fact]
    public async Task TheAnswerIsTakenFromTheStatusWithoutWaitingForTheBody()
    {
        // The API sends its headers, then never finishes the body.
        var (validator, _, _) = Create((_, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StreamContent(new EndlessStream()),
        }), TimeSpan.FromSeconds(2));

        Assert.Equal(KeyCheck.Valid, await validator.CheckAsync(Key, Ct));
    }

    private sealed class EndlessStream : Stream
    {
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            await Task.Delay(Timeout.Infinite, cancellationToken);
            return 0;
        }
        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }
}
