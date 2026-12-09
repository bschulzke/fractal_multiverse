namespace FractalMultiverse.Api.Configuration;

/// <summary>
/// Settings that must never reach a real deployment. Checked before the app is built; any error stops it.
/// </summary>
public static class StartupChecks
{
    public const string AnthropicProductionUrl = "https://api.anthropic.com";
    public const int MinimumHmacSecretLength = 32;

    /// <summary>True where test-only settings (the fake sign-in provider, another Anthropic URL) are allowed.</summary>
    public static bool AllowsTestSettings(IHostEnvironment env) =>
        env.IsDevelopment() || env.IsEnvironment("Testing");

    public static IReadOnlyList<string> Validate(IConfiguration config, IHostEnvironment env)
    {
        ArgumentNullException.ThrowIfNull(config);
        ArgumentNullException.ThrowIfNull(env);

        var errors = new List<string>();
        if (!AllowsTestSettings(env))
        {
            if (config.GetSection("Auth:TestProvider").GetChildren().Any(c => !string.IsNullOrEmpty(c.Value)))
            {
                errors.Add(
                    $"Auth:TestProvider is set, but the test sign-in provider is allowed only in the Testing and " +
                    $"Development environments (this is {env.EnvironmentName}). Remove every Auth:TestProvider setting.");
            }

            var baseUrl = config["Anthropic:BaseUrl"];
            if (!string.IsNullOrEmpty(baseUrl) && baseUrl.TrimEnd('/') != AnthropicProductionUrl)
            {
                errors.Add(
                    $"Anthropic:BaseUrl must be {AnthropicProductionUrl} outside the Testing and Development " +
                    $"environments (this is {env.EnvironmentName}). Remove the setting to use the default.");
            }
        }

        var secret = config["ApiKeys:HmacSecret"];
        if (!string.IsNullOrEmpty(secret) && secret.Length < MinimumHmacSecretLength)
        {
            errors.Add($"ApiKeys:HmacSecret must be at least {MinimumHmacSecretLength} characters.");
        }

        return errors;
    }
}
