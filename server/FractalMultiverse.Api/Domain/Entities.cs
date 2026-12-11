namespace FractalMultiverse.Api.Domain;

public enum AuthProvider { Google, GitHub }
public enum TimeMode { Fixed, Adaptive }
public enum GenerationMode { Full, Lazy }
public enum ModelFamily { Haiku, Sonnet, Opus }
public enum NodeOrigin { Generated, Edited, Custom }
public enum NodeStatus { Pending, Generating, Ready, Stale, Error }
public enum JobStatus { Queued, Running, Done, Failed, Cancelled }

/// <summary>What started a regeneration: an edit marks the kept nodes stale when it takes effect; a reroll doesn't.</summary>
public enum RegenerationKind { Edit, Reroll }

/// <summary>Size limits from the spec's "Limits and abuse protection" section.</summary>
public static class Limits
{
    public const int Title = 120;
    public const int Summary = 1200;
    public const int Divergence = 200;
    public const int TimeLabel = 60;
    public const int NodesPerUser = 5000;
    public const int SignupsPerIpPerDay = 3;
}

public class User
{
    public Guid Id { get; set; }
    public AuthProvider Provider { get; set; }
    public string ProviderUserId { get; set; } = "";
    public string Email { get; set; } = "";
    public DateTimeOffset CreatedAt { get; set; }
    /// <summary>Set once the user registers a working API key.</summary>
    public DateTimeOffset? ActivatedAt { get; set; }
    /// <summary>Kept in step with node inserts and deletes, so the cap check needs no count query.</summary>
    public int NodeCount { get; set; }

    public ApiKey? ApiKey { get; set; }
    public List<Tree> Trees { get; set; } = [];
}

public class ApiKey
{
    public Guid UserId { get; set; }
    public User User { get; set; } = null!;
    /// <summary>HMAC-SHA256 of the key with a server-side secret; unique across accounts.</summary>
    public byte[] KeyHash { get; set; } = [];
    /// <summary>The key, encrypted with ASP.NET Data Protection.</summary>
    public string EncryptedKey { get; set; } = "";
    /// <summary>Last 4 characters, for display only.</summary>
    public string KeyHint { get; set; } = "";
    public DateTimeOffset ValidatedAt { get; set; }
}

public class Tree
{
    public Guid Id { get; set; }
    public Guid UserId { get; set; }
    public string Title { get; set; } = "";
    public int Breadth { get; set; }
    public int Depth { get; set; }
    public TimeMode TimeMode { get; set; }
    /// <summary>Fixed step between generations, in years.</summary>
    public double TimeStep { get; set; }
    /// <summary>Adaptive mode bounds, in years.</summary>
    public double MinJump { get; set; }
    public double MaxJump { get; set; }
    /// <summary>0 = plausible, 100 = speculative.</summary>
    public int Tone { get; set; }
    public GenerationMode GenerationMode { get; set; }
    public ModelFamily Model { get; set; } = ModelFamily.Sonnet;
    /// <summary>The idempotency key of the last accepted start of generation, if it had one.</summary>
    public string? GenerationKey { get; set; }
    public DateTimeOffset CreatedAt { get; set; }
    public DateTimeOffset UpdatedAt { get; set; }

    public List<Node> Nodes { get; set; } = [];
}

public class Node
{
    public Guid Id { get; set; }
    public Guid TreeId { get; set; }
    /// <summary>Null for the seed.</summary>
    public Guid? ParentId { get; set; }
    public string Title { get; set; } = "";
    public string Summary { get; set; } = "";
    public string TimeLabel { get; set; } = "";
    /// <summary>Years since the seed.</summary>
    public double TimeOffset { get; set; }
    public string Divergence { get; set; } = "";
    public NodeOrigin Origin { get; set; }
    public NodeStatus Status { get; set; }
    public bool Pinned { get; set; }
    /// <summary>Raised on every edit; job results tagged with an older version are discarded.</summary>
    public int Version { get; set; } = 1;
    public int SortOrder { get; set; }
    public DateTimeOffset CreatedAt { get; set; }
    /// <summary>For status Error: a short, generic message for the user. Null otherwise.</summary>
    public string? Error { get; set; }
    /// <summary>Set on the nodes an edit kept below it once the edit took effect, until Keep or an edit of the node.</summary>
    public bool Stale { get; set; }
    /// <summary>
    /// On the root of a regeneration (the edited or rerolled node): the regeneration's ID while it runs, and after it
    /// fails, so Retry runs it again. Null otherwise. Its jobs carry the same ID.
    /// </summary>
    public Guid? RegenerationId { get; set; }
    /// <summary>With <see cref="RegenerationId"/>: whether an edit or a reroll started the regeneration.</summary>
    public RegenerationKind? RegenerationKind { get; set; }
    /// <summary>
    /// Set on a node a regeneration generated, until the whole regeneration has succeeded: the ID of that regeneration.
    /// Such a node isn't part of the tree yet, so no read shows it. Null for every node of the tree.
    /// </summary>
    public Guid? StagedFor { get; set; }
}

public class GenerationJob
{
    public Guid Id { get; set; }
    public Guid TreeId { get; set; }
    public Guid ParentNodeId { get; set; }
    public int ParentVersion { get; set; }
    public JobStatus Status { get; set; }
    public int Attempts { get; set; }
    public string? Error { get; set; }
    public DateTimeOffset CreatedAt { get; set; }
    /// <summary>
    /// Levels this job generates: its parent's children, and (when more than 1) the levels below them,
    /// through child jobs it queues when it saves. Its reservation under the node cap follows from it.
    /// </summary>
    public int Levels { get; set; } = 1;
    /// <summary>While Running: the worker holding the job renews this; once it passes, the job is abandoned.</summary>
    public DateTimeOffset? LeaseExpiresAt { get; set; }
    /// <summary>While Running: identifies the claim, so only the worker that holds it can save or fail the job.</summary>
    public Guid? ClaimToken { get; set; }
    /// <summary>For a job of a regeneration: its ID (see <see cref="Node.RegenerationId"/>). Null for other jobs.</summary>
    public Guid? RegenerationId { get; set; }
    /// <summary>Children the job's own call asks for; null means the tree's breadth. Its child jobs always ask for the breadth.</summary>
    public int? Count { get; set; }
}

/// <summary>A signed-in browser session. Signing out deletes the row, so a copied cookie stops working.</summary>
public class Session
{
    public Guid Id { get; set; }
    public Guid UserId { get; set; }
    public DateTimeOffset CreatedAt { get; set; }
    public DateTimeOffset ExpiresAt { get; set; }
}

/// <summary>
/// One new account, for the per-IP signup limit. Holds a keyed hash of the client IP, never the IP itself,
/// and rows older than a day are deleted as new ones are added.
/// </summary>
public class Signup
{
    public Guid Id { get; set; }
    public byte[] IpHash { get; set; } = [];
    public DateTimeOffset CreatedAt { get; set; }
}
