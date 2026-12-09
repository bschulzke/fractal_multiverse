using System.Net;

namespace FractalMultiverse.Api.ApiKeys;

public enum KeyCheck
{
    /// <summary>The Anthropic API accepted the key.</summary>
    Valid,
    /// <summary>The Anthropic API refused the key (401 or 403).</summary>
    Rejected,
    /// <summary>The Anthropic API failed or couldn't be reached, so the key's validity is unknown.</summary>
    Unavailable,
}

public interface IAnthropicKeyValidator
{
    Task<KeyCheck> CheckAsync(string key, CancellationToken ct);
}

/// <summary>
/// Confirms a key works with one models-list request, which uses no tokens. Never logs or returns
/// the response body: an upstream error message can contain the key.
/// </summary>
public sealed partial class AnthropicKeyValidator(HttpClient http, ILogger<AnthropicKeyValidator> logger) : IAnthropicKeyValidator
{
    public const string ApiVersion = "2023-06-01";

    public async Task<KeyCheck> CheckAsync(string key, CancellationToken ct)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, new Uri("v1/models", UriKind.Relative));
        request.Headers.Add("x-api-key", key);
        request.Headers.Add("anthropic-version", ApiVersion);
        try
        {
            using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
            if (response.IsSuccessStatusCode)
            {
                return KeyCheck.Valid;
            }
            if (response.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
            {
                return KeyCheck.Rejected;
            }
            LogUpstreamStatus(logger, (int)response.StatusCode);
            return KeyCheck.Unavailable;
        }
        catch (HttpRequestException ex)
        {
            LogUpstreamUnreachable(logger, ex.HttpRequestError);
            return KeyCheck.Unavailable;
        }
        catch (TaskCanceledException) when (!ct.IsCancellationRequested)
        {
            LogUpstreamTimeout(logger);
            return KeyCheck.Unavailable;
        }
    }

    [LoggerMessage(Level = LogLevel.Warning, Message = "Anthropic API key check failed with HTTP {Status}")]
    private static partial void LogUpstreamStatus(ILogger logger, int status);

    [LoggerMessage(Level = LogLevel.Warning, Message = "Anthropic API key check couldn't reach the API ({Error})")]
    private static partial void LogUpstreamUnreachable(ILogger logger, HttpRequestError error);

    [LoggerMessage(Level = LogLevel.Warning, Message = "Anthropic API key check timed out")]
    private static partial void LogUpstreamTimeout(ILogger logger);
}
