using System.Text.Json.Nodes;
using FractalMultiverse.Api.Domain;
using FractalMultiverse.Api.Generation;

namespace FractalMultiverse.Tests;

/// <summary>The request each generation call sends (tests/acceptance/README.md, "Requests to Claude").</summary>
public class GenerationPromptTests
{
    private static GenerationContext Context(
        int count = 3,
        TimeMode mode = TimeMode.Fixed,
        IReadOnlyList<PromptNode>? branch = null,
        IReadOnlyList<PromptNode>? children = null) =>
        new("Fixture seed title", "A synthetic seed event.", mode, 7.5, 3.25, 41.5, 64,
            branch ?? [], children ?? [], count);

    private static PromptNode Node(int i) => new($"Title {i}", $"Summary {i}", $"Divergence {i}");

    [Fact]
    public void TheRequestNamesTheModelAndSetsExactlyTheAllowedFields()
    {
        var request = GenerationPrompt.Build(Context(), "claude-sonnet-5-5");
        Assert.Equal(
            ["max_tokens", "messages", "model", "output_config", "system", "tool_choice", "tools"],
            request.Select(p => p.Key).Order(StringComparer.Ordinal));
        Assert.Equal("claude-sonnet-5-5", (string?)request["model"]);
        Assert.Equal(GenerationPrompt.MaxTokens, (int?)request["max_tokens"]);
        Assert.InRange(GenerationPrompt.MaxTokens, 4096, 32000);
        Assert.Equal("""{"type":"auto"}""", request["tool_choice"]!.ToJsonString());
        Assert.Equal("""{"effort":"low"}""", request["output_config"]!.ToJsonString());
    }

    [Fact]
    public void TheOnlyMessageIsTheUsersPrompt()
    {
        var context = Context();
        var messages = GenerationPrompt.Build(context, "m").AsObject()["messages"]!.AsArray();
        var message = Assert.Single(messages)!.AsObject();
        Assert.Equal("user", (string?)message["role"]);
        Assert.Equal(GenerationPrompt.UserPrompt(context), (string?)message["content"]);
        Assert.Equal(GenerationPrompt.SystemPrompt(3), (string?)GenerationPrompt.Build(context, "m")["system"]);
    }

    [Fact]
    public void BuildingNeedsAContextAndAModel()
    {
        Assert.Throws<ArgumentNullException>(() => GenerationPrompt.Build(null!, "m"));
        Assert.Throws<ArgumentException>(() => GenerationPrompt.Build(Context(), ""));
        Assert.Throws<ArgumentNullException>(() => GenerationPrompt.UserPrompt(null!));
    }

    [Fact]
    public void TheToolIsStrictClosedAndRequiresEveryField()
    {
        var tool = GenerationPrompt.Build(Context(), "m")["tools"]!.AsArray().Single()!.AsObject();
        Assert.Equal(GenerationPrompt.ToolName, (string?)tool["name"]);
        Assert.Equal("record_children", GenerationPrompt.ToolName);
        Assert.True((bool)tool["strict"]!);
        Assert.False(string.IsNullOrWhiteSpace((string?)tool["description"]));
        var schema = tool["input_schema"]!.AsObject();
        Assert.Equal("object", (string?)schema["type"]);
        Assert.False((bool)schema["additionalProperties"]!);
        Assert.Equal("""["children"]""", schema["required"]!.ToJsonString());
        var children = schema["properties"]!["children"]!.AsObject();
        Assert.Equal("array", (string?)children["type"]);
        Assert.Equal("Exactly 3 new events.", (string?)children["description"]);
        var item = children["items"]!.AsObject();
        Assert.Equal("object", (string?)item["type"]);
        Assert.False((bool)item["additionalProperties"]!);
        Assert.Equal("""["title","summary","timeLabel","timeOffset","divergence"]""", item["required"]!.ToJsonString());
        var props = item["properties"]!.AsObject();
        foreach (var (field, limit) in new[] { ("title", 120), ("summary", 1200), ("timeLabel", 60), ("divergence", 200) })
        {
            Assert.Equal("string", (string?)props[field]!["type"]);
            Assert.Contains($"at most {limit} characters", (string?)props[field]!["description"], StringComparison.Ordinal);
        }
        Assert.Equal("number", (string?)props["timeOffset"]!["type"]);
        Assert.Contains("years since the seed", (string?)props["timeOffset"]!["description"], StringComparison.Ordinal);
    }

    [Fact]
    public void TheSchemaUsesNoKeywordAStrictToolCantHonour()
    {
        var json = GenerationPrompt.Tool(5).ToJsonString();
        foreach (var keyword in new[] { "maxLength", "minLength", "minItems", "maxItems", "minimum", "maximum" })
        {
            Assert.DoesNotContain($"\"{keyword}\"", json, StringComparison.Ordinal);
        }
    }

    [Theory]
    [InlineData(1, "exactly 1 child.")]
    [InlineData(4, "exactly 4 children.")]
    public void TheSystemPromptSaysToCallTheToolWithTheCountAndTheLimits(int count, string phrase)
    {
        var system = GenerationPrompt.SystemPrompt(count);
        Assert.Contains($"Answer only by calling the record_children tool, once, with {phrase}", system, StringComparison.Ordinal);
        Assert.Contains("title: at most 120 characters, not empty;", system, StringComparison.Ordinal);
        Assert.Contains("summary: at most 1200 characters;", system, StringComparison.Ordinal);
        Assert.Contains("timeLabel: a short label for when it happens, at most 60 characters;", system, StringComparison.Ordinal);
        Assert.Contains("timeOffset: a number of years since the seed event;", system, StringComparison.Ordinal);
        Assert.Contains("divergence: what makes this event differ from its siblings, at most 200 characters.", system, StringComparison.Ordinal);
    }

    [Fact]
    public void TheUserPromptHoldsTheSeedTheSettingsAndTheCountInFixedMode()
    {
        var text = GenerationPrompt.UserPrompt(Context(count: 1));
        Assert.StartsWith("Seed event: Fixture seed title\nA synthetic seed event.\n\nSettings:\n", text.ReplaceLineEndings("\n"), StringComparison.Ordinal);
        Assert.Contains("- Tone: 64 on a scale from 0 (plausible) to 100 (speculative).", text, StringComparison.Ordinal);
        Assert.Contains("- Time mode: fixed. Each event happens 7.5 years after its parent.", text, StringComparison.Ordinal);
        Assert.DoesNotContain("adaptive", text, StringComparison.Ordinal);
        Assert.Contains("The parent event is the seed event.", text, StringComparison.Ordinal);
        Assert.DoesNotContain("already has these children", text, StringComparison.Ordinal);
        Assert.EndsWith("Write exactly 1 new alternate next event that follow the parent event, and record them by calling record_children.", text, StringComparison.Ordinal);
    }

    [Fact]
    public void AdaptiveModeSendsTheMinimumAndMaximumJumpsWhateverTheCulture()
    {
        var before = Thread.CurrentThread.CurrentCulture;
        Thread.CurrentThread.CurrentCulture = new System.Globalization.CultureInfo("de-DE");
        try
        {
            var text = GenerationPrompt.UserPrompt(Context(count: 2, mode: TimeMode.Adaptive));
            Assert.Contains("- Time mode: adaptive. Each event jumps to the next significant divergence, from 3.25 to 41.5 years after its parent.", text, StringComparison.Ordinal);
            Assert.DoesNotContain("fixed", text, StringComparison.Ordinal);
            Assert.EndsWith("Write exactly 2 new alternate next events that follow the parent event, and record them by calling record_children.", text, StringComparison.Ordinal);
        }
        finally
        {
            Thread.CurrentThread.CurrentCulture = before;
        }
    }

    [Fact]
    public void TheBranchSendsTheParentAndItsThreeNearestAncestorsInFullAndOlderOnesAsTheirTitle()
    {
        var branch = Enumerable.Range(1, 6).Select(Node).ToList(); // depth 1 … 6; the parent is 6
        var text = GenerationPrompt.UserPrompt(Context(branch: branch)).ReplaceLineEndings("\n");
        Assert.Contains("The branch from the seed to the parent event, oldest first:\n- Earlier event: Title 1\n- Earlier event: Title 2\n- Event: Title 3\n  Summary: Summary 3\n  Divergence: Divergence 3\n", text, StringComparison.Ordinal);
        Assert.Contains("- Parent event: Title 6\n  Summary: Summary 6\n  Divergence: Divergence 6\n", text, StringComparison.Ordinal);
        foreach (var older in new[] { 1, 2 })
        {
            Assert.DoesNotContain($"Summary {older}", text, StringComparison.Ordinal);
            Assert.DoesNotContain($"Divergence {older}", text, StringComparison.Ordinal);
        }
        foreach (var near in new[] { 3, 4, 5, 6 })
        {
            Assert.Contains($"Summary {near}\n", text, StringComparison.Ordinal);
        }
        Assert.Equal(GenerationPrompt.AncestorsInFull, 4);
    }

    [Fact]
    public void AShortBranchIsSentInFull()
    {
        var text = GenerationPrompt.UserPrompt(Context(branch: [Node(1)])).ReplaceLineEndings("\n");
        Assert.Contains("oldest first:\n- Parent event: Title 1\n  Summary: Summary 1\n  Divergence: Divergence 1\n", text, StringComparison.Ordinal);
        Assert.DoesNotContain("Earlier event", text, StringComparison.Ordinal);
        Assert.DoesNotContain("The parent event is the seed event.", text, StringComparison.Ordinal);
    }

    [Fact]
    public void ExistingChildrenAreListedWithTheirSummaryWhenTheyHaveOne()
    {
        var text = GenerationPrompt.UserPrompt(Context(children: [Node(7), new PromptNode("Bare child", "", "")])).ReplaceLineEndings("\n");
        Assert.Contains("The parent event already has these children. Write new events that differ from them:\n- Title 7\n  Summary: Summary 7\n- Bare child\n\n", text, StringComparison.Ordinal);
        Assert.DoesNotContain("Divergence 7", text, StringComparison.Ordinal);
    }

    [Fact]
    public void TheRequestIsPlainJsonTheContractCanRead()
    {
        var json = GenerationPrompt.Build(Context(), "m").ToJsonString();
        Assert.NotNull(JsonNode.Parse(json));
    }
}
