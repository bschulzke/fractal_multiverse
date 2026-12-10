using System.Net;
using System.Security.Cryptography;
using System.Text;
using FractalMultiverse.Api.ApiKeys;
using FsCheck;
using FsCheck.Fluent;
using FsCheck.Xunit;

namespace FractalMultiverse.Tests;

/// <summary>The keyed hash behind api_keys."KeyHash" (SPEC.md, "Registering a key", step 2).</summary>
public class KeyedHasherTests
{
    private const string Secret = "unit-test-secret-0123456789abcdef0123456789";

    [Fact]
    public void HashApiKeyIsHmacSha256OfTheUtf8KeyKeyedWithTheUtf8SecretRfc4231TestCase2()
    {
        // RFC 4231, test case 2: key "Jefe", data "what do ya want for nothing?".
        var hash = new KeyedHasher("Jefe").HashApiKey("what do ya want for nothing?");
        Assert.Equal("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843", Convert.ToHexStringLower(hash));
    }

    [Property]
    public bool HashApiKeyMatchesAnIndependentHmacSha256(NonNull<string> secret, NonNull<string> key)
    {
        var expected = HMACSHA256.HashData(Encoding.UTF8.GetBytes(secret.Get), Encoding.UTF8.GetBytes(key.Get));
        return secret.Get.Length == 0 || new KeyedHasher(secret.Get).HashApiKey(key.Get).AsSpan().SequenceEqual(expected);
    }

    [Property]
    public bool HashApiKeyIsDeterministicAnd32Bytes(NonNull<string> key)
    {
        var a = new KeyedHasher(Secret).HashApiKey(key.Get);
        var b = new KeyedHasher(Secret).HashApiKey(key.Get);
        return a.Length == 32 && a.AsSpan().SequenceEqual(b);
    }

    [Property]
    public Property DifferentKeysHashDifferently(NonNull<string> a, NonNull<string> b)
    {
        var hasher = new KeyedHasher(Secret);
        return Prop.When(a.Get != b.Get, () => !hasher.HashApiKey(a.Get).AsSpan().SequenceEqual(hasher.HashApiKey(b.Get)));
    }

    [Property]
    public Property TheSameKeyHashesDifferentlyUnderAnotherSecret(NonNull<string> key, NonEmptyString otherSecret)
    {
        return Prop.When(otherSecret.Get != Secret, () =>
            !new KeyedHasher(Secret).HashApiKey(key.Get).AsSpan()
                .SequenceEqual(new KeyedHasher(otherSecret.Get).HashApiKey(key.Get)));
    }

    [Fact]
    public void AnIpHashNeverEqualsTheApiKeyHashOfTheSameText()
    {
        var hasher = new KeyedHasher(Secret);
        Assert.NotEqual(hasher.HashApiKey("198.18.0.1"), hasher.HashIp(IPAddress.Parse("198.18.0.1")));
    }

    [Fact]
    public void AnIpv4MappedIpv6AddressCountsAsTheSameIpv4Address()
    {
        var hasher = new KeyedHasher(Secret);
        var v4 = IPAddress.Parse("198.18.0.1");
        Assert.Equal(hasher.HashIp(v4), hasher.HashIp(v4.MapToIPv6()));
        Assert.NotEqual(hasher.HashIp(v4), hasher.HashIp(IPAddress.Parse("198.18.0.2")));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    public void WithoutASecretNothingIsHashed(string? secret)
    {
        var hasher = new KeyedHasher(secret);
        Assert.False(hasher.IsConfigured);
        Assert.Equal("ApiKeys:HmacSecret is not set.", Assert.Throws<InvalidOperationException>(() => hasher.HashApiKey("sk-ant-FIXTURE-x")).Message);
        Assert.Equal("ApiKeys:HmacSecret is not set.", Assert.Throws<InvalidOperationException>(() => hasher.HashIp(IPAddress.Loopback)).Message);
    }

    /// <summary>
    /// Stored signup rows hold these hashes, so they must not change between releases: if they did, a
    /// deploy would silently reset every address's signup allowance.
    /// </summary>
    [Theory]
    [InlineData("198.18.0.1", "198.18.0.1")]
    [InlineData("2001:db8::1", "2001:db8::1")]
    [InlineData(null, "unknown")]
    public void AnIpIsHashedWithAKeyDerivedFromTheSecretAndTheSignupLabel(string? address, string hashedText)
    {
        var ipKey = HMACSHA256.HashData(Encoding.UTF8.GetBytes(Secret), Encoding.UTF8.GetBytes("fractal-multiverse/signup-ip/v1"));
        var expected = HMACSHA256.HashData(ipKey, Encoding.UTF8.GetBytes(hashedText));
        Assert.Equal(expected, new KeyedHasher(Secret).HashIp(address is null ? null : IPAddress.Parse(address)));
    }
}
