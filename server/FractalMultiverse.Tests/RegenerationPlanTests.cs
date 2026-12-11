using System.Text.Json;
using FractalMultiverse.Api.Domain;
using FractalMultiverse.Api.Endpoints;
using FractalMultiverse.Api.Generation;
using FractalMultiverse.Api.Trees;
using Microsoft.AspNetCore.Http;

namespace FractalMultiverse.Tests;

/// <summary>What an edit or reroll regenerates (tests/acceptance/README.md, "Editing and regeneration").</summary>
public class RegenerationPlanTests
{
    /// <summary>A small tree: S (seed) → A, B → A1, A2, B1, B2 → A11, A12, A21, A22.</summary>
    private sealed class Shape
    {
        private readonly Dictionary<string, PlanNode> _nodes = [];
        public Guid this[string name] => _nodes[name].Id;

        public Shape Add(string name, string? parent, NodeOrigin origin = NodeOrigin.Generated, NodeStatus status = NodeStatus.Ready, bool pinned = false)
        {
            var depth = parent is null ? 0 : _nodes[parent].Depth + 1;
            _nodes[name] = new PlanNode(Guid.NewGuid(), parent is null ? null : _nodes[parent].Id, depth, origin, status, pinned);
            return this;
        }

        public Shape Set(string name, NodeOrigin? origin = null, NodeStatus? status = null, bool? pinned = null)
        {
            var n = _nodes[name];
            _nodes[name] = n with { Origin = origin ?? n.Origin, Status = status ?? n.Status, Pinned = pinned ?? n.Pinned };
            return this;
        }

        public IReadOnlyCollection<PlanNode> Nodes => _nodes.Values;

        public HashSet<Guid> Ids(params string[] names) => [.. names.Select(n => this[n])];
    }

    private static Shape Full()
    {
        var s = new Shape().Add("S", null, NodeOrigin.Custom).Add("A", "S").Add("B", "S");
        foreach (var p in new[] { "A", "B" })
        {
            s.Add(p + "1", p).Add(p + "2", p);
        }
        foreach (var p in new[] { "A1", "A2" })
        {
            s.Add(p + "1", p).Add(p + "2", p);
        }
        return s;
    }

    private static readonly PlanShape B2D3 = new(2, 3, GenerationMode.Full);

    [Fact]
    public void WithNothingPinnedEverythingBelowIsRemovedAndTheRootIsRefilledDownToTheTreesDepth()
    {
        var s = Full();
        var plan = RegenerationPlan.For(s.Nodes, B2D3, s["A"]);

        Assert.Empty(plan.Kept);
        Assert.Equal(s.Ids("A1", "A2", "A11", "A12", "A21", "A22"), plan.Removed.ToHashSet());
        Assert.Equal(new Dictionary<Guid, int> { [s["A"]] = 2 }, plan.Refills);
        Assert.Equal(new Dictionary<Guid, int> { [s["A"]] = 2 }, plan.Levels);
        Assert.Equal(new RegenerationSize(6, 3, 6), plan.Size);
    }

    [Fact]
    public void APinnedNodeIsKeptWithTheNodesOnTheWayToItAndEachKeptNodeIsRefilledToTheBreadth()
    {
        var s = Full().Set("A11", pinned: true);
        var plan = RegenerationPlan.For(s.Nodes, B2D3, s["A"]);

        Assert.Equal(s.Ids("A1", "A11"), plan.Kept.ToHashSet());
        Assert.Equal(s.Ids("A2", "A12", "A21", "A22"), plan.Removed.ToHashSet());
        Assert.Equal(new Dictionary<Guid, int> { [s["A"]] = 1, [s["A1"]] = 1 }, plan.Refills);
        Assert.Equal(new Dictionary<Guid, int> { [s["A"]] = 2, [s["A1"]] = 1 }, plan.Levels);
        // A: one child with a level below it (1 + 2 nodes, 1 + 1 calls); A1: one leaf (1 node, 1 call).
        Assert.Equal(new RegenerationSize(4, 3, 4), plan.Size);
    }

    [Fact]
    public void CustomNodesAreKeptButDontCountTowardTheBreadth()
    {
        var s = Full().Add("C", "A", NodeOrigin.Custom).Add("C1", "C", NodeOrigin.Custom);
        var plan = RegenerationPlan.For(s.Nodes, B2D3, s["A"]);

        Assert.Equal(s.Ids("C", "C1"), plan.Kept.ToHashSet());
        Assert.Equal(new Dictionary<Guid, int> { [s["A"]] = 2 }, plan.Refills);
        Assert.Equal(new RegenerationSize(6, 3, 6), plan.Size);
    }

    [Fact]
    public void AKeptNodeWithNoGeneratedChildrenGetsNoneUnlessItsChildrenWereBeingGeneratedOrFailed()
    {
        var s = Full().Set("A11", pinned: true).Add("P", "A", pinned: true).Add("Q", "A", pinned: true).Add("R", "A", pinned: true);
        var plan = RegenerationPlan.For(s.Nodes, new PlanShape(4, 3, GenerationMode.Full), s["A"]);
        // A has 4 kept generated children (A1, P, Q, R): full. P, Q and R never had children.
        Assert.Equal(new Dictionary<Guid, int> { [s["A1"]] = 3 }, plan.Refills);

        foreach (var status in new[] { NodeStatus.Pending, NodeStatus.Generating, NodeStatus.Error })
        {
            s.Set("P", status: status);
            var again = RegenerationPlan.For(s.Nodes, new PlanShape(4, 3, GenerationMode.Full), s["A"]);
            Assert.Equal(new Dictionary<Guid, int> { [s["A1"]] = 3, [s["P"]] = 4 }, again.Refills);
            Assert.Equal(1, again.Levels[s["P"]]);
        }
    }

    [Fact]
    public void ARootThatNeverHadChildrenGeneratesNothing()
    {
        var s = new Shape().Add("S", null, NodeOrigin.Custom).Add("A", "S");
        var plan = RegenerationPlan.For(s.Nodes, B2D3, s["A"]);
        Assert.Empty(plan.Refills);
        Assert.Equal(new RegenerationSize(0, 0, 0), plan.Size);
    }

    [Fact]
    public void NodesAtTheTreesDepthGetNoChildren()
    {
        var s = Full().Set("A11", pinned: true);
        var plan = RegenerationPlan.For(s.Nodes, new PlanShape(2, 2, GenerationMode.Full), s["A"]);
        // A1 is at depth 2, the tree's depth: kept with its pinned child, but not refilled.
        Assert.Equal(new Dictionary<Guid, int> { [s["A"]] = 1 }, plan.Refills);
        Assert.Equal(new Dictionary<Guid, int> { [s["A"]] = 1 }, plan.Levels);

        var leaf = RegenerationPlan.For(s.Nodes, new PlanShape(2, 2, GenerationMode.Full), s["A1"]);
        Assert.Empty(leaf.Refills);
        Assert.Equal(s.Ids("A11"), leaf.Kept.ToHashSet());
        Assert.Equal(s.Ids("A12"), leaf.Removed.ToHashSet());
        Assert.Equal(new RegenerationSize(0, 0, 1), leaf.Size);
    }

    [Fact]
    public void InLazyModeEachRefillIsOneLevel()
    {
        var s = Full().Set("A11", pinned: true);
        var plan = RegenerationPlan.For(s.Nodes, new PlanShape(2, 3, GenerationMode.Lazy), s["A"]);
        Assert.Equal(new Dictionary<Guid, int> { [s["A"]] = 1, [s["A1"]] = 1 }, plan.Levels);
        Assert.Equal(new RegenerationSize(2, 2, 4), plan.Size);
    }

    [Fact]
    public void AFullRootIsNotRefilled()
    {
        var s = Full().Set("A1", pinned: true).Set("A2", pinned: true);
        var plan = RegenerationPlan.For(s.Nodes, B2D3, s["A"]);
        Assert.Equal(s.Ids("A1", "A2"), plan.Kept.ToHashSet());
        Assert.Equal(new Dictionary<Guid, int> { [s["A1"]] = 2, [s["A2"]] = 2 }, plan.Refills);

        var narrower = RegenerationPlan.For(s.Nodes, new PlanShape(1, 3, GenerationMode.Full), s["A"]);
        Assert.DoesNotContain(s["A"], narrower.Refills.Keys);
    }

    [Fact]
    public void NodesOutsideTheRootsSubtreeAreNeitherKeptNorRemoved()
    {
        var s = Full().Set("B1", pinned: true);
        var plan = RegenerationPlan.For(s.Nodes, B2D3, s["A"]);
        Assert.Empty(plan.Kept);
        Assert.DoesNotContain(s["B1"], plan.Removed);
        Assert.DoesNotContain(s["B"], plan.Removed);
        Assert.DoesNotContain(s["A"], plan.Removed);

        var fromSeed = RegenerationPlan.For(s.Nodes, B2D3, s["S"]);
        Assert.Equal(s.Ids("B", "B1"), fromSeed.Kept.ToHashSet());
        Assert.Equal(new Dictionary<Guid, int> { [s["S"]] = 1, [s["B"]] = 1 }, fromSeed.Refills);
        Assert.Equal(new Dictionary<Guid, int> { [s["S"]] = 3, [s["B"]] = 2 }, fromSeed.Levels);
    }

    [Fact]
    public void TheRootMustBeOneOfTheNodes()
    {
        var s = Full();
        Assert.Throws<ArgumentException>(() => RegenerationPlan.For(s.Nodes, B2D3, Guid.NewGuid()));
        Assert.Throws<ArgumentNullException>(() => RegenerationPlan.For(null!, B2D3, s["A"]));
        Assert.Throws<ArgumentNullException>(() => RegenerationPlan.For(s.Nodes, null!, s["A"]));
    }

    [Theory]
    [InlineData(2, 2, null, 6)]
    [InlineData(2, 2, 1, 3)]
    [InlineData(3, 1, null, 3)]
    [InlineData(3, 1, 2, 2)]
    [InlineData(2, 3, 1, 7)]
    public void AJobReservesItsOwnChildrenAndTheLevelsBelowThem(int breadth, int levels, int? count, long reserved) =>
        Assert.Equal(reserved, RegenerationPlan.Reservation(breadth, levels, count));

    [Fact]
    public void OnlyCustomNodesDontCountTowardTheBreadth()
    {
        Assert.True(RegenerationPlan.CountsTowardBreadth(NodeOrigin.Generated));
        Assert.True(RegenerationPlan.CountsTowardBreadth(NodeOrigin.Edited));
        Assert.False(RegenerationPlan.CountsTowardBreadth(NodeOrigin.Custom));
    }

    [Fact]
    public void QuotaReservationsUseEachJobsCount()
    {
        Assert.Equal(0, GenerationQuota.ReservedByJob([]));
        Assert.Equal(6 + 3 + 2, GenerationQuota.ReservedByJob([(2, 2, null), (2, 2, 1), (2, 1, null)]));
    }
}

/// <summary>The body of PATCH /api/trees/{treeId}/nodes/{nodeId}.</summary>
public class NodeEditRequestTests
{
    private static Parsed<NodeEdit> Parse(object body) => TreeRequests.ParseEdit(JsonSerializer.SerializeToElement(body));

    [Fact]
    public void AnEditNeedsItsVersionAndReadsEveryFieldItGives()
    {
        var edit = Parse(new { version = 3, title = "  New title ", summary = "S", timeLabel = "1999", timeOffset = 2.5, divergence = "D", origin = "custom", pinned = true }).Value!;
        Assert.Equal(new NodeEdit(3, "New title", "S", "1999", 2.5, "D"), edit);
        Assert.Equal(new NodeEdit(-4, null, "", null, null, null), Parse(new { version = -4, summary = "" }).Value);
        Assert.Equal(new NodeEdit(1, null, null, null, 0, null), Parse(new { version = 1, timeOffset = 0 }).Value);
        Assert.Equal(new NodeEdit(1, null, null, "", null, ""), Parse(new { version = 1, timeLabel = "", divergence = "" }).Value);
    }

    [Theory]
    [InlineData("""{"title":"x"}""", "Version is required.")]
    [InlineData("""{"version":null,"title":"x"}""", "Version is required.")]
    [InlineData("""{"version":"1","title":"x"}""", "Version must be a whole number.")]
    [InlineData("""{"version":1.5,"title":"x"}""", "Version must be a whole number.")]
    [InlineData("""{"version":3000000000,"title":"x"}""", "Version must be a whole number.")]
    [InlineData("""{"version":1}""", "Change at least one of title, summary, timeLabel, timeOffset and divergence.")]
    [InlineData("""{"version":1,"title":null,"origin":"custom"}""", "Change at least one of title, summary, timeLabel, timeOffset and divergence.")]
    [InlineData("""{"version":1,"title":"   "}""", "Title can't be empty.")]
    [InlineData("""{"version":1,"title":5}""", "Title must be text.")]
    [InlineData("""{"version":1,"summary":false}""", "Summary must be text.")]
    [InlineData("""{"version":1,"timeLabel":[]}""", "Time label must be text.")]
    [InlineData("""{"version":1,"divergence":{}}""", "Divergence must be text.")]
    [InlineData("""{"version":1,"timeOffset":"3"}""", "Time offset must be a number.")]
    [InlineData("""[1]""", "Send the edit as a JSON object.")]
    [InlineData("""{"version":"x"}""", "Version must be a whole number.")]
    public void AnInvalidEditIsRefusedWithAMessage(string json, string message)
    {
        using var doc = JsonDocument.Parse(json);
        var parsed = TreeRequests.ParseEdit(doc.RootElement);
        Assert.Null(parsed.Value);
        Assert.Equal(message, parsed.Error);
    }

    [Theory]
    [InlineData("title", Limits.Title, "Title")]
    [InlineData("summary", Limits.Summary, "Summary")]
    [InlineData("timeLabel", Limits.TimeLabel, "Time label")]
    [InlineData("divergence", Limits.Divergence, "Divergence")]
    public void FieldsHaveTheSameLimitsAsCustomNodes(string field, int limit, string label)
    {
        Assert.NotNull(Parse(new Dictionary<string, object> { ["version"] = 1, [field] = new string('x', limit) }).Value);
        var over = Parse(new Dictionary<string, object> { ["version"] = 1, [field] = new string('x', limit + 1) });
        Assert.Equal($"{label} can be at most {limit} characters.", over.Error);
    }
}

/// <summary>How editing results become responses.</summary>
public class EditingResponseTests
{
    private static int Status(IResult result) => Assert.IsAssignableFrom<IStatusCodeHttpResult>(result).StatusCode ?? 200;

    private static readonly RegenerationSize Size = new(6, 3, 4);

    [Fact]
    public void EachOutcomeHasItsStatus()
    {
        Assert.Equal(202, Status(EditingEndpoints.Respond(new EditResult(EditOutcome.Accepted, Size: Size))));
        Assert.Equal(200, Status(EditingEndpoints.Respond(new EditResult(EditOutcome.Ok))));
        Assert.Equal(400, Status(EditingEndpoints.Respond(new EditResult(EditOutcome.Invalid, Message: "No."))));
        Assert.Equal(400, Status(EditingEndpoints.Respond(new EditResult(EditOutcome.TooDeep, Depth: 3))));
        Assert.Equal(403, Status(EditingEndpoints.Respond(new EditResult(EditOutcome.NoKey))));
        Assert.Equal(404, Status(EditingEndpoints.Respond(new EditResult(EditOutcome.NotFound))));
        Assert.Equal(409, Status(EditingEndpoints.Respond(new EditResult(EditOutcome.Conflict, Message: "No."))));
        Assert.Equal(409, Status(EditingEndpoints.Respond(new EditResult(EditOutcome.OverCap, Requested: 5, Remaining: 1))));
        Assert.Throws<ArgumentNullException>(() => EditingEndpoints.Respond(null!));
    }

    [Fact]
    public void AnAcceptedEditAnswersWithTheNodeAndTheSize()
    {
        var body = EditingEndpoints.AcceptedBody(new EditResult(EditOutcome.Accepted, Size: Size));
        Assert.Equal(["projectedNodes", "projectedCalls", "removedNodes", "node"], body.Keys);
        Assert.Equal([6L, 3L, 4L, null], body.Values);
        Assert.Throws<ArgumentNullException>(() => EditingEndpoints.AcceptedBody(null!));
        Assert.Throws<ArgumentNullException>(() => EditingEndpoints.SizeBody(null!));
    }

    [Fact]
    public void RefusalsMapToTheSameGenerationRefusals()
    {
        Assert.Equal(new GenerationResult(GenerationOutcome.Accepted, new Projection(6, 3)),
            EditingService.ToGeneration(new EditResult(EditOutcome.Accepted, Size: Size)));
        Assert.Equal(new GenerationResult(GenerationOutcome.NotFound), EditingService.ToGeneration(new EditResult(EditOutcome.NotFound)));
        Assert.Equal(new GenerationResult(GenerationOutcome.NoKey), EditingService.ToGeneration(new EditResult(EditOutcome.NoKey)));
        Assert.Equal(new GenerationResult(GenerationOutcome.OverCap, Requested: 5, Remaining: 2),
            EditingService.ToGeneration(new EditResult(EditOutcome.OverCap, Requested: 5, Remaining: 2)));
        Assert.Equal(new GenerationResult(GenerationOutcome.TooDeep, Depth: 3), EditingService.ToGeneration(new EditResult(EditOutcome.TooDeep, Depth: 3)));
        Assert.Equal(new GenerationResult(GenerationOutcome.Conflict, Message: "m"), EditingService.ToGeneration(new EditResult(EditOutcome.Conflict, Message: "m")));
        Assert.Throws<ArgumentOutOfRangeException>(() => EditingService.ToGeneration(new EditResult(EditOutcome.Ok)));
        Assert.Throws<ArgumentNullException>(() => EditingService.ToGeneration(null!));
    }

    [Fact]
    public void ARerollNeedsRoomBelowAReadyNodeWithGeneratedChildren()
    {
        var node = new Node { Status = NodeStatus.Ready };
        Assert.Null(EditingService.RerollRefusal(node, new RerollState(1, 2, true)));
        Assert.Equal(new EditResult(EditOutcome.TooDeep, Depth: 2), EditingService.RerollRefusal(node, new RerollState(2, 2, true)));
        Assert.Equal(new EditResult(EditOutcome.Conflict, Message: EditingService.NothingToReroll), EditingService.RerollRefusal(node, new RerollState(1, 2, false)));
        foreach (var status in new[] { NodeStatus.Pending, NodeStatus.Generating, NodeStatus.Error })
        {
            Assert.Equal(new EditResult(EditOutcome.Conflict, Message: EditingService.NotReady),
                EditingService.RerollRefusal(new Node { Status = status }, new RerollState(1, 2, true)));
        }
        Assert.Throws<ArgumentNullException>(() => EditingService.RerollRefusal(null!, new RerollState(1, 2, true)));
        Assert.Throws<ArgumentNullException>(() => EditingService.RerollRefusal(node, null!));
    }
}
