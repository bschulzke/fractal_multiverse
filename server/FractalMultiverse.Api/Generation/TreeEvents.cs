using System.Collections.Concurrent;
using System.Threading.Channels;
using FractalMultiverse.Api.Data;
using Microsoft.EntityFrameworkCore;
using Npgsql;

namespace FractalMultiverse.Api.Generation;

/// <summary>
/// "A node of this tree was added or changed", sent with Postgres NOTIFY in the transaction that made the
/// change, so it is delivered only if that transaction commits. It names the node; listeners read the node
/// itself, so an event never carries more than its owner may see.
/// </summary>
public sealed record NodeChanged(Guid TreeId, Guid NodeId);

public static class TreeEvents
{
    public const string Channel = "tree_events";

    /// <summary>Queues a NOTIFY for each node, delivered when the caller's transaction commits.</summary>
    public static async Task NotifyAsync(AppDbContext db, Guid treeId, IEnumerable<Guid> nodeIds, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(db);
        ArgumentNullException.ThrowIfNull(nodeIds);
        foreach (var nodeId in nodeIds)
        {
            var payload = Payload(new NodeChanged(treeId, nodeId));
            await db.Database.ExecuteSqlInterpolatedAsync($"SELECT pg_notify({Channel}, {payload})", ct);
        }
    }

    public static string Payload(NodeChanged change)
    {
        ArgumentNullException.ThrowIfNull(change);
        return string.Create(System.Globalization.CultureInfo.InvariantCulture, $"{change.TreeId:N}:{change.NodeId:N}");
    }

    /// <summary>The change a payload names, or null if it isn't one.</summary>
    public static NodeChanged? Parse(string? payload)
    {
        var parts = payload?.Split(':');
        return parts is [var tree, var node]
            && Guid.TryParseExact(tree, "N", out var treeId)
            && Guid.TryParseExact(node, "N", out var nodeId)
                ? new NodeChanged(treeId, nodeId)
                : null;
    }
}

/// <summary>Hands each node change to the event streams open on its tree, in this process.</summary>
public sealed class TreeEventHub
{
    /// <summary>Changes a slow stream may fall behind by before the oldest are dropped; it reloads the node anyway.</summary>
    public const int Capacity = 1000;

    private readonly ConcurrentDictionary<Guid, ConcurrentDictionary<Channel<Guid>, byte>> _streams = new();

    /// <summary>Opens a stream of the IDs of the tree's nodes as they change. Dispose the subscription to close it.</summary>
    public Subscription Subscribe(Guid treeId)
    {
        var channel = Channel.CreateBounded<Guid>(new BoundedChannelOptions(Capacity)
        {
            FullMode = BoundedChannelFullMode.DropOldest,
            SingleReader = true,
        });
        _streams.GetOrAdd(treeId, _ => new()).TryAdd(channel, 0);
        return new Subscription(this, treeId, channel);
    }

    public void Publish(NodeChanged change)
    {
        ArgumentNullException.ThrowIfNull(change);
        if (_streams.TryGetValue(change.TreeId, out var streams))
        {
            foreach (var channel in streams.Keys)
            {
                channel.Writer.TryWrite(change.NodeId);
            }
        }
    }

    /// <summary>Streams open on a tree.</summary>
    public int Count(Guid treeId) => _streams.TryGetValue(treeId, out var streams) ? streams.Count : 0;

    private void Remove(Guid treeId, Channel<Guid> channel)
    {
        if (_streams.TryGetValue(treeId, out var streams))
        {
            streams.TryRemove(channel, out _);
            if (streams.IsEmpty)
            {
                _streams.TryRemove(new KeyValuePair<Guid, ConcurrentDictionary<Channel<Guid>, byte>>(treeId, streams));
            }
        }
        channel.Writer.TryComplete();
    }

    public sealed class Subscription(TreeEventHub hub, Guid treeId, Channel<Guid> channel) : IDisposable
    {
        public ChannelReader<Guid> Changes => channel.Reader;

        public void Dispose() => hub.Remove(treeId, channel);
    }
}

/// <summary>
/// Listens on the tree_events channel with a connection of its own, and publishes each change to the hub.
/// If the connection drops, it reconnects after a pause.
/// </summary>
public sealed partial class TreeEventListener(IConfiguration config, TreeEventHub hub, ILogger<TreeEventListener> logger) : BackgroundService
{
    public static readonly TimeSpan ReconnectDelay = TimeSpan.FromSeconds(2);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var connectionString = config.GetConnectionString("Default");
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await using var connection = new NpgsqlConnection(connectionString);
                await connection.OpenAsync(stoppingToken);
                connection.Notification += (_, e) =>
                {
                    if (TreeEvents.Parse(e.Payload) is { } change)
                    {
                        hub.Publish(change);
                    }
                };
                await using (var listen = new NpgsqlCommand($"LISTEN {TreeEvents.Channel}", connection))
                {
                    await listen.ExecuteNonQueryAsync(stoppingToken);
                }
                while (!stoppingToken.IsCancellationRequested)
                {
                    await connection.WaitAsync(stoppingToken);
                }
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                return;
            }
            catch (Exception ex) when (ex is NpgsqlException or InvalidOperationException or System.Net.Sockets.SocketException or IOException)
            {
                LogListenFailed(logger, ex.GetType().Name);
            }
            try
            {
                await Task.Delay(ReconnectDelay, stoppingToken);
            }
            catch (OperationCanceledException)
            {
                return;
            }
        }
    }

    [LoggerMessage(Level = LogLevel.Warning, Message = "Tree events: the listening connection failed ({Error}); reconnecting")]
    private static partial void LogListenFailed(ILogger logger, string error);
}
