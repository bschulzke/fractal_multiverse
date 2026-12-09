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
            e.HasIndex(x => new { x.Status, x.CreatedAt });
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
}
