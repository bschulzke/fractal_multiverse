using System.Text.Json;
using FractalMultiverse.Api.Domain;

namespace FractalMultiverse.Api.Trees;

/// <summary>Validated settings for a new tree.</summary>
public sealed record NewTree(
    string Title,
    string Seed,
    int Breadth,
    int Depth,
    TimeMode TimeMode,
    double TimeStep,
    double MinJump,
    double MaxJump,
    int Tone,
    GenerationMode GenerationMode,
    ModelFamily Model);

/// <summary>Validated content for a custom node. A null time offset means "the parent's".</summary>
public sealed record NewCustomNode(string Title, string Summary, string TimeLabel, double? TimeOffset, string Divergence);

/// <summary>A validated edit: the version it was made from, and the fields to change (null: unchanged).</summary>
public sealed record NodeEdit(int Version, string? Title, string? Summary, string? TimeLabel, double? TimeOffset, string? Divergence);

/// <summary>A parsed request: a value, or the message saying why it was refused.</summary>
public sealed record Parsed<T>(T? Value, string? Error) where T : class;

internal static class Parsed
{
    public static Parsed<T> Ok<T>(T value) where T : class => new(value, null);
    public static Parsed<T> Fail<T>(string error) where T : class => new(null, error);
}

/// <summary>
/// Parses and validates request bodies for trees and nodes. Only the fields listed are read:
/// server-owned fields (IDs, owner, counts, timestamps, origin, status…) are ignored. Lengths
/// count characters (Unicode code points), as Postgres does for varchar. Text is trimmed, and
/// required text can't be empty or whitespace only. JSON null counts as missing.
/// </summary>
public static class TreeRequests
{
    public static Parsed<NewTree> ParseNewTree(JsonElement body)
    {
        if (body.ValueKind != JsonValueKind.Object)
        {
            return Parsed.Fail<NewTree>("Send the tree's settings as a JSON object.");
        }
        var r = new Reader(body);
        var title = r.Text("title", "Title", Limits.Title, required: true);
        var seed = r.Text("seed", "Seed", Limits.Summary, required: true);
        var breadth = r.Integer("breadth", "Breadth", TreeRules.MinBreadth, TreeRules.MaxBreadth);
        var depth = r.Integer("depth", "Depth", TreeRules.MinDepth, TreeRules.MaxDepth);
        var tone = r.Integer("tone", "Tone", TreeRules.MinTone, TreeRules.MaxTone);
        var timeMode = r.Choice<TimeMode>("timeMode", "Time mode", required: true);
        var generationMode = r.Choice<GenerationMode>("generationMode", "Generation mode", required: true);
        var model = r.Choice<ModelFamily>("model", "Model", required: false) ?? ModelFamily.Sonnet;

        double timeStep = 0, minJump = 0, maxJump = 0;
        if (timeMode == TimeMode.Fixed)
        {
            timeStep = r.Years("timeStep", "Time step") ?? 0;
        }
        else if (timeMode == TimeMode.Adaptive)
        {
            minJump = r.Years("minJump", "Minimum jump") ?? 0;
            maxJump = r.Years("maxJump", "Maximum jump") ?? 0;
            if (r.Error is null && minJump > maxJump)
            {
                r.Fail("The minimum jump can't be larger than the maximum jump.");
            }
        }

        return r.Error is { } error
            ? Parsed.Fail<NewTree>(error)
            : Parsed.Ok<NewTree>(new NewTree(title!, seed!, breadth!.Value, depth!.Value, timeMode!.Value, timeStep, minJump, maxJump,
                tone!.Value, generationMode!.Value, model));
    }

    public static Parsed<NewCustomNode> ParseCustomNode(JsonElement body)
    {
        if (body.ValueKind != JsonValueKind.Object)
        {
            return Parsed.Fail<NewCustomNode>("Send the node as a JSON object.");
        }
        var r = new Reader(body);
        var title = r.Text("title", "Title", Limits.Title, required: true);
        var summary = r.Text("summary", "Summary", Limits.Summary, required: false) ?? "";
        var timeLabel = r.Text("timeLabel", "Time label", Limits.TimeLabel, required: false) ?? "";
        var divergence = r.Text("divergence", "Divergence", Limits.Divergence, required: false) ?? "";
        var timeOffset = r.Number("timeOffset", "Time offset");
        return r.Error is { } error
            ? Parsed.Fail<NewCustomNode>(error)
            : Parsed.Ok<NewCustomNode>(new NewCustomNode(title!, summary, timeLabel, timeOffset, divergence));
    }

    /// <summary>
    /// An edit of a node: the version it was made from (required, a whole number) and at least one of the fields a
    /// custom node has, with the same limits. Other fields are ignored.
    /// </summary>
    public static Parsed<NodeEdit> ParseEdit(JsonElement body)
    {
        if (body.ValueKind != JsonValueKind.Object)
        {
            return Parsed.Fail<NodeEdit>("Send the edit as a JSON object.");
        }
        var r = new Reader(body);
        var version = r.Integer("version", "Version", int.MinValue, int.MaxValue);
        var title = r.Text("title", "Title", Limits.Title, required: false, nonEmpty: true);
        var summary = r.Text("summary", "Summary", Limits.Summary, required: false);
        var timeLabel = r.Text("timeLabel", "Time label", Limits.TimeLabel, required: false);
        var divergence = r.Text("divergence", "Divergence", Limits.Divergence, required: false);
        var timeOffset = r.Number("timeOffset", "Time offset");
        if (r.Error is null && title is null && summary is null && timeLabel is null && divergence is null && timeOffset is null)
        {
            r.Fail("Change at least one of title, summary, timeLabel, timeOffset and divergence.");
        }
        return r.Error is { } error
            ? Parsed.Fail<NodeEdit>(error)
            : Parsed.Ok<NodeEdit>(new NodeEdit(version!.Value, title, summary, timeLabel, timeOffset, divergence));
    }

    /// <summary>A rename: only the title. Other fields are ignored.</summary>
    public static Parsed<string> ParseRename(JsonElement body)
    {
        if (body.ValueKind != JsonValueKind.Object)
        {
            return Parsed.Fail<string>("Send the new title as a JSON object.");
        }
        var r = new Reader(body);
        var title = r.Text("title", "Title", Limits.Title, required: true);
        return r.Error is { } error ? Parsed.Fail<string>(error) : Parsed.Ok<string>(title!);
    }

    /// <summary>Length in characters (code points), as Postgres counts varchar.</summary>
    public static int TextLength(string text)
    {
        ArgumentNullException.ThrowIfNull(text);
        var count = 0;
        foreach (var _ in text.EnumerateRunes())
        {
            count++;
        }
        return count;
    }

    /// <summary>Reads fields from a JSON object, keeping the first problem found.</summary>
    private sealed class Reader(JsonElement body)
    {
        public string? Error { get; private set; }

        public void Fail(string message) => Error ??= message;

        private JsonElement? Get(string name) =>
            body.TryGetProperty(name, out var value) && value.ValueKind != JsonValueKind.Null ? value : null;

        public string? Text(string name, string label, int maxLength, bool required, bool nonEmpty = false)
        {
            if (Get(name) is not { } value)
            {
                if (required)
                {
                    Fail($"{label} is required.");
                }
                return null;
            }
            if (value.ValueKind != JsonValueKind.String)
            {
                Fail($"{label} must be text.");
                return null;
            }
            var text = value.GetString()!.Trim();
            if ((required || nonEmpty) && text.Length == 0)
            {
                Fail($"{label} can't be empty.");
                return null;
            }
            if (TextLength(text) > maxLength)
            {
                Fail($"{label} can be at most {maxLength} characters.");
                return null;
            }
            return text;
        }

        public int? Integer(string name, string label, int min, int max)
        {
            if (Get(name) is not { } value)
            {
                Fail($"{label} is required.");
                return null;
            }
            if (value.ValueKind != JsonValueKind.Number || !value.TryGetInt32(out var n) || n < min || n > max)
            {
                Fail(min == int.MinValue ? $"{label} must be a whole number." : $"{label} must be a whole number from {min} to {max}.");
                return null;
            }
            return n;
        }

        public double? Number(string name, string label)
        {
            if (Get(name) is not { } value)
            {
                return null;
            }
            if (value.ValueKind != JsonValueKind.Number || !value.TryGetDouble(out var n) || !double.IsFinite(n))
            {
                Fail($"{label} must be a number.");
                return null;
            }
            return n;
        }

        /// <summary>A required number of years, greater than 0 and at most <see cref="TreeRules.MaxYears"/>.</summary>
        public double? Years(string name, string label)
        {
            if (Get(name) is null)
            {
                Fail($"{label} is required for this time mode.");
                return null;
            }
            var n = Number(name, label);
            if (n is { } years && (years <= 0 || years > TreeRules.MaxYears))
            {
                Fail($"{label} must be more than 0 and at most {TreeRules.MaxYears} years.");
                return null;
            }
            return n;
        }

        public TEnum? Choice<TEnum>(string name, string label, bool required) where TEnum : struct, Enum
        {
            if (Get(name) is not { } value)
            {
                if (required)
                {
                    Fail($"{label} is required.");
                }
                return null;
            }
            var names = Enum.GetNames<TEnum>();
            if (value.ValueKind == JsonValueKind.String
                && names.FirstOrDefault(n => string.Equals(n, value.GetString(), StringComparison.OrdinalIgnoreCase)) is { } match)
            {
                return Enum.Parse<TEnum>(match);
            }
            Fail($"{label} must be one of: {string.Join(", ", names.Select(n => n.ToLowerInvariant()))}.");
            return null;
        }
    }
}
