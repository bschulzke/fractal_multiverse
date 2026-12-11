using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using FractalMultiverse.Api.Domain;

namespace FractalMultiverse.Api.Generation;

/// <summary>One event in the prompt: an ancestor of the parent, the parent itself, or an existing child.</summary>
public sealed record PromptNode(string Title, string Summary, string Divergence);

/// <summary>
/// Everything one generation call needs to know (SPEC.md, "Context sent with each call"). Holds nothing
/// that identifies the user: no account ID, email or key.
/// </summary>
/// <param name="SeedTitle">The tree's title, which is the seed node's title.</param>
/// <param name="SeedText">The seed event, always sent in full.</param>
/// <param name="Branch">The generated nodes from the seed's child down to the parent, oldest first. Empty when the parent is the seed.</param>
/// <param name="ExistingChildren">The parent's current children (custom or kept), so new ones differ from them.</param>
/// <param name="Count">How many children to return.</param>
public sealed record GenerationContext(
    string SeedTitle,
    string SeedText,
    TimeMode TimeMode,
    double TimeStep,
    double MinJump,
    double MaxJump,
    int Tone,
    IReadOnlyList<PromptNode> Branch,
    IReadOnlyList<PromptNode> ExistingChildren,
    int Count);

/// <summary>
/// Builds the Messages API request for one generation call (tests/acceptance/README.md, "Requests to Claude").
/// The model answers through one strict tool, <see cref="ToolName"/>, with tool_choice auto: Claude Opus 5.5
/// and Sonnet 5.5 refuse a forced tool_choice. Strict schemas can't carry length limits or item counts, so
/// those are stated in the prompt and descriptions, and <see cref="ChildrenParser"/> enforces them.
/// </summary>
public static class GenerationPrompt
{
    public const string ToolName = "record_children";

    /// <summary>Generated ancestors sent with their summary and divergence; older ones are sent as their title only.</summary>
    public const int AncestorsInFull = 4;

    /// <summary>Covers the model's (low-effort) thinking as well as up to five children at their longest.</summary>
    public const int MaxTokens = 16_000;

    public const string Effort = "low";

    private static readonly CultureInfo Invariant = CultureInfo.InvariantCulture;

    public static JsonObject Build(GenerationContext context, string model)
    {
        ArgumentNullException.ThrowIfNull(context);
        ArgumentException.ThrowIfNullOrEmpty(model);
        return new JsonObject
        {
            ["model"] = model,
            ["max_tokens"] = MaxTokens,
            ["system"] = SystemPrompt(context.Count),
            ["messages"] = new JsonArray(new JsonObject { ["role"] = "user", ["content"] = UserPrompt(context) }),
            ["tools"] = new JsonArray(Tool(context.Count)),
            ["tool_choice"] = new JsonObject { ["type"] = "auto" },
            ["output_config"] = new JsonObject { ["effort"] = Effort },
        };
    }

    public static string SystemPrompt(int count) => string.Create(Invariant, $"""
        You write events for a branching map of alternate timelines. Given a seed event and the branch of events that led to one parent event, you write the alternate next events that could follow the parent. Siblings must diverge from each other and from the parent's existing children.

        Answer only by calling the {ToolName} tool, once, with exactly {count} {(count == 1 ? "child" : "children")}. Every child has:
        - title: at most {Limits.Title} characters, not empty;
        - summary: at most {Limits.Summary} characters;
        - timeLabel: a short label for when it happens, at most {Limits.TimeLabel} characters;
        - timeOffset: a number of years since the seed event;
        - divergence: what makes this event differ from its siblings, at most {Limits.Divergence} characters.
        """);

    public static string UserPrompt(GenerationContext context)
    {
        ArgumentNullException.ThrowIfNull(context);
        var text = new StringBuilder();
        text.Append("Seed event: ").AppendLine(context.SeedTitle);
        text.AppendLine(context.SeedText);
        text.AppendLine();

        text.AppendLine("Settings:");
        text.Append(Invariant, $"- Tone: {context.Tone} on a scale from 0 (plausible) to 100 (speculative).").AppendLine();
        text.AppendLine(context.TimeMode == TimeMode.Fixed
            ? string.Create(Invariant, $"- Time mode: fixed. Each event happens {context.TimeStep} years after its parent.")
            : string.Create(Invariant, $"- Time mode: adaptive. Each event jumps to the next significant divergence, from {context.MinJump} to {context.MaxJump} years after its parent."));
        text.AppendLine();

        if (context.Branch.Count == 0)
        {
            text.AppendLine("The parent event is the seed event.");
        }
        else
        {
            text.AppendLine("The branch from the seed to the parent event, oldest first:");
            var firstInFull = Math.Max(0, context.Branch.Count - AncestorsInFull);
            for (var i = 0; i < context.Branch.Count; i++)
            {
                var node = context.Branch[i];
                var label = i == context.Branch.Count - 1 ? "Parent event" : "Event";
                if (i < firstInFull)
                {
                    text.Append("- Earlier event: ").AppendLine(node.Title);
                    continue;
                }
                text.Append("- ").Append(label).Append(": ").AppendLine(node.Title);
                text.Append("  Summary: ").AppendLine(node.Summary);
                text.Append("  Divergence: ").AppendLine(node.Divergence);
            }
        }
        text.AppendLine();

        if (context.ExistingChildren.Count > 0)
        {
            text.AppendLine("The parent event already has these children. Write new events that differ from them:");
            foreach (var child in context.ExistingChildren)
            {
                text.Append("- ").AppendLine(child.Title);
                if (child.Summary.Length > 0)
                {
                    text.Append("  Summary: ").AppendLine(child.Summary);
                }
            }
            text.AppendLine();
        }

        text.Append(Invariant, $"Write exactly {context.Count} new alternate next {(context.Count == 1 ? "event" : "events")} that follow the parent event, and record them by calling {ToolName}.");
        return text.ToString();
    }

    /// <summary>The strict tool: every field required, every object closed, no keyword strict mode can't honour.</summary>
    public static JsonObject Tool(int count)
    {
        static JsonObject Text(string description) => new() { ["type"] = "string", ["description"] = description };
        var child = new JsonObject
        {
            ["type"] = "object",
            ["additionalProperties"] = false,
            ["required"] = new JsonArray("title", "summary", "timeLabel", "timeOffset", "divergence"),
            ["properties"] = new JsonObject
            {
                ["title"] = Text(string.Create(Invariant, $"The event's title, at most {Limits.Title} characters.")),
                ["summary"] = Text(string.Create(Invariant, $"What happens, at most {Limits.Summary} characters.")),
                ["timeLabel"] = Text(string.Create(Invariant, $"When it happens, for display, at most {Limits.TimeLabel} characters.")),
                ["timeOffset"] = new JsonObject { ["type"] = "number", ["description"] = "When it happens, in years since the seed event." },
                ["divergence"] = Text(string.Create(Invariant, $"What sets this event apart from its siblings, at most {Limits.Divergence} characters.")),
            },
        };
        return new JsonObject
        {
            ["name"] = ToolName,
            ["description"] = "Records the alternate next events that follow the parent event.",
            ["strict"] = true,
            ["input_schema"] = new JsonObject
            {
                ["type"] = "object",
                ["additionalProperties"] = false,
                ["required"] = new JsonArray("children"),
                ["properties"] = new JsonObject
                {
                    ["children"] = new JsonObject
                    {
                        ["type"] = "array",
                        ["description"] = string.Create(Invariant, $"Exactly {count} new events."),
                        ["items"] = child,
                    },
                },
            },
        };
    }
}
