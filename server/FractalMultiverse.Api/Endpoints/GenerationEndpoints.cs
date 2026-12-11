using System.Security.Claims;
using System.Text.Json;
using FractalMultiverse.Api.Data;
using FractalMultiverse.Api.Generation;
using FractalMultiverse.Api.Trees;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using JsonOptions = Microsoft.AspNetCore.Http.Json.JsonOptions;

namespace FractalMultiverse.Api.Endpoints;

/// <summary>
/// Starting, expanding and retrying generation, and the tree's live updates (tests/acceptance/README.md,
/// "Generation"), for the tree's owner only: anyone else gets 404. Every route here has an entry in
/// tests/security/authorization-matrix.ts.
/// </summary>
public static class GenerationEndpoints
{
    /// <summary>A comment line this often keeps idle proxies and browsers from closing the stream.</summary>
    public static readonly TimeSpan KeepAlive = TimeSpan.FromSeconds(15);

    public static void MapGenerationEndpoints(this RouteGroupBuilder api)
    {
        var trees = api.MapGroup("/trees").RequireAuthorization();

        trees.MapPost("/{treeId:guid}/generate", async (Guid treeId, HttpRequest request, ClaimsPrincipal user, GenerationService service, CancellationToken ct) =>
        {
            JsonElement? body = null;
            if (request.HasJsonContentType())
            {
                body = await TreeEndpoints.ReadJsonAsync(request, ct);
                if (body is null)
                {
                    return TreeEndpoints.BadRequest("Send the request as a JSON object.");
                }
            }
            var parsed = GenerationService.ParseStart(body);
            if (parsed.Error is { } error)
            {
                return TreeEndpoints.BadRequest(error);
            }
            return Respond(await service.StartAsync(TreeEndpoints.UserId(user), treeId, parsed.Value, ct));
        }).WithMetadata(new RequestSizeLimitAttribute(TreeEndpoints.MaxRequestBytes));

        trees.MapPost("/{treeId:guid}/nodes/{nodeId:guid}/expand", async (Guid treeId, Guid nodeId, ClaimsPrincipal user, GenerationService service, CancellationToken ct) =>
            Respond(await service.ExpandAsync(TreeEndpoints.UserId(user), treeId, nodeId, ct)))
            .WithMetadata(new RequestSizeLimitAttribute(TreeEndpoints.MaxRequestBytes));

        trees.MapPost("/{treeId:guid}/nodes/{nodeId:guid}/retry", async (Guid treeId, Guid nodeId, ClaimsPrincipal user, GenerationService service, CancellationToken ct) =>
            Respond(await service.RetryAsync(TreeEndpoints.UserId(user), treeId, nodeId, ct)))
            .WithMetadata(new RequestSizeLimitAttribute(TreeEndpoints.MaxRequestBytes));

        trees.MapGet("/{treeId:guid}/events", StreamEventsAsync);
    }

    public static IResult Respond(GenerationResult result)
    {
        ArgumentNullException.ThrowIfNull(result);
        return result.Outcome switch
        {
            GenerationOutcome.Accepted => Results.Json(result.Projection, statusCode: StatusCodes.Status202Accepted),
            GenerationOutcome.NotFound => Results.NotFound(),
            GenerationOutcome.NoKey => Results.Problem(
                title: "Add your Anthropic API key in settings before generating.",
                statusCode: StatusCodes.Status403Forbidden),
            GenerationOutcome.OverCap => Results.Problem(
                title: "Node limit reached",
                statusCode: StatusCodes.Status409Conflict,
                extensions: new Dictionary<string, object?>
                {
                    ["error"] = Domain.NodeQuota.RefusalMessage(result.Requested, result.Remaining),
                    ["requested"] = result.Requested,
                    ["remaining"] = result.Remaining,
                }),
            GenerationOutcome.TooDeep => TreeEndpoints.BadRequest($"This node is already at the tree's depth of {result.Depth}, so it can't have children."),
            GenerationOutcome.Conflict => Results.Problem(
                title: result.Message,
                statusCode: StatusCodes.Status409Conflict,
                extensions: new Dictionary<string, object?> { ["error"] = result.Message }),
            _ => throw new InvalidOperationException($"No response for {result.Outcome}."),
        };
    }

    /// <summary>
    /// Server-sent events: `event: node` with the node, each time one of the tree's nodes is added or changes.
    /// Each event reads the node as it is now, so a stream that falls behind still ends on the latest state.
    /// </summary>
    private static async Task<IResult> StreamEventsAsync(
        Guid treeId, HttpContext http, ClaimsPrincipal user, AppDbContext db, TreeService trees, TreeEventHub hub,
        IOptions<JsonOptions> json, CancellationToken ct)
    {
        var userId = TreeEndpoints.UserId(user);
        if (!await db.Trees.AnyAsync(t => t.Id == treeId && t.UserId == userId, ct))
        {
            return Results.NotFound();
        }
        // Subscribe before answering, so no change made after the client sees the stream open is missed.
        using var subscription = hub.Subscribe(treeId);
        var response = http.Response;
        response.ContentType = "text/event-stream";
        // no-transform: proxies (Caddy's encode) leave the stream uncompressed, so each event goes out as it's written.
        response.Headers.CacheControl = "no-cache, no-transform";
        response.Headers["X-Accel-Buffering"] = "no";
        await response.WriteAsync(": connected\n\n", ct);
        await response.Body.FlushAsync(ct);

        try
        {
            while (!ct.IsCancellationRequested)
            {
                using var wait = CancellationTokenSource.CreateLinkedTokenSource(ct);
                wait.CancelAfter(KeepAlive);
                bool more;
                try
                {
                    more = await subscription.Changes.WaitToReadAsync(wait.Token);
                }
                catch (OperationCanceledException) when (!ct.IsCancellationRequested)
                {
                    await response.WriteAsync(": keep-alive\n\n", ct);
                    await response.Body.FlushAsync(ct);
                    continue;
                }
                if (!more)
                {
                    break;
                }
                while (subscription.Changes.TryRead(out var nodeId))
                {
                    if (await trees.GetNodeAsync(treeId, nodeId, ct) is { } node)
                    {
                        await response.WriteAsync(Event("node", JsonSerializer.Serialize(node, json.Value.SerializerOptions)), ct);
                    }
                }
                await response.Body.FlushAsync(ct);
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            // The client went away.
        }
        return Results.Empty;
    }

    /// <summary>One event in the text/event-stream format. The data is one line of JSON.</summary>
    public static string Event(string name, string data)
    {
        ArgumentNullException.ThrowIfNull(data);
        return $"event: {name}\ndata: {data.Replace("\n", "\ndata: ", StringComparison.Ordinal)}\n\n";
    }
}
