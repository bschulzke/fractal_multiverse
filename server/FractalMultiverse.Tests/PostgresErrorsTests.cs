using FractalMultiverse.Api.Data;
using Npgsql;

namespace FractalMultiverse.Tests;

/// <summary>Which database errors the app retries, and which it reports as a duplicate.</summary>
public class PostgresErrorsTests
{
    private static PostgresException Error(string sqlState) => new("fixture", "ERROR", "ERROR", sqlState);

    [Theory]
    [InlineData(PostgresErrorCodes.DeadlockDetected, true)]
    [InlineData(PostgresErrorCodes.SerializationFailure, true)]
    [InlineData(PostgresErrorCodes.UniqueViolation, false)]
    [InlineData(PostgresErrorCodes.CheckViolation, false)]
    public void OnlyALostRaceIsRetried(string sqlState, bool retried)
    {
        Assert.Equal(retried, PostgresErrors.IsRetryable(Error(sqlState)));
        // However deeply the data layer wraps it.
        Assert.Equal(retried, PostgresErrors.IsRetryable(new InvalidOperationException("outer", new InvalidOperationException("middle", Error(sqlState)))));
    }

    [Fact]
    public void AnErrorThatDidNotComeFromPostgresIsNeitherRetriedNorADuplicate()
    {
        var ex = new TimeoutException("not the database");
        Assert.False(PostgresErrors.IsRetryable(ex));
        Assert.False(PostgresErrors.IsUniqueViolation(ex));
    }

    [Fact]
    public void AUniqueViolationIsADuplicateWhereverItIsWrapped()
    {
        Assert.True(PostgresErrors.IsUniqueViolation(new InvalidOperationException("outer", Error(PostgresErrorCodes.UniqueViolation))));
        Assert.False(PostgresErrors.IsUniqueViolation(Error(PostgresErrorCodes.DeadlockDetected)));
    }
}
