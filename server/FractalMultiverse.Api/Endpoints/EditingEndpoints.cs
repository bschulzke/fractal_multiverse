using System.Security.Claims;
using FractalMultiverse.Api.Domain;
using FractalMultiverse.Api.Trees;
using Microsoft.AspNetCore.Mvc;

namespace FractalMultiverse.Api.Endpoints;

/// <summary>
/// Editing, rerolling, pinning and keeping nodes (tests/acceptance/README.md, "Editing and regeneration"), for the
/// tree's owner only: anyone else gets 404. Every route here has an entry in tests/security/authorization-matrix.ts.
/// </summary>
public static class EditingEndpoints
{
    public static void MapEditingEndpoints(this RouteGroupBuilder api)
    {
        var nodes = api.MapGroup("/trees/{treeId:guid}/nodes/{nodeId:guid}").RequireAuthorization()
            .WithMetadata(new RequestSizeLimitAttribute(TreeEndpoints.MaxRequestBytes));

        nodes.MapPatch("", async (Guid treeId, Guid nodeId, HttpRequest request, ClaimsPrincipal user, EditingService service, CancellationToken ct) =>
        {
            var body = await TreeEndpoints.ReadJsonAsync(request, ct);
            if (body is null)
            {
                return TreeEndpoints.BadRequest("Send the request as a JSON object.");
            }
            var parsed = TreeRequests.ParseEdit(body.Value);
            if (parsed.Error is { } error)
            {
                return TreeEndpoints.BadRequest(error);
            }
            return Respond(await service.EditAsync(TreeEndpoints.UserId(user), treeId, nodeId, parsed.Value!, ct));
        });

        nodes.MapGet("/regeneration", async (Guid treeId, Guid nodeId, ClaimsPrincipal user, EditingService service, CancellationToken ct) =>
            await service.PreviewAsync(TreeEndpoints.UserId(user), treeId, nodeId, ct) is { } size
                ? Results.Ok(SizeBody(size))
                : Results.NotFound());

        nodes.MapPost("/reroll", async (Guid treeId, Guid nodeId, ClaimsPrincipal user, EditingService service, CancellationToken ct) =>
            Respond(await service.RerollAsync(TreeEndpoints.UserId(user), treeId, nodeId, ct)));

        nodes.MapPut("/pin", async (Guid treeId, Guid nodeId, ClaimsPrincipal user, EditingService service, CancellationToken ct) =>
            Respond(await service.PinAsync(TreeEndpoints.UserId(user), treeId, nodeId, true, ct)));

        nodes.MapDelete("/pin", async (Guid treeId, Guid nodeId, ClaimsPrincipal user, EditingService service, CancellationToken ct) =>
            Respond(await service.PinAsync(TreeEndpoints.UserId(user), treeId, nodeId, false, ct)));

        nodes.MapPost("/keep", async (Guid treeId, Guid nodeId, ClaimsPrincipal user, EditingService service, CancellationToken ct) =>
            Respond(await service.KeepAsync(TreeEndpoints.UserId(user), treeId, nodeId, ct)));
    }

    public static Dictionary<string, object?> SizeBody(RegenerationSize size)
    {
        ArgumentNullException.ThrowIfNull(size);
        return new()
        {
            ["projectedNodes"] = size.ProjectedNodes,
            ["projectedCalls"] = size.ProjectedCalls,
            ["removedNodes"] = size.RemovedNodes,
        };
    }

    public static IResult Respond(EditResult result)
    {
        ArgumentNullException.ThrowIfNull(result);
        return result.Outcome switch
        {
            EditOutcome.Accepted => Results.Json(AcceptedBody(result), statusCode: StatusCodes.Status202Accepted),
            EditOutcome.Ok => Results.Ok(result.Node),
            EditOutcome.Invalid => TreeEndpoints.BadRequest(result.Message!),
            _ => GenerationEndpoints.Respond(EditingService.ToGeneration(result)),
        };
    }

    public static Dictionary<string, object?> AcceptedBody(EditResult result)
    {
        ArgumentNullException.ThrowIfNull(result);
        var body = SizeBody(result.Size!);
        body["node"] = result.Node;
        return body;
    }
}
