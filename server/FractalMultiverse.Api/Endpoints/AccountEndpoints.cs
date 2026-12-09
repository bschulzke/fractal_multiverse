using System.Security.Claims;
using System.Text.Json;
using FractalMultiverse.Api.ApiKeys;
using FractalMultiverse.Api.Auth;
using FractalMultiverse.Api.Data;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;

namespace FractalMultiverse.Api.Endpoints;

public sealed record MeResponse(Guid Id, string Email, string Provider, DateTimeOffset? ActivatedAt);

public sealed record ApiKeyResponse(string Hint, DateTimeOffset ValidatedAt);

/// <summary>
/// Sign-in, the current user, and the account's API key. Every route here has an entry in
/// tests/security/authorization-matrix.ts.
/// </summary>
public static class AccountEndpoints
{
    /// <summary>Largest request body accepted when registering a key.</summary>
    public const long MaxKeyRequestBytes = 8 * 1024;

    public static void MapAccountEndpoints(this RouteGroupBuilder api)
    {
        // Public: starts sign-in with a configured provider.
        api.MapGet("/auth/signin/{provider}", (string provider, SignInProviders providers, KeyedHasher hasher) =>
        {
            var scheme = providers.SchemeFor(provider);
            if (scheme is null)
            {
                return Results.NotFound();
            }
            if (!hasher.IsConfigured)
            {
                return Unavailable("Sign-in isn't available right now.");
            }
            return Results.Challenge(new AuthenticationProperties { RedirectUri = "/" }, [scheme]);
        });

        // Signed-in users, on their own account only.
        api.MapPost("/auth/signout", async (HttpContext http, AccountService accounts, CancellationToken ct) =>
        {
            if (AppClaims.SessionIdOf(http.User) is { } sessionId)
            {
                await accounts.EndSessionAsync(sessionId, ct);
            }
            await http.SignOutAsync(CookieAuthenticationDefaults.AuthenticationScheme);
            return Results.NoContent();
        }).RequireAuthorization();

        api.MapGet("/me", async (ClaimsPrincipal principal, AppDbContext db, CancellationToken ct) =>
        {
            var userId = AppClaims.UserIdOf(principal);
            var me = await db.Users
                .Where(u => u.Id == userId)
                .Select(u => new { u.Id, u.Email, u.Provider, u.ActivatedAt })
                .SingleOrDefaultAsync(ct);
            return me is null
                ? Results.Unauthorized()
                : Results.Ok(new MeResponse(me.Id, me.Email, me.Provider.ToString().ToLowerInvariant(), me.ActivatedAt));
        }).RequireAuthorization();

        // Owner only: anyone else, and any account that doesn't exist, gets 404.
        var key = api.MapGroup("/accounts/{accountId:guid}").RequireAuthorization();

        key.MapGet("/api-key", async (Guid accountId, ClaimsPrincipal principal, AppDbContext db, CancellationToken ct) =>
        {
            if (!IsOwner(principal, accountId))
            {
                return Results.NotFound();
            }
            var row = await db.ApiKeys
                .Where(k => k.UserId == accountId)
                .Select(k => new ApiKeyResponse(k.KeyHint, k.ValidatedAt))
                .SingleOrDefaultAsync(ct);
            return row is null ? Results.NotFound() : Results.Ok(row);
        });

        key.MapPut("/api-key", async (Guid accountId, HttpRequest request, ClaimsPrincipal principal, KeyedHasher hasher, ApiKeyService keys, CancellationToken ct) =>
        {
            if (!IsOwner(principal, accountId))
            {
                return Results.NotFound();
            }
            if (!hasher.IsConfigured)
            {
                return Unavailable("Key registration isn't available right now.");
            }

            var submitted = await ReadKeyAsync(request, ct);
            if (submitted is null)
            {
                return Problem(StatusCodes.Status400BadRequest, "Send a JSON body with your key in a \"key\" field.");
            }

            var result = await keys.RegisterAsync(accountId, submitted.Trim(), ct);
            return result.Outcome switch
            {
                KeyRegistrationOutcome.Registered => Results.Ok(new ApiKeyResponse(result.Hint!, result.ValidatedAt!.Value)),
                KeyRegistrationOutcome.Malformed => Problem(StatusCodes.Status400BadRequest, "That doesn't look like an Anthropic API key."),
                KeyRegistrationOutcome.Rejected => Problem(StatusCodes.Status400BadRequest, "The Anthropic API didn't accept this key. Check it in the Anthropic Console and try again."),
                KeyRegistrationOutcome.Conflict => Problem(StatusCodes.Status409Conflict, "This key is already registered to another account. Create a separate key for this app."),
                _ => Problem(StatusCodes.Status502BadGateway, "We couldn't reach the Anthropic API to check your key. Please try again in a few minutes."),
            };
        }).WithMetadata(new RequestSizeLimitAttribute(MaxKeyRequestBytes));

        key.MapDelete("/api-key", async (Guid accountId, ClaimsPrincipal principal, ApiKeyService keys, CancellationToken ct) =>
        {
            if (!IsOwner(principal, accountId))
            {
                return Results.NotFound();
            }
            await keys.DeleteAsync(accountId, ct);
            return Results.NoContent();
        });
    }

    private static bool IsOwner(ClaimsPrincipal principal, Guid accountId) =>
        AppClaims.UserIdOf(principal) is { } userId && userId == accountId;

    /// <summary>The "key" string from a JSON object body; null for anything else. Other fields are ignored.</summary>
    private static async Task<string?> ReadKeyAsync(HttpRequest request, CancellationToken ct)
    {
        if (!request.HasJsonContentType())
        {
            return null;
        }
        try
        {
            using var body = await JsonDocument.ParseAsync(request.Body, cancellationToken: ct);
            return body.RootElement.ValueKind == JsonValueKind.Object
                && body.RootElement.TryGetProperty("key", out var key)
                && key.ValueKind == JsonValueKind.String
                    ? key.GetString()
                    : null;
        }
        catch (JsonException)
        {
            return null;
        }
        catch (BadHttpRequestException)
        {
            // Over the size limit, or the client stopped sending.
            return null;
        }
    }

    private static IResult Problem(int status, string title) => Results.Problem(title: title, statusCode: status);

    private static IResult Unavailable(string title) => Problem(StatusCodes.Status503ServiceUnavailable, title);
}
