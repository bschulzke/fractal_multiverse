using FractalMultiverse.Api.Domain;
using Microsoft.EntityFrameworkCore;

namespace FractalMultiverse.Api.Data;

public class AppDbContext(DbContextOptions<AppDbContext> options) : DbContext(options)
{
    public DbSet<User> Users => Set<User>();
    public DbSet<ApiKey> ApiKeys => Set<ApiKey>();
    public DbSet<Tree> Trees => Set<Tree>();
    public DbSet<Node> Nodes => Set<Node>();
    public DbSet<GenerationJob> GenerationJobs => Set<GenerationJob>();
    public DbSet<Session> Sessions => Set<Session>();
    public DbSet<Signup> Signups => Set<Signup>();

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        modelBuilder.Entity<User>(e =>
        {
            // The node cap holds even if application code gets it wrong (SPEC.md, "Limits").
            e.ToTable("users", t => t.HasCheckConstraint(
                "CK_users_NodeCount_within_cap", $"\"NodeCount\" BETWEEN 0 AND {Limits.NodesPerUser}"));
            e.Property(x => x.Provider).HasConversion<string>().HasMaxLength(16);
            e.Property(x => x.ProviderUserId).HasMaxLength(128);
            e.Property(x => x.Email).HasMaxLength(320);
            e.HasIndex(x => new { x.Provider, x.ProviderUserId }).IsUnique();
            e.HasOne(x => x.ApiKey).WithOne(k => k.User)
                .HasForeignKey<ApiKey>(k => k.UserId).OnDelete(DeleteBehavior.Cascade);
            e.HasMany(x => x.Trees).WithOne()
                .HasForeignKey(t => t.UserId).OnDelete(DeleteBehavior.Cascade);
        });

        modelBuilder.Entity<ApiKey>(e =>
        {
            e.ToTable("api_keys");
            e.HasKey(x => x.UserId);
            e.Property(x => x.KeyHash).HasMaxLength(32);
            e.HasIndex(x => x.KeyHash).IsUnique();
            e.Property(x => x.KeyHint).HasMaxLength(4);
        });

        modelBuilder.Entity<Tree>(e =>
        {
            e.ToTable("trees");
            e.Property(x => x.Title).HasMaxLength(Limits.Title);
            e.Property(x => x.TimeMode).HasConversion<string>().HasMaxLength(16);
            e.Property(x => x.GenerationMode).HasConversion<string>().HasMaxLength(16);
            e.Property(x => x.Model).HasConversion<string>().HasMaxLength(16);
            e.Property(x => x.GenerationKey).HasMaxLength(100);
            e.HasMany(x => x.Nodes).WithOne()
                .HasForeignKey(n => n.TreeId).OnDelete(DeleteBehavior.Cascade);
        });

        modelBuilder.Entity<Node>(e =>
        {
            e.ToTable("nodes");
            e.Property(x => x.Title).HasMaxLength(Limits.Title);
            e.Property(x => x.Summary).HasMaxLength(Limits.Summary);
            e.Property(x => x.Divergence).HasMaxLength(Limits.Divergence);
            e.Property(x => x.TimeLabel).HasMaxLength(Limits.TimeLabel);
            e.Property(x => x.Origin).HasConversion<string>().HasMaxLength(16);
            e.Property(x => x.Status).HasConversion<string>().HasMaxLength(16);
            e.Property(x => x.Error).HasMaxLength(300);
            e.Property(x => x.Stale).HasDefaultValue(false);
            e.Property(x => x.RegenerationKind).HasConversion<string>().HasMaxLength(16);
            // Nodes a regeneration has generated but not yet put in place are no part of the tree: every
            // query leaves them out unless it asks for them (IgnoreQueryFilters).
            e.HasQueryFilter(x => x.StagedFor == null);
            e.HasIndex(x => x.StagedFor);
            // Adjacency list: each node points to its parent; deleting a node removes its subtree.
            e.HasOne<Node>().WithMany()
                .HasForeignKey(x => x.ParentId).OnDelete(DeleteBehavior.Cascade);
            e.HasIndex(x => new { x.TreeId, x.ParentId });
        });

        modelBuilder.Entity<GenerationJob>(e =>
        {
            e.ToTable("generation_jobs");
            e.Property(x => x.Status).HasConversion<string>().HasMaxLength(16);
            e.Property(x => x.Error).HasMaxLength(1000);
            // Rows inserted without it (older rows, test seeds) generate one level.
            e.Property(x => x.Levels).HasDefaultValue(1);
            e.HasIndex(x => new { x.Status, x.CreatedAt });
            e.HasIndex(x => x.RegenerationId);
            e.HasOne<Tree>().WithMany()
                .HasForeignKey(x => x.TreeId).OnDelete(DeleteBehavior.Cascade);
            e.HasOne<Node>().WithMany()
                .HasForeignKey(x => x.ParentNodeId).OnDelete(DeleteBehavior.Cascade);
        });

        modelBuilder.Entity<Session>(e =>
        {
            e.ToTable("sessions");
            e.HasOne<User>().WithMany()
                .HasForeignKey(x => x.UserId).OnDelete(DeleteBehavior.Cascade);
        });

        modelBuilder.Entity<Signup>(e =>
        {
            e.ToTable("signups");
            e.Property(x => x.IpHash).HasMaxLength(32);
            e.HasIndex(x => new { x.IpHash, x.CreatedAt });
        });
    }

    /// <summary>
    /// Columns added after the first release. EnsureCreated makes a new database whole but never changes
    /// an existing one, so these are added where missing. Each is nullable or has a default, so rows written
    /// before (or by tests that list their columns) stay valid.
    /// </summary>
    public const string AddedColumnsSql = """
        ALTER TABLE trees ADD COLUMN IF NOT EXISTS "GenerationKey" character varying(100) NULL;
        ALTER TABLE nodes ADD COLUMN IF NOT EXISTS "Error" character varying(300) NULL;
        ALTER TABLE generation_jobs ADD COLUMN IF NOT EXISTS "Levels" integer NOT NULL DEFAULT 1;
        ALTER TABLE generation_jobs ADD COLUMN IF NOT EXISTS "LeaseExpiresAt" timestamp with time zone NULL;
        ALTER TABLE generation_jobs ADD COLUMN IF NOT EXISTS "ClaimToken" uuid NULL;
        ALTER TABLE nodes ADD COLUMN IF NOT EXISTS "Stale" boolean NOT NULL DEFAULT false;
        ALTER TABLE nodes ADD COLUMN IF NOT EXISTS "RegenerationId" uuid NULL;
        ALTER TABLE nodes ADD COLUMN IF NOT EXISTS "RegenerationKind" character varying(16) NULL;
        ALTER TABLE nodes ADD COLUMN IF NOT EXISTS "StagedFor" uuid NULL;
        CREATE INDEX IF NOT EXISTS "IX_nodes_StagedFor" ON nodes ("StagedFor");
        ALTER TABLE generation_jobs ADD COLUMN IF NOT EXISTS "RegenerationId" uuid NULL;
        ALTER TABLE generation_jobs ADD COLUMN IF NOT EXISTS "Count" integer NULL;
        CREATE INDEX IF NOT EXISTS "IX_generation_jobs_RegenerationId" ON generation_jobs ("RegenerationId");
        """;
}
