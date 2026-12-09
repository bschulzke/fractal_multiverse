using System.Net;
using System.Security.Cryptography;
using System.Text;

namespace FractalMultiverse.Api.ApiKeys;

/// <summary>
/// Keyed hashes with the server's secret (ApiKeys:HmacSecret), so a leaked database can't be used to
/// confirm a guessed API key or client IP.
/// </summary>
public sealed class KeyedHasher
{
    // Client IPs are hashed with a key derived from the secret, never with the secret itself,
    // so an IP hash can't collide with or be compared to an API key hash.
    private static readonly byte[] IpKeyLabel = Encoding.UTF8.GetBytes("fractal-multiverse/signup-ip/v1");

    private readonly byte[]? _secret;
    private readonly byte[]? _ipKey;

    public KeyedHasher(string? secret)
    {
        if (string.IsNullOrEmpty(secret))
        {
            return;
        }
        _secret = Encoding.UTF8.GetBytes(secret);
        _ipKey = HMACSHA256.HashData(_secret, IpKeyLabel);
    }

    /// <summary>False when ApiKeys:HmacSecret isn't set: sign-in and key registration are then unavailable.</summary>
    public bool IsConfigured => _secret is not null;

    /// <summary>HMAC-SHA256 of the key's UTF-8 bytes, keyed with the secret's UTF-8 bytes.</summary>
    public byte[] HashApiKey(string key)
    {
        ArgumentNullException.ThrowIfNull(key);
        return HMACSHA256.HashData(_secret ?? throw NotConfigured(), Encoding.UTF8.GetBytes(key));
    }

    /// <summary>Keyed hash of a client address, for the per-IP signup limit. IPv4-mapped IPv6 counts as IPv4.</summary>
    public byte[] HashIp(IPAddress? address)
    {
        var normalized = address is null ? "unknown"
            : address.IsIPv4MappedToIPv6 ? address.MapToIPv4().ToString()
            : address.ToString();
        return HMACSHA256.HashData(_ipKey ?? throw NotConfigured(), Encoding.UTF8.GetBytes(normalized));
    }

    private static InvalidOperationException NotConfigured() =>
        new("ApiKeys:HmacSecret is not set.");
}
