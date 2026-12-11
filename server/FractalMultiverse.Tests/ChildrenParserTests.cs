using System.Text.Json;
using FractalMultiverse.Api.Generation;

namespace FractalMultiverse.Tests;

/// <summary>Which answers are used, and which are malformed (tests/acceptance/README.md, "Validation").</summary>
public class ChildrenParserTests
{
    private static string Child(string title = "T", string summary = "S", string timeLabel = "L", string offset = "1.5", string divergence = "D") =>
        $$"""{"title":{{JsonSerializer.Serialize(title)}},"summary":{{JsonSerializer.Serialize(summary)}},"timeLabel":{{JsonSerializer.Serialize(timeLabel)}},"timeOffset":{{offset}},"divergence":{{JsonSerializer.Serialize(divergence)}}}""";

    private static JsonElement Answer(string children, string stop = "tool_use", string name = "record_children", string before = "") =>
        JsonSerializer.Deserialize<JsonElement>(
            "{\"stop_reason\":\"" + stop + "\",\"content\":[" + before +
            "{\"type\":\"tool_use\",\"id\":\"t1\",\"name\":\"" + name + "\",\"input\":{\"children\":[" + children + "]}}]}");

    private static ParsedChildren Parse(JsonElement answer, int expected = 1) => ChildrenParser.Parse(answer, expected);

    [Fact]
    public void AValidAnswerGivesTrimmedChildren()
    {
        var parsed = Parse(Answer(Child("  Title  ", " Sum ", " 1990 ", "-2.25", " Div ") + "," + Child()), 2);
        Assert.Null(parsed.Problem);
        Assert.Equal(
            [new GeneratedChild("Title", "Sum", "1990", -2.25, "Div"), new GeneratedChild("T", "S", "L", 1.5, "D")],
            parsed.Children);
    }

    [Fact]
    public void ThinkingAndTextBeforeTheCallAreIgnored()
    {
        var parsed = Parse(Answer(Child(), before: """{"type":"thinking","thinking":"","signature":"s"},{"type":"text","text":"Here: {\"children\":[]}"},"""));
        Assert.Single(parsed.Children!);
    }

    [Fact]
    public void OnlyTheGenerationToolsCallIsRead()
    {
        var json = """{"stop_reason":"tool_use","content":[{"type":"tool_use","name":"other","input":{"children":[]}},{"type":"tool_use","name":"record_children","input":{"children":["""
            + Child("Real") + "]}}]}";
        Assert.Equal("Real", Parse(JsonSerializer.Deserialize<JsonElement>(json)).Children!.Single().Title);
    }

    public static TheoryData<string, string> Malformed() => new()
    {
        { "[]", "the answer is not a JSON object" },
        { """{"content":[]}""", "stop_reason is not tool_use" },
        { """{"stop_reason":1,"content":[]}""", "stop_reason is not tool_use" },
        { """{"stop_reason":"end_turn","content":[{"type":"text","text":"{\"children\":[]}"}]}""", "stop_reason is not tool_use" },
        { """{"stop_reason":"tool_use"}""", "the answer has no content" },
        { """{"stop_reason":"tool_use","content":{}}""", "the answer has no content" },
        { """{"stop_reason":"tool_use","content":[1,{"type":"text","text":"x"}]}""", "no call to the generation tool" },
        { """{"stop_reason":"tool_use","content":[{"type":"tool_use","name":"record_children"}]}""", "no call to the generation tool" },
        { """{"stop_reason":"tool_use","content":[{"type":"tool_use","name":"record_children","input":[]}]}""", "no call to the generation tool" },
        { """{"stop_reason":"tool_use","content":[{"type":"tool_use","name":"record_children","input":{}}]}""", "the call has no children array" },
        { """{"stop_reason":"tool_use","content":[{"type":"tool_use","name":"record_children","input":{"children":{}}}]}""", "the call has no children array" },
        { """{"stop_reason":"tool_use","content":[{"type":"tool_use","name":"record_children","input":{"children":[1]}}]}""", "child 1 is not an object" },
    };

    [Theory]
    [MemberData(nameof(Malformed))]
    public void AnAnswerOfTheWrongShapeIsMalformed(string json, string problem)
    {
        var parsed = Parse(JsonSerializer.Deserialize<JsonElement>(json));
        Assert.Null(parsed.Children);
        Assert.Equal(problem, parsed.Problem);
    }

    [Fact]
    public void ACallToAnotherToolIsMalformed() =>
        Assert.Equal("no call to the generation tool", Parse(Answer(Child(), name: "other")).Problem);

    [Theory]
    [InlineData(0)]
    [InlineData(2)]
    public void TheWrongNumberOfChildrenIsMalformed(int expected) =>
        Assert.Equal($"1 children instead of {expected}", Parse(Answer(Child()), expected).Problem);

    [Theory]
    [InlineData("""{"summary":"S","timeLabel":"L","timeOffset":1,"divergence":"D"}""")]
    [InlineData("""{"title":"T","timeLabel":"L","timeOffset":1,"divergence":"D"}""")]
    [InlineData("""{"title":"T","summary":"S","timeOffset":1,"divergence":"D"}""")]
    [InlineData("""{"title":"T","summary":"S","timeLabel":"L","timeOffset":1}""")]
    [InlineData("""{"title":1,"summary":"S","timeLabel":"L","timeOffset":1,"divergence":"D"}""")]
    public void AMissingOrNonTextFieldIsMalformed(string child) =>
        Assert.Equal("child 1 has a missing, non-text or too-long field", Parse(Answer(child)).Problem);

    [Theory]
    [InlineData("title", 120)]
    [InlineData("summary", 1200)]
    [InlineData("timeLabel", 60)]
    [InlineData("divergence", 200)]
    public void EachFieldMayBeAsLongAsItsLimitInCharactersButNoLonger(string field, int limit)
    {
        // Astral characters are one character each, though two UTF-16 units.
        string Of(int n) => string.Concat(Enumerable.Repeat("\U0001F30D", n));
        string With(string value) => field switch
        {
            "title" => Child(title: value),
            "summary" => Child(summary: value),
            "timeLabel" => Child(timeLabel: value),
            _ => Child(divergence: value),
        };
        Assert.Null(Parse(Answer(With(Of(limit)))).Problem);
        Assert.Equal("child 1 has a missing, non-text or too-long field", Parse(Answer(With(Of(limit + 1)))).Problem);
    }

    [Theory]
    [InlineData("")]
    [InlineData("   ")]
    public void ABlankTitleIsMalformed(string title) =>
        Assert.Equal("child 1 has an empty title", Parse(Answer(Child(title: title))).Problem);

    [Fact]
    public void BlankTextOtherThanTheTitleIsAllowed() =>
        Assert.Null(Parse(Answer(Child(summary: "", timeLabel: " ", divergence: ""))).Problem);

    [Theory]
    [InlineData("\"1\"")]
    [InlineData("null")]
    [InlineData("1e999")]
    public void ATimeOffsetThatIsNotAFiniteNumberIsMalformed(string offset) =>
        Assert.Equal("child 1 has no numeric timeOffset", Parse(Answer(Child(offset: offset))).Problem);

    [Fact]
    public void AMissingTimeOffsetIsMalformed() =>
        Assert.Equal("child 1 has no numeric timeOffset", Parse(Answer("""{"title":"T","summary":"S","timeLabel":"L","divergence":"D"}""")).Problem);

    [Fact]
    public void TheProblemNamesTheFirstBadChild() =>
        Assert.Equal("child 2 has an empty title", Parse(Answer(Child() + "," + Child(title: "") + "," + Child(offset: "\"x\"")), 3).Problem);
}
