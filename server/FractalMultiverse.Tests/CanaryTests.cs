namespace FractalMultiverse.Tests;

public class CanaryTests
{
    [Fact]
    public void CanaryFails() => Assert.Fail("CANARY: planted failing test");
}
