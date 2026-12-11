using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;
using System.Text.Json.Nodes;
using FractalMultiverse.Api.ApiKeys;

namespace FractalMultiverse.Api.Generation;

public enum CallOutcome
{
    /// <summary>Valid children.</summary>
    Ok,
    /// <summary>The answer can't be used (wrong shape, wrong count, a refusal, a cut-off…). Worth one retry.</summary>
    Malformed,
    /// <summary>A failure that may pass: timeout, dropped connection, 429, 5xx, 529. Worth one retry.</summary>
    Transient,
    /// <summary>The API refused the key (401 or 403). Never retried.</summary>
    KeyRejected,
    /// <summary>Any other refusal (such as a 400 or 404). Retrying would get the same answer.</summary>
    Failed,
}

/// <summary>
/// What one call produced. <see cref="Reason"/> is for logs and generation_jobs."Error": it names the status
/// or the problem, and never holds the response body (an upstream error can echo the key) or model text.
/// </summary>
public sealed record CallResult(CallOutcome Outcome, string Reason, IReadOnlyList<GeneratedChild>? Children = null, TimeSpan? RetryAfter = null)
{
    public bool IsTimeout => Outcome == CallOutcome.Transient && Reason == ClaudeClient.TimeoutReason;
}

public interface IClaudeClient
{
    /// <summary>
    /// Makes one POST /v1/messages call with the user's key. <paramref name="onSent"/> runs once the request
    /// body has been written, so callers can order the starts of calls. Throws only when <paramref name="ct"/>
    /// is cancelled.
    /// </summary>
    Task<CallResult> SendAsync(string key, JsonObject request, int expectedChildren, Action? onSent, CancellationToken ct);
}

/// <summary>
/// The Messages API over HttpClient. The client it is given sends no headers beyond the request's own
/// (Program.cs turns off trace-context propagation), so a call carries the key, anthropic-version and
/// content headers, and nothing that identifies the user.
/// </summary>
public sealed class ClaudeClient(HttpClient http, ClaudeClientOptions options) : IClaudeClient
{
    public const string HttpClientName = "anthropic-messages";
    public const string TimeoutReason = "timed out";

    public async Task<CallResult> SendAsync(string key, JsonObject request, int expectedChildren, Action? onSent, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(options.Timeout);
        using var message = new HttpRequestMessage(HttpMethod.Post, new Uri("v1/messages", UriKind.Relative))
        {
            Content = new SignalingContent(JsonSerializer.SerializeToUtf8Bytes(request), onSent),
        };
        message.Headers.Add("x-api-key", key);
        message.Headers.Add("anthropic-version", AnthropicKeyValidator.ApiVersion);
        try
        {
            using var response = await http.SendAsync(message, HttpCompletionOption.ResponseContentRead, timeout.Token);
            var status = (int)response.StatusCode;
            if (response.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
            {
                return new CallResult(CallOutcome.KeyRejected, $"HTTP {status}");
            }
            if (IsTransient(response.StatusCode))
            {
                return new CallResult(CallOutcome.Transient, $"HTTP {status}", RetryAfter: RetryAfterOf(response.Headers));
            }
            if (!response.IsSuccessStatusCode)
            {
                return new CallResult(CallOutcome.Failed, $"HTTP {status}");
            }
            JsonElement body;
            try
            {
                body = JsonSerializer.Deserialize<JsonElement>(await response.Content.ReadAsByteArrayAsync(timeout.Token));
            }
            catch (JsonException)
            {
                return new CallResult(CallOutcome.Malformed, "the answer is not JSON");
            }
            var parsed = ChildrenParser.Parse(body, expectedChildren);
            return parsed.Children is { } children
                ? new CallResult(CallOutcome.Ok, "ok", children)
                : new CallResult(CallOutcome.Malformed, parsed.Problem!);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return new CallResult(CallOutcome.Transient, TimeoutReason);
        }
        catch (HttpRequestException ex)
        {
            return new CallResult(CallOutcome.Transient, $"connection failed ({ex.HttpRequestError})");
        }
    }

    /// <summary>429, 500 and above (including 529 overloaded), and 408: the same call may work later.</summary>
    public static bool IsTransient(HttpStatusCode status) =>
        status is HttpStatusCode.TooManyRequests or HttpStatusCode.RequestTimeout || (int)status >= 500;

    /// <summary>A retry-after of whole seconds, or an HTTP date; null when absent or unreadable.</summary>
    public static TimeSpan? RetryAfterOf(HttpResponseHeaders headers)
    {
        ArgumentNullException.ThrowIfNull(headers);
        if (headers.RetryAfter?.Delta is { } delta)
        {
            return delta;
        }
        if (headers.RetryAfter?.Date is { } date)
        {
            var wait = date - DateTimeOffset.UtcNow;
            return wait > TimeSpan.Zero ? wait : TimeSpan.Zero;
        }
        return headers.TryGetValues("retry-after", out var values)
            && double.TryParse(values.FirstOrDefault(), NumberStyles.Float, CultureInfo.InvariantCulture, out var seconds)
            && seconds >= 0
                ? TimeSpan.FromSeconds(seconds)
                : null;
    }

    /// <summary>A JSON body with a Content-Length, which reports when it has been written to the connection.</summary>
    private sealed class SignalingContent : HttpContent
    {
        private readonly byte[] _bytes;
        private readonly Action? _onSent;

        public SignalingContent(byte[] bytes, Action? onSent)
        {
            _bytes = bytes;
            _onSent = onSent;
            Headers.ContentType = new MediaTypeHeaderValue("application/json");
        }

        protected override async Task SerializeToStreamAsync(Stream stream, TransportContext? context)
        {
            await stream.WriteAsync(_bytes);
            await stream.FlushAsync();
            _onSent?.Invoke();
        }

        protected override bool TryComputeLength(out long length)
        {
            length = _bytes.Length;
            return true;
        }
    }
}

/// <summary>How long one Claude call may take (Anthropic:TimeoutSeconds).</summary>
public sealed record ClaudeClientOptions(TimeSpan Timeout)
{
    public const int DefaultTimeoutSeconds = 60;
    public const int MaxTimeoutSeconds = 120;

    /// <summary>The configured whole number of seconds, from 1 to 120; the default when unset or out of range.</summary>
    public static ClaudeClientOptions From(IConfiguration config)
    {
        ArgumentNullException.ThrowIfNull(config);
        var seconds = int.TryParse(config["Anthropic:TimeoutSeconds"], NumberStyles.None, CultureInfo.InvariantCulture, out var s)
            && s is >= 1 and <= MaxTimeoutSeconds
                ? s
                : DefaultTimeoutSeconds;
        return new ClaudeClientOptions(TimeSpan.FromSeconds(seconds));
    }
}
