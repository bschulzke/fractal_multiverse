using FractalMultiverse.Api.Configuration;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;

namespace FractalMultiverse.Tests;

public class StartupChecksTests
{
    private sealed class Env(string name) : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = name;
        public string ApplicationName { get; set; } = "test";
        public string ContentRootPath { get; set; } = "";
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }

    private static IReadOnlyList<string> Check(string environment, params (string Key, string Value)[] settings)
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(settings.Select(s => new KeyValuePair<string, string?>(s.Key, s.Value)))
            .Build();
        return StartupChecks.Validate(config, new Env(environment));
    }

    [Theory]
    [InlineData("Production")]
    [InlineData("Staging")]
    public void OutsideTestingTheTestProviderIsRefused(string environment)
    {
        var errors = Check(environment, ("Auth:TestProvider:InternalUrl", "http://fake-oauth:9100"));
        Assert.Contains(errors, e => e.Contains("Auth:TestProvider", StringComparison.Ordinal));
    }

    [Theory]
    [InlineData("http://fake-anthropic:9200")]
    [InlineData("http://api.anthropic.com")]
    [InlineData("https://api.anthropic.com.example.test")]
    [InlineData("https://api.anthropic.com:8443")]
    [InlineData("https://API.anthropic.com")]
    public void InProductionAnyOtherAnthropicUrlIsRefused(string url)
    {
        Assert.Contains(Check("Production", ("Anthropic:BaseUrl", url)), e => e.Contains("Anthropic:BaseUrl", StringComparison.Ordinal));
    }

    [Theory]
    [InlineData("https://api.anthropic.com")]
    [InlineData("https://api.anthropic.com/")]
    [InlineData("")]
    public void InProductionTheRealAnthropicUrlOrNoneIsAccepted(string url)
    {
        Assert.Empty(Check("Production", ("Anthropic:BaseUrl", url), ("ApiKeys:HmacSecret", new string('x', 32))));
    }

    [Theory]
    [InlineData("Testing")]
    [InlineData("Development")]
    public void TestingAndDevelopmentAllowTheFakes(string environment)
    {
        Assert.Empty(Check(environment,
            ("Auth:TestProvider:PublicUrl", "http://localhost:9100"),
            ("Anthropic:BaseUrl", "http://fake-anthropic:9200")));
    }

    [Fact]
    public void AShortHmacSecretIsRefusedEverywhere()
    {
        Assert.Contains(Check("Testing", ("ApiKeys:HmacSecret", new string('x', 31))), e => e.Contains("ApiKeys:HmacSecret", StringComparison.Ordinal));
    }
}
