using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Logging.Console;

namespace FractalMultiverse.Api.Logging;

/// <summary>Removes anything that looks like an Anthropic API key ("sk-ant-…") from text.</summary>
public static partial class KeyRedactor
{
    public const string Replacement = "[REDACTED]";

    // The prefix in any letter case, then every character a key can contain.
    [GeneratedRegex("sk-ant-[A-Za-z0-9_-]*", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex KeyPattern();

    public static string Redact(string? text) =>
        string.IsNullOrEmpty(text) ? text ?? "" : KeyPattern().Replace(text, Replacement);
}

/// <summary>
/// The only log output the app writes: one line per entry (plus the exception, if any), with the whole
/// text, message and exception alike, passed through <see cref="KeyRedactor"/> before it is written.
/// </summary>
public sealed class RedactingConsoleFormatter : ConsoleFormatter
{
    public const string FormatterName = "redacting";

    public RedactingConsoleFormatter() : base(FormatterName)
    {
    }

    public override void Write<TState>(in LogEntry<TState> logEntry, IExternalScopeProvider? scopeProvider, TextWriter textWriter)
    {
        ArgumentNullException.ThrowIfNull(textWriter);
        var message = logEntry.Formatter?.Invoke(logEntry.State, logEntry.Exception);
        if (string.IsNullOrEmpty(message) && logEntry.Exception is null)
        {
            return;
        }

        var line = new StringBuilder()
            .Append(LevelLabel(logEntry.LogLevel)).Append(": ")
            .Append(logEntry.Category).Append('[').Append(logEntry.EventId.Id).Append("] ")
            .Append(message);
        if (logEntry.Exception is not null)
        {
            line.AppendLine().Append(logEntry.Exception);
        }
        textWriter.WriteLine(KeyRedactor.Redact(line.ToString()));
    }

    private static string LevelLabel(LogLevel level) => level switch
    {
        LogLevel.Trace => "trce",
        LogLevel.Debug => "dbug",
        LogLevel.Information => "info",
        LogLevel.Warning => "warn",
        LogLevel.Error => "fail",
        LogLevel.Critical => "crit",
        _ => "none",
    };
}
