using FractalMultiverse.Api.Logging;
using FsCheck;
using FsCheck.Fluent;
using FsCheck.Xunit;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

namespace FractalMultiverse.Tests;

/// <summary>The sk-ant- log filter (SPEC.md, "Handling rules").</summary>
public class KeyRedactorTests
{
    private const string KeyChars = "abcXYZ019_-";

    /// <summary>
    /// Text built from fragments that look like parts of a key, so the generator often produces
    /// prefixes split, repeated, overlapping or in mixed case, not just random characters.
    /// </summary>
    private static Arbitrary<string> KeyishText() =>
        Gen.Elements("sk-", "ant-", "sk-ant-", "SK-ANT-", "Sk-AnT-", "s", "k", "-", "a", "n", "t", "_", "x9", " ", "\n", "é", "[REDACTED]", "sk-ant-api03-AbC_d-9")
            .ArrayOf()
            .Select(parts => string.Concat(parts))
            .ToArbitrary();

    /// <summary>Near misses: the same fragments without the whole prefix ("sk-an", "sk_ant-", "ant-sk-", …).</summary>
    private static Arbitrary<string> NearMissText() =>
        Gen.Elements("sk-", "ant-", "sk-an", "sk_ant-", "skant-", "S", "K", "-", "a", "n", "t", "x9", " ", "\n", "[REDACTED]")
            .ArrayOf()
            .Select(parts => string.Concat(parts))
            .Where(text => !HasKeyPrefix(text))
            .ToArbitrary();

    private static Arbitrary<string> KeyBody() =>
        Gen.Elements(KeyChars.ToCharArray()).NonEmptyListOf()
            .Select(chars => new string([.. chars]))
            .ToArbitrary();

    private static bool HasKeyPrefix(string s) => s.Contains("sk-ant-", StringComparison.OrdinalIgnoreCase);

    [Property(MaxTest = 2000)]
    public Property NoOutputContainsTheKeyPrefixInAnyCase() =>
        Prop.ForAll(KeyishText(), text => !HasKeyPrefix(KeyRedactor.Redact(text)));

    [Property(MaxTest = 500)]
    public Property NoOutputOfArbitraryTextContainsTheKeyPrefix(NonNull<string> prefix, NonNull<string> suffix) =>
        Prop.ForAll(KeyBody(), body => !HasKeyPrefix(KeyRedactor.Redact(prefix.Get + "sk-ant-" + body + suffix.Get)));

    [Property(MaxTest = 1000)]
    public Property TextWithoutTheKeyPrefixIsUnchanged() =>
        Prop.ForAll(NearMissText(), text => KeyRedactor.Redact(text) == text);

    [Property(MaxTest = 500)]
    public Property AnEmbeddedKeyIsRemovedWhole() =>
        Prop.ForAll(KeyBody(), body =>
        {
            var key = "sk-ant-FIXTURE-" + body;
            var redacted = KeyRedactor.Redact($"upstream said: invalid key {key}. Try again.");
            return redacted == $"upstream said: invalid key {KeyRedactor.Replacement}. Try again.";
        });

    [Fact]
    public void NullAndEmptyBecomeEmpty()
    {
        Assert.Equal("", KeyRedactor.Redact(null));
        Assert.Equal("", KeyRedactor.Redact(""));
    }

    [Fact]
    public void TheLogFormatterRedactsTheMessageAndTheException()
    {
        const string key = "sk-ant-FIXTURE-0123456789abcdef";
        var exception = new InvalidOperationException($"upstream rejected {key}", new HttpRequestException($"inner {key}"));
        var entry = new LogEntry<string>(LogLevel.Error, "Test.Category", new EventId(7), $"message with {key}", exception,
            (state, _) => state);
        using var output = new StringWriter();

        new RedactingConsoleFormatter().Write(entry, null, output);

        var text = output.ToString();
        Assert.DoesNotContain("sk-ant-", text, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("message with [REDACTED]", text, StringComparison.Ordinal);
        Assert.Contains("upstream rejected [REDACTED]", text, StringComparison.Ordinal);
        Assert.Contains("inner [REDACTED]", text, StringComparison.Ordinal);
        Assert.Contains("Test.Category", text, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData(LogLevel.Trace, "trce")]
    [InlineData(LogLevel.Debug, "dbug")]
    [InlineData(LogLevel.Information, "info")]
    [InlineData(LogLevel.Warning, "warn")]
    [InlineData(LogLevel.Error, "fail")]
    [InlineData(LogLevel.Critical, "crit")]
    [InlineData(LogLevel.None, "none")]
    public void EachLogLineIsLevelCategoryEventIdThenMessage(LogLevel level, string label)
    {
        Assert.Equal($"{label}: Fm.Category[42] key check failed{Environment.NewLine}", Format(level, "key check failed", null));
    }

    [Fact]
    public void AnExceptionGoesOnTheLinesAfterItsMessage()
    {
        var exception = new InvalidOperationException("boom");
        Assert.Equal($"fail: Fm.Category[42] {Environment.NewLine}{exception}{Environment.NewLine}", Format(LogLevel.Error, "", exception));
    }

    [Fact]
    public void AnEntryWithNeitherMessageNorExceptionWritesNothing()
    {
        Assert.Equal("", Format(LogLevel.Information, "", null));
    }

    private static string Format(LogLevel level, string message, Exception? exception)
    {
        var entry = new LogEntry<string>(level, "Fm.Category", new EventId(42), message, exception, (state, _) => state);
        using var output = new StringWriter();
        new RedactingConsoleFormatter().Write(entry, null, output);
        return output.ToString();
    }

    [Property(MaxTest = 300)]
    public Property TheLogFormatterNeverWritesTheKeyPrefix() =>
        Prop.ForAll(KeyishText(), KeyishText(), (message, exceptionMessage) =>
        {
            var entry = new LogEntry<string>(LogLevel.Information, "c", default, message, new InvalidOperationException(exceptionMessage),
                (state, _) => state);
            using var output = new StringWriter();
            new RedactingConsoleFormatter().Write(entry, null, output);
            return !HasKeyPrefix(output.ToString());
        });
}
