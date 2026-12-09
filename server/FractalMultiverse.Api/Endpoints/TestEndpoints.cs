namespace FractalMultiverse.Api.Endpoints;

public sealed record RoutedEndpoint(string Method, string Route);

/// <summary>Endpoints that exist only in the Testing environment.</summary>
public static class TestEndpoints
{
    /// <summary>
    /// GET /api/test/endpoints: every routed endpoint, read from the app's own endpoint data sources,
    /// one entry per HTTP method ("*" when it accepts any). The route-inventory test checks each
    /// against the authorization matrix.
    /// </summary>
    public static void MapTestEndpoints(this RouteGroupBuilder api) =>
        api.MapGet("/test/endpoints", (EndpointDataSource endpoints) => Results.Ok(List(endpoints)));

    public static List<RoutedEndpoint> List(EndpointDataSource source)
    {
        ArgumentNullException.ThrowIfNull(source);
        var result = new List<RoutedEndpoint>();
        foreach (var endpoint in source.Endpoints.OfType<RouteEndpoint>())
        {
            var raw = endpoint.RoutePattern.RawText ?? "";
            var route = raw.StartsWith('/') ? raw : "/" + raw;
            var methods = endpoint.Metadata.GetMetadata<IHttpMethodMetadata>()?.HttpMethods;
            if (methods is null || methods.Count == 0)
            {
                result.Add(new RoutedEndpoint("*", route));
                continue;
            }
            result.AddRange(methods.Select(m => new RoutedEndpoint(m, route)));
        }
        return result;
    }
}
