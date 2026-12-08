namespace FractalMultiverse.Api;

// CANARY: compiler and nullable warnings
internal static class Canary
{
    internal static int Length()
    {
        var unused = 42; // CS0219
        string? text = null;
        return text.Length; // CS8602
    }
}
