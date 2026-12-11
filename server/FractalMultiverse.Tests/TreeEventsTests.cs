using FractalMultiverse.Api.Endpoints;
using FractalMultiverse.Api.Generation;

namespace FractalMultiverse.Tests;

/// <summary>Node-change notifications and the in-process hub that hands them to open event streams.</summary>
public class TreeEventsTests
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    [Fact]
    public void APayloadNamesTheTreeAndNodeAndReadsBack()
    {
        var change = new NodeChanged(Guid.NewGuid(), Guid.NewGuid());
        var payload = TreeEvents.Payload(change);
        Assert.Equal($"{change.TreeId:N}:{change.NodeId:N}", payload);
        Assert.Equal(change, TreeEvents.Parse(payload));
        Assert.Equal("tree_events", TreeEvents.Channel);
        Assert.Throws<ArgumentNullException>(() => TreeEvents.Payload(null!));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("abc")]
    [InlineData("00000000000000000000000000000001")]
    [InlineData("00000000000000000000000000000001:x")]
    [InlineData("x:00000000000000000000000000000001")]
    [InlineData("00000000-0000-0000-0000-000000000001:00000000000000000000000000000001")]
    [InlineData("00000000000000000000000000000001:00000000000000000000000000000001:00000000000000000000000000000001")]
    public void AnythingElseIsNotAChange(string? payload) => Assert.Null(TreeEvents.Parse(payload));

    [Fact]
    public async Task AStreamGetsChangesToItsTreeOnly()
    {
        var hub = new TreeEventHub();
        var (tree, other, node) = (Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid());
        using var sub = hub.Subscribe(tree);
        using var otherSub = hub.Subscribe(other);
        hub.Publish(new NodeChanged(tree, node));
        Assert.Equal(node, await sub.Changes.ReadAsync(Ct));
        Assert.False(otherSub.Changes.TryRead(out _));
        Assert.Throws<ArgumentNullException>(() => hub.Publish(null!));
    }

    [Fact]
    public void EveryStreamOnATreeGetsEachChange()
    {
        var hub = new TreeEventHub();
        var tree = Guid.NewGuid();
        using var a = hub.Subscribe(tree);
        using var b = hub.Subscribe(tree);
        Assert.Equal(2, hub.Count(tree));
        var node = Guid.NewGuid();
        hub.Publish(new NodeChanged(tree, node));
        Assert.True(a.Changes.TryRead(out var fromA));
        Assert.True(b.Changes.TryRead(out var fromB));
        Assert.Equal((node, node), (fromA, fromB));
    }

    [Fact]
    public void AClosedStreamIsRemovedAndCompleted()
    {
        var hub = new TreeEventHub();
        var tree = Guid.NewGuid();
        var kept = hub.Subscribe(tree);
        var closed = hub.Subscribe(tree);
        closed.Dispose();
        Assert.Equal(1, hub.Count(tree));
        Assert.True(closed.Changes.Completion.IsCompleted);
        hub.Publish(new NodeChanged(tree, Guid.NewGuid()));
        Assert.True(kept.Changes.TryRead(out _));
        kept.Dispose();
        Assert.Equal(0, hub.Count(tree));
        Assert.Equal(0, hub.Count(Guid.NewGuid()));
        // Publishing to a tree nobody watches does nothing.
        hub.Publish(new NodeChanged(tree, Guid.NewGuid()));
        // A tree whose last stream closed can be watched again.
        using var again = hub.Subscribe(tree);
        Assert.Equal(1, hub.Count(tree));
    }

    [Fact]
    public void AStreamThatFallsBehindKeepsTheNewestChanges()
    {
        var hub = new TreeEventHub();
        var tree = Guid.NewGuid();
        using var sub = hub.Subscribe(tree);
        var nodes = Enumerable.Range(0, TreeEventHub.Capacity + 5).Select(_ => Guid.NewGuid()).ToList();
        foreach (var n in nodes)
        {
            hub.Publish(new NodeChanged(tree, n));
        }
        var read = new List<Guid>();
        while (sub.Changes.TryRead(out var n))
        {
            read.Add(n);
        }
        Assert.Equal(nodes.Skip(5), read);
    }

    [Theory]
    [InlineData("node", "{\"a\":1}", "event: node\ndata: {\"a\":1}\n\n")]
    [InlineData("node", "line1\nline2", "event: node\ndata: line1\ndata: line2\n\n")]
    public void AnEventIsWrittenInTheEventStreamFormat(string name, string data, string expected)
    {
        Assert.Equal(expected, GenerationEndpoints.Event(name, data));
        Assert.Throws<ArgumentNullException>(() => GenerationEndpoints.Event(name, null!));
    }
}
