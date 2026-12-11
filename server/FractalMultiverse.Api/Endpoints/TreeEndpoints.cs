using System.Security.Claims;
using System.Text.Json;
using FractalMultiverse.Api.Auth;
using FractalMultiverse.Api.Trees;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Options;
using JsonOptions = Microsoft.AspNetCore.Http.Json.JsonOptions;

namespace FractalMultiverse.Api.Endpoints;

/// <summary>
/// Trees and custom nodes, for the signed-in user only. Another user's tree or node gets 404,
/// exactly like one that doesn't exist. Every route here has an entry in
/// tests/security/authorization-matrix.ts.
/// </summary>
public static class TreeEndpoints
{
    /// <summary>Largest request body accepted: a seed of 1,200 characters fits many times over.</summary>
    public const long MaxRequestBytes = 64 * 1024;

    public static void MapTreeEndpoints(this RouteGroupBuilder api)
    {
        var trees = api.MapGroup("/trees").RequireAuthorization().WithMetadata(new RequestSizeLimitAttribute(MaxRequestBytes));

        trees.MapGet("", async (ClaimsPrincipal user, TreeService service, CancellationToken ct) =>
            Results.Ok(await service.ListAsync(UserId(user), ct)));

        trees.MapPost("", async (HttpRequest request, ClaimsPrincipal user, TreeService service, CancellationToken ct) =>
        {
            if (await ReadJsonAsync(request, ct) is not { } body)
            {
                return BadRequest("Send the tree's settings as a JSON object.");
            }
            var parsed = TreeRequests.ParseNewTree(body);
            if (parsed.Value is not { } settings)
            {
                return BadRequest(parsed.Error!);
            }
            var result = await service.CreateAsync(UserId(user), settings, ct);
            return result.Outcome == TreeOutcome.Ok
                ? Results.Created($"/api/trees/{result.Value!.Id}", result.Value)
                : Refusal(result);
        });

        trees.MapGet("/{treeId:guid}", async (Guid treeId, ClaimsPrincipal user, TreeService service, CancellationToken ct) =>
            await service.GetAsync(UserId(user), treeId, ct) is { } tree ? Results.Ok(tree) : Results.NotFound());

        trees.MapPatch("/{treeId:guid}", async (Guid treeId, HttpRequest request, ClaimsPrincipal user, TreeService service, CancellationToken ct) =>
        {
            if (await ReadJsonAsync(request, ct) is not { } body)
            {
                return BadRequest("Send the new title as a JSON object.");
            }
            var parsed = TreeRequests.ParseRename(body);
            if (parsed.Value is not { } title)
            {
                return BadRequest(parsed.Error!);
            }
            var result = await service.RenameAsync(UserId(user), treeId, title, ct);
            return result.Outcome == TreeOutcome.Ok ? Results.Ok(result.Value) : Refusal(result);
        });

        trees.MapDelete("/{treeId:guid}", async (Guid treeId, ClaimsPrincipal user, TreeService service, CancellationToken ct) =>
            await service.DeleteTreeAsync(UserId(user), treeId, ct) == TreeOutcome.Ok ? Results.NoContent() : Results.NotFound());

        trees.MapGet("/{treeId:guid}/export", async (Guid treeId, ClaimsPrincipal user, TreeService service, IOptions<JsonOptions> json, CancellationToken ct) =>
        {
            if (await service.GetAsync(UserId(user), treeId, ct) is not { } tree)
            {
                return Results.NotFound();
            }
            var bytes = JsonSerializer.SerializeToUtf8Bytes(tree, json.Value.SerializerOptions);
            return Results.File(bytes, "application/json", $"multiverse-tree-{tree.Id}.json");
        });

        trees.MapPost("/{treeId:guid}/nodes/{nodeId:guid}/children", async (Guid treeId, Guid nodeId, HttpRequest request, ClaimsPrincipal user, TreeService service, CancellationToken ct) =>
        {
            if (await ReadJsonAsync(request, ct) is not { } body)
            {
                return BadRequest("Send the node as a JSON object.");
            }
            var parsed = TreeRequests.ParseCustomNode(body);
            if (parsed.Value is not { } input)
            {
                return BadRequest(parsed.Error!);
            }
            var result = await service.AddCustomChildAsync(UserId(user), treeId, nodeId, input, ct);
            return result.Outcome == TreeOutcome.Ok
                ? Results.Created($"/api/trees/{treeId}", result.Value)
                : Refusal(result);
        });

        trees.MapDelete("/{treeId:guid}/nodes/{nodeId:guid}", async (Guid treeId, Guid nodeId, ClaimsPrincipal user, TreeService service, CancellationToken ct) =>
        {
            var result = await service.DeleteNodeAsync(UserId(user), treeId, nodeId, ct);
            return result.Outcome == TreeOutcome.Ok ? Results.NoContent() : Refusal(result);
        });
    }

    /// <summary>RequireAuthorization guarantees a signed-in user, whose ID is in the cookie.</summary>
    internal static Guid UserId(ClaimsPrincipal user) =>
        AppClaims.UserIdOf(user) ?? throw new InvalidOperationException("A signed-in request has no user ID.");

    private static IResult Refusal<T>(TreeResult<T> result) => result.Outcome switch
    {
        TreeOutcome.NotFound => Results.NotFound(),
        TreeOutcome.NoKey => Results.Problem(
            title: "Add your Anthropic API key in settings before creating trees or nodes.",
            statusCode: StatusCodes.Status403Forbidden),
        TreeOutcome.OverCap => Results.Problem(
            title: "Node limit reached",
            statusCode: StatusCodes.Status409Conflict,
            extensions: new Dictionary<string, object?>
            {
                ["error"] = Domain.NodeQuota.RefusalMessage(result.Requested, result.Remaining),
                ["requested"] = result.Requested,
                ["remaining"] = result.Remaining,
            }),
        TreeOutcome.TooDeep => BadRequest($"This node is already at the tree's depth of {result.Depth}, so it can't have children."),
        TreeOutcome.IsSeed => BadRequest("The seed node can't be deleted on its own. Delete the tree instead."),
        _ => throw new InvalidOperationException($"No response for {result.Outcome}."),
    };

    internal static IResult BadRequest(string message) => Results.Problem(title: message, statusCode: StatusCodes.Status400BadRequest);

    /// <summary>The request's JSON body, or null if it isn't JSON, is malformed or is too large.</summary>
    internal static async Task<JsonElement?> ReadJsonAsync(HttpRequest request, CancellationToken ct)
    {
        if (!request.HasJsonContentType())
        {
            return null;
        }
        try
        {
            using var doc = await JsonDocument.ParseAsync(request.Body, cancellationToken: ct);
            return doc.RootElement.Clone();
        }
        catch (JsonException)
        {
            return null;
        }
        catch (BadHttpRequestException)
        {
            return null;
        }
    }
}
