using System.Text.Json;
using FractalMultiverse.Api.Domain;
using FractalMultiverse.Api.Trees;
using FsCheck;
using FsCheck.Fluent;
using FsCheck.Xunit;

namespace FractalMultiverse.Tests;

/// <summary>Size formulas (SPEC.md, "Generation > Size") and node-cap arithmetic.</summary>
public class TreeSizeTests
{
    [Theory]
    [InlineData(3, 4, 120, 40)] // SPEC.md's own example
    [InlineData(1, 1, 1, 1)]
    [InlineData(2, 3, 14, 7)]
    [InlineData(5, 5, 3905, 781)]
    [InlineData(4, 1, 4, 1)]
    public void FullTreeSizeMatchesKnownValues(int breadth, int depth, long nodes, long calls)
    {
        Assert.Equal(nodes, TreeSize.Nodes(breadth, depth));
        Assert.Equal(calls, TreeSize.Calls(breadth, depth));
    }

    private static Arbitrary<(int Breadth, int Depth)> Sizes() =>
        Gen.Zip(Gen.Choose(0, 12), Gen.Choose(0, 8)).ToArbitrary();

    [Property]
    public Property NodesAreTheSumOfEachLevelsPowers() => Prop.ForAll(Sizes(), s =>
        TreeSize.Nodes(s.Breadth, s.Depth) == Enumerable.Range(1, s.Depth).Sum(i => (long)Math.Pow(s.Breadth, i)));

    [Property]
    public Property CallsAreOnePerNonLeafNode() => Prop.ForAll(Sizes(), s =>
        TreeSize.Calls(s.Breadth, s.Depth) == Enumerable.Range(0, s.Depth).Sum(i => (long)Math.Pow(s.Breadth, i)));

    [Property]
    public Property EachCallReturnsOneFullSetOfChildren() => Prop.ForAll(Sizes(), s =>
        TreeSize.Nodes(s.Breadth, s.Depth) == s.Breadth * TreeSize.Calls(s.Breadth, s.Depth));

    [Property]
    public Property OneMoreLevelAddsBreadthToTheDepthNodesAndBreadthToTheDepthMinusOneCalls() => Prop.ForAll(Sizes(), s =>
        TreeSize.Nodes(s.Breadth, s.Depth + 1) - TreeSize.Nodes(s.Breadth, s.Depth) == (long)Math.Pow(s.Breadth, s.Depth + 1)
        && TreeSize.Calls(s.Breadth, s.Depth + 1) - TreeSize.Calls(s.Breadth, s.Depth) == (long)Math.Pow(s.Breadth, s.Depth));

    [Fact]
    public void TheLargestAllowedTreeFitsUnderTheCap() =>
        Assert.True(TreeSize.Nodes(TreeRules.MaxBreadth, TreeRules.MaxDepth) + 1 <= Limits.NodesPerUser);

    [Theory]
    [InlineData(3, 4, 12, 4)]
    [InlineData(3, 1, 3, 1)]
    [InlineData(5, 5, 30, 6)]
    public void LazyModesFirstStepIsTheFirstTwoLevels(int breadth, int depth, long nodes, long calls) =>
        Assert.Equal((nodes, calls), TreeSize.FirstStep(breadth, depth, GenerationMode.Lazy));

    [Property]
    public Property FullModesFirstStepIsTheWholeTree() => Prop.ForAll(Sizes(), s =>
        TreeSize.FirstStep(s.Breadth, s.Depth, GenerationMode.Full) == (TreeSize.Nodes(s.Breadth, s.Depth), TreeSize.Calls(s.Breadth, s.Depth)));
}

public class NodeQuotaTests
{
    [Theory]
    [InlineData(4998, 1, true)]
    [InlineData(4999, 1, true)]
    [InlineData(5000, 1, false)]
    [InlineData(0, 5000, true)]
    [InlineData(0, 5001, false)]
    [InlineData(4999, 0, true)]
    public void FitsAtTheBoundaries(int count, int requested, bool fits) => Assert.Equal(fits, NodeQuota.Fits(count, requested));

    [Property]
    public Property FitsExactlyWhenTheRequestIsAtMostWhatRemains() => Prop.ForAll(
        Gen.Zip(Gen.Choose(0, 6000), Gen.Choose(0, 6000)).ToArbitrary(),
        p => NodeQuota.Fits(p.Item1, p.Item2) == (p.Item2 <= NodeQuota.Remaining(p.Item1)) || p.Item1 > Limits.NodesPerUser);

    [Property]
    public Property RemainingIsNeverNegativeAndAddsUpToTheCap() => Prop.ForAll(
        Gen.Choose(-10, 6000).ToArbitrary(),
        count => NodeQuota.Remaining(count) >= 0
            && (count > Limits.NodesPerUser || count < 0 || NodeQuota.Remaining(count) + count == Limits.NodesPerUser));

    [Fact]
    public void FitsDoesNotOverflow() => Assert.False(NodeQuota.Fits(int.MaxValue, int.MaxValue));

    [Theory]
    [InlineData(1, 0)]
    [InlineData(1, 1)]
    [InlineData(40, 12)]
    public void TheRefusalNamesBothNumbers(int requested, int remaining)
    {
        var message = NodeQuota.RefusalMessage(requested, remaining);
        Assert.Contains($"needs {requested} node", message, StringComparison.Ordinal);
        Assert.Contains($"has {remaining} of its 5,000", message, StringComparison.Ordinal);
    }

    [Fact]
    public void TheRefusalSaysNodeForOneAndNodesForMore()
    {
        Assert.Equal("This needs 1 node, but your account has 0 of its 5,000 nodes left. Delete some nodes or trees to make room.", NodeQuota.RefusalMessage(1, 0));
        Assert.Equal("This needs 2 nodes, but your account has 1 of its 5,000 nodes left. Delete some nodes or trees to make room.", NodeQuota.RefusalMessage(2, 1));
    }

    [Fact]
    public void NegativeSizesAndRequestsAreRefusedInsteadOfGivingANonsenseAnswer()
    {
        Assert.Throws<ArgumentOutOfRangeException>(() => TreeSize.Nodes(-1, 2));
        Assert.Throws<ArgumentOutOfRangeException>(() => TreeSize.Nodes(2, -1));
        Assert.Throws<ArgumentOutOfRangeException>(() => TreeSize.Calls(-1, 2));
        Assert.Throws<ArgumentOutOfRangeException>(() => TreeSize.Calls(2, -1));
        Assert.Throws<ArgumentOutOfRangeException>(() => NodeQuota.Fits(0, -1));
    }
}

/// <summary>Validation of request bodies for trees and nodes (accepted answers 1–5 and 15 in PR #29).</summary>
public class TreeRequestsTests
{
    private static Dictionary<string, object?> Valid() => new()
    {
        ["title"] = "Fixture tree",
        ["seed"] = "A synthetic seed event.",
        ["breadth"] = 3,
        ["depth"] = 2,
        ["timeMode"] = "fixed",
        ["timeStep"] = 1,
        ["tone"] = 50,
        ["generationMode"] = "full",
        ["model"] = "sonnet",
    };

    private static JsonElement Json(object? value) => JsonSerializer.SerializeToElement(value);

    private static Parsed<NewTree> Parse(Action<Dictionary<string, object?>> change)
    {
        var body = Valid();
        change(body);
        return TreeRequests.ParseNewTree(Json(body));
    }

    [Fact]
    public void ValidSettingsParse()
    {
        var parsed = Parse(_ => { });
        Assert.Null(parsed.Error);
        Assert.Equal(new NewTree("Fixture tree", "A synthetic seed event.", 3, 2, TimeMode.Fixed, 1, 0, 0, 50, GenerationMode.Full, ModelFamily.Sonnet), parsed.Value);
    }

    [Fact]
    public void ModelDefaultsToSonnet() => Assert.Equal(ModelFamily.Sonnet, Parse(b => b.Remove("model")).Value!.Model);

    [Fact]
    public void AdaptiveModeKeepsItsJumpsAndIgnoresTheStep()
    {
        var parsed = Parse(b => { b["timeMode"] = "adaptive"; b["minJump"] = 0.5; b["maxJump"] = 25; });
        Assert.Equal((TimeMode.Adaptive, 0.0, 0.5, 25.0), (parsed.Value!.TimeMode, parsed.Value.TimeStep, parsed.Value.MinJump, parsed.Value.MaxJump));
    }

    [Fact]
    public void ServerOwnedFieldsAreIgnored()
    {
        var parsed = Parse(b => { b["id"] = Guid.NewGuid(); b["userId"] = Guid.NewGuid(); b["nodeCount"] = 4000; b["createdAt"] = "2000-01-01"; });
        Assert.Equal(Parse(_ => { }).Value, parsed.Value);
    }

    public static TheoryData<string, object?> InvalidFields => new()
    {
        { "title", null }, { "title", "" }, { "title", "   " }, { "title", new string('t', 121) }, { "title", 42 },
        { "seed", null }, { "seed", "" }, { "seed", " \n\t" }, { "seed", new string('s', 1201) },
        { "breadth", null }, { "breadth", 0 }, { "breadth", 6 }, { "breadth", 2.5 }, { "breadth", "3" },
        { "depth", null }, { "depth", 0 }, { "depth", 6 }, { "depth", 1.5 },
        { "tone", null }, { "tone", -1 }, { "tone", 101 }, { "tone", 50.5 },
        { "timeMode", null }, { "timeMode", "weekly" },
        { "generationMode", null }, { "generationMode", "eager" },
        { "model", "gpt" }, { "model", 1 },
        { "timeStep", null }, { "timeStep", 0 }, { "timeStep", -1 }, { "timeStep", 1001 }, { "timeStep", "1" },
    };

    public static TheoryData<string, object?, string> FieldMessages => new()
    {
        { "seed", null, "Seed is required." },
        { "seed", " ", "Seed can't be empty." },
        { "breadth", 0, "Breadth must be a whole number from 1 to 5." },
        { "depth", 6, "Depth must be a whole number from 1 to 5." },
        { "tone", 101, "Tone must be a whole number from 0 to 100." },
        { "timeMode", "weekly", "Time mode must be one of: fixed, adaptive." },
        { "generationMode", null, "Generation mode is required." },
        { "timeStep", null, "Time step is required for this time mode." },
        { "timeStep", 1001, "Time step must be more than 0 and at most 1000 years." },
    };

    [Theory]
    [MemberData(nameof(FieldMessages))]
    public void EachInvalidFieldNamesItselfInTheMessage(string field, object? value, string message)
    {
        var parsed = Parse(b => { if (value is null) { b.Remove(field); } else { b[field] = value; } });
        Assert.Equal(message, parsed.Error);
    }

    [Theory]
    [InlineData("minJump", "Minimum jump is required for this time mode.")]
    [InlineData("maxJump", "Maximum jump is required for this time mode.")]
    public void AdaptiveModeNamesTheMissingJump(string missing, string message)
    {
        var parsed = Parse(b => { b["timeMode"] = "adaptive"; b["minJump"] = 1; b["maxJump"] = 2; b.Remove(missing); });
        Assert.Equal(message, parsed.Error);
    }

    [Fact]
    public void AMinimumJumpEqualToTheMaximumIsAccepted()
    {
        var parsed = Parse(b => { b["timeMode"] = "adaptive"; b["minJump"] = 3; b["maxJump"] = 3; });
        Assert.Equal((3.0, 3.0), (parsed.Value!.MinJump, parsed.Value.MaxJump));
    }

    [Fact]
    public void ATimeStepOfExactly1000YearsIsAccepted() =>
        Assert.Equal(1000, Parse(b => b["timeStep"] = 1000).Value!.TimeStep);

    [Fact]
    public void WithSeveralProblemsTheFirstFieldsMessageIsGiven() =>
        Assert.Equal("Title is required.", Parse(b => { b.Remove("title"); b["breadth"] = 9; }).Error);

    [Fact]
    public void ACustomNodeWithOnlyATitleGetsBlankTextAndTheParentsTime()
    {
        var node = TreeRequests.ParseCustomNode(Json(new { title = "Only a title" })).Value!;
        Assert.Equal(("Only a title", "", "", "", (double?)null), (node.Title, node.Summary, node.TimeLabel, node.Divergence, node.TimeOffset));
    }

    [Theory]
    [MemberData(nameof(InvalidFields))]
    public void EachInvalidFieldIsRefusedWithAMessage(string field, object? value)
    {
        var parsed = Parse(b => { if (value is null) { b.Remove(field); } else { b[field] = value; } });
        Assert.Null(parsed.Value);
        Assert.False(string.IsNullOrWhiteSpace(parsed.Error));
    }

    [Theory]
    [InlineData(null, 5.0)]
    [InlineData(0.0, 5.0)]
    [InlineData(10.0, 5.0)]
    [InlineData(1.0, 1001.0)]
    public void InvalidAdaptiveJumpsAreRefused(double? min, double max)
    {
        var parsed = Parse(b => { b["timeMode"] = "adaptive"; b["maxJump"] = max; if (min is { } m) { b["minJump"] = m; } });
        Assert.NotNull(parsed.Error);
    }

    private static readonly int[] NotAnObject = [1];

    [Fact]
    public void ABodyThatIsNotAnObjectIsRefused() => Assert.NotNull(TreeRequests.ParseNewTree(Json(NotAnObject)).Error);

    [Property]
    public Property BreadthAndDepthAreAcceptedExactlyInTheirRange() => Prop.ForAll(
        Gen.Zip(Gen.Choose(-3, 9), Gen.Choose(-3, 9)).ToArbitrary(),
        p =>
        {
            var parsed = Parse(b => { b["breadth"] = p.Item1; b["depth"] = p.Item2; });
            var inRange = p.Item1 is >= TreeRules.MinBreadth and <= TreeRules.MaxBreadth && p.Item2 is >= TreeRules.MinDepth and <= TreeRules.MaxDepth;
            return (parsed.Value is not null) == inRange;
        });

    [Property]
    public Property SeedLengthIsCountedInCharactersNotUtf16Units() => Prop.ForAll(
        Gen.Choose(1, 1300).ToArbitrary(),
        n =>
        {
            // "😀" is one character but two UTF-16 units; Postgres varchar counts it as one.
            var seed = string.Concat(Enumerable.Repeat("😀", n));
            var parsed = Parse(b => b["seed"] = seed);
            return (parsed.Value is not null) == (n <= Limits.Summary);
        });

    [Fact]
    public void TextIsTrimmed() => Assert.Equal("Fixture", Parse(b => b["title"] = "  Fixture  ").Value!.Title);

    [Theory]
    [InlineData("{\"title\":\"ok\"}", true)]
    [InlineData("{\"title\":\"ok\",\"summary\":\"s\",\"timeLabel\":\"Year 1\",\"timeOffset\":1.5,\"divergence\":\"d\"}", true)]
    [InlineData("{\"summary\":\"no title\"}", false)]
    [InlineData("{\"title\":\" \"}", false)]
    [InlineData("{\"title\":\"ok\",\"timeOffset\":\"soon\"}", false)]
    [InlineData("{\"title\":\"ok\",\"origin\":\"generated\",\"pinned\":true}", true)]
    [InlineData("[]", false)]
    public void CustomNodeBodies(string json, bool valid)
    {
        using var doc = JsonDocument.Parse(json);
        Assert.Equal(valid, TreeRequests.ParseCustomNode(doc.RootElement).Value is not null);
    }

    [Theory]
    [InlineData("title", 120)]
    [InlineData("summary", 1200)]
    [InlineData("timeLabel", 60)]
    [InlineData("divergence", 200)]
    public void CustomNodeLengthLimitsAreExact(string field, int limit)
    {
        JsonElement Body(int length) => Json(new Dictionary<string, object> { ["title"] = "ok", [field] = new string('x', length) });
        Assert.NotNull(TreeRequests.ParseCustomNode(Body(limit)).Value);
        Assert.Null(TreeRequests.ParseCustomNode(Body(limit + 1)).Value);
    }

    [Theory]
    [InlineData("{\"title\":\"New name\"}", "New name")]
    [InlineData("{\"title\":\"New name\",\"breadth\":5}", "New name")]
    [InlineData("{\"title\":\"\"}", null)]
    [InlineData("{}", null)]
    [InlineData("{\"title\":42}", null)]
    public void Renames(string json, string? title)
    {
        using var doc = JsonDocument.Parse(json);
        Assert.Equal(title, TreeRequests.ParseRename(doc.RootElement).Value);
    }
}
