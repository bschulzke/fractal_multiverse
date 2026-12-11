using System.Text.Json;
using FractalMultiverse.Api.Domain;
using FractalMultiverse.Api.Trees;

namespace FractalMultiverse.Api.Generation;

/// <summary>One validated child from the model's answer: text trimmed and within SPEC.md's limits.</summary>
public sealed record GeneratedChild(string Title, string Summary, string TimeLabel, double TimeOffset, string Divergence);

/// <summary>The children, or why the answer can't be used. The reason is for logs and never holds model text.</summary>
public sealed record ParsedChildren(IReadOnlyList<GeneratedChild>? Children, string? Problem);

/// <summary>
/// Validates a Messages API answer (tests/acceptance/README.md, "Validation"). It is used only if
/// stop_reason is tool_use and it calls the generation tool with exactly the number of children asked for,
/// each with all five fields within the limits. Thinking and text blocks before the call are ignored, and
/// children are never parsed out of text.
/// </summary>
public static class ChildrenParser
{
    public static ParsedChildren Parse(JsonElement message, int expected)
    {
        if (message.ValueKind != JsonValueKind.Object)
        {
            return Fail("the answer is not a JSON object");
        }
        if (!message.TryGetProperty("stop_reason", out var stop) || stop.ValueKind != JsonValueKind.String || stop.GetString() != "tool_use")
        {
            return Fail("stop_reason is not tool_use");
        }
        if (!message.TryGetProperty("content", out var content) || content.ValueKind != JsonValueKind.Array)
        {
            return Fail("the answer has no content");
        }
        JsonElement? input = null;
        foreach (var block in content.EnumerateArray())
        {
            if (block.ValueKind == JsonValueKind.Object
                && Str(block, "type") == "tool_use"
                && Str(block, "name") == GenerationPrompt.ToolName
                && block.TryGetProperty("input", out var i))
            {
                input = i;
                break;
            }
        }
        if (input is not { ValueKind: JsonValueKind.Object } args)
        {
            return Fail("no call to the generation tool");
        }
        if (!args.TryGetProperty("children", out var children) || children.ValueKind != JsonValueKind.Array)
        {
            return Fail("the call has no children array");
        }
        if (children.GetArrayLength() != expected)
        {
            return Fail($"{children.GetArrayLength()} children instead of {expected}");
        }

        var result = new List<GeneratedChild>(expected);
        var index = 0;
        foreach (var child in children.EnumerateArray())
        {
            index++;
            if (child.ValueKind != JsonValueKind.Object)
            {
                return Fail($"child {index} is not an object");
            }
            var title = Text(child, "title", Limits.Title);
            var summary = Text(child, "summary", Limits.Summary);
            var timeLabel = Text(child, "timeLabel", Limits.TimeLabel);
            var divergence = Text(child, "divergence", Limits.Divergence);
            if (title is null || summary is null || timeLabel is null || divergence is null)
            {
                return Fail($"child {index} has a missing, non-text or too-long field");
            }
            if (title.Length == 0)
            {
                return Fail($"child {index} has an empty title");
            }
            if (!child.TryGetProperty("timeOffset", out var offset) || offset.ValueKind != JsonValueKind.Number
                || !offset.TryGetDouble(out var years) || !double.IsFinite(years))
            {
                return Fail($"child {index} has no numeric timeOffset");
            }
            result.Add(new GeneratedChild(title, summary, timeLabel, years, divergence));
        }
        return new ParsedChildren(result, null);
    }

    private static ParsedChildren Fail(string problem) => new(null, problem);

    private static string? Str(JsonElement obj, string name) =>
        obj.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    /// <summary>The trimmed string, or null if it is missing, not a string, or over the limit in characters.</summary>
    private static string? Text(JsonElement obj, string name, int maxLength)
    {
        var text = Str(obj, name)?.Trim();
        return text is not null && TreeRequests.TextLength(text) <= maxLength ? text : null;
    }
}
