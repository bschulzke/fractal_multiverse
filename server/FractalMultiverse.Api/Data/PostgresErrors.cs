using Npgsql;

namespace FractalMultiverse.Api.Data;

public static class PostgresErrors
{
    /// <summary>The Postgres error behind an exception, however EF Core wrapped it.</summary>
    public static PostgresException? Find(Exception? ex)
    {
        for (var e = ex; e is not null; e = e.InnerException)
        {
            if (e is PostgresException pg)
            {
                return pg;
            }
        }
        return null;
    }

    public static bool IsUniqueViolation(Exception ex) =>
        Find(ex)?.SqlState == PostgresErrorCodes.UniqueViolation;

    /// <summary>The transaction lost a race and was aborted by Postgres; running it again is safe.</summary>
    public static bool IsRetryable(Exception ex) =>
        Find(ex)?.SqlState is PostgresErrorCodes.DeadlockDetected or PostgresErrorCodes.SerializationFailure;
}
