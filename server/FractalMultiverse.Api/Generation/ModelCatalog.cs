using System.Globalization;
using System.Text.Json;
using FractalMultiverse.Api.ApiKeys;
using FractalMultiverse.Api.Domain;

namespace FractalMultiverse.Api.Generation;

public interface IModelCatalog
{
    /// <summary>The newest model ID of the family, or null if the models list can't be read and none is cached.</summary>
    Task<string?> NewestAsync(ModelFamily family, string key, CancellationToken ct);
}

/// <summary>
/// Maps each family to its newest model by created_at in GET /v1/models (SPEC.md, "Models"), so new releases
/// need no deploy. The list is read at most once a day, with the key of whichever job needs it first; until a
/// read succeeds, a failed read is tried again on the next job. A list that can't be refreshed stays in use.
/// </summary>
public sealed class ModelCatalog(HttpClient http, TimeProvider clock) : IModelCatalog, IDisposable
{
    public static readonly TimeSpan RefreshAfter = TimeSpan.FromDays(1);

    private readonly SemaphoreSlim _gate = new(1, 1);
    private IReadOnlyDictionary<ModelFamily, string>? _newest;
    private DateTimeOffset _readAt;

    public async Task<string?> NewestAsync(ModelFamily family, string key, CancellationToken ct)
    {
        if (Fresh() is { } cached)
        {
            return cached.GetValueOrDefault(family);
        }
        await _gate.WaitAsync(ct);
        try
        {
            if (Fresh() is { } readMeanwhile)
            {
                return readMeanwhile.GetValueOrDefault(family);
            }
            if (await ReadAsync(key, ct) is { } read)
            {
                _newest = read;
                _readAt = clock.GetUtcNow();
            }
            return _newest?.GetValueOrDefault(family);
        }
        finally
        {
            _gate.Release();
        }
    }

    public void Dispose() => _gate.Dispose();

    private IReadOnlyDictionary<ModelFamily, string>? Fresh() =>
        _newest is not null && clock.GetUtcNow() - _readAt < RefreshAfter ? _newest : null;

    private async Task<IReadOnlyDictionary<ModelFamily, string>?> ReadAsync(string key, CancellationToken ct)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, new Uri("v1/models?limit=1000", UriKind.Relative));
        request.Headers.Add("x-api-key", key);
        request.Headers.Add("anthropic-version", AnthropicKeyValidator.ApiVersion);
        try
        {
            using var response = await http.SendAsync(request, ct);
            if (!response.IsSuccessStatusCode)
            {
                return null;
            }
            using var doc = await JsonDocument.ParseAsync(await response.Content.ReadAsStreamAsync(ct), cancellationToken: ct);
            return Newest(doc.RootElement);
        }
        catch (HttpRequestException)
        {
            return null;
        }
        catch (JsonException)
        {
            return null;
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return null;
        }
    }

    /// <summary>The newest model of each family by created_at in a models-list response; null if it lists none.</summary>
    public static IReadOnlyDictionary<ModelFamily, string>? Newest(JsonElement list)
    {
        if (list.ValueKind != JsonValueKind.Object || !list.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.Array)
        {
            return null;
        }
        var best = new Dictionary<ModelFamily, (string Id, DateTimeOffset Created)>();
        foreach (var model in data.EnumerateArray())
        {
            if (model.ValueKind != JsonValueKind.Object
                || !model.TryGetProperty("id", out var idValue) || idValue.ValueKind != JsonValueKind.String
                || !model.TryGetProperty("created_at", out var createdValue) || createdValue.ValueKind != JsonValueKind.String
                || !DateTimeOffset.TryParse(createdValue.GetString(), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var created))
            {
                continue;
            }
            var id = idValue.GetString()!;
            if (FamilyOf(id) is { } family && (!best.TryGetValue(family, out var current) || created > current.Created))
            {
                best[family] = (id, created);
            }
        }
        return best.Count == 0 ? null : best.ToDictionary(p => p.Key, p => p.Value.Id);
    }

    /// <summary>The family a model ID belongs to, by the family's name in it ("claude-sonnet-5-5": Sonnet).</summary>
    public static ModelFamily? FamilyOf(string id)
    {
        ArgumentNullException.ThrowIfNull(id);
        foreach (var family in Enum.GetValues<ModelFamily>())
        {
            if (id.Contains(family.ToString(), StringComparison.OrdinalIgnoreCase))
            {
                return family;
            }
        }
        return null;
    }
}
