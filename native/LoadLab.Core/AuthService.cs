using System.Buffers.Text;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace LoadLab.Core;

public sealed record LocalUser(string Name, string Role, string Key, string? OrgId = null);

public sealed record CorporatePolicy(
    string Issuer,
    string Audience,
    string Tenant,
    string? OrgId,
    List<PolicySubject> Subjects,
    Dictionary<string, string>? GroupRoleMap,
    List<ServiceIdentityEntry>? ServiceIdentities,
    List<RsaJwk> Keys,
    int MaxTokenAgeSeconds,
    int SessionTtlSeconds);

public sealed record PolicySubject(string Sub, string Name, string Role);
public sealed record ServiceIdentityEntry(string Id, string Name, string Role, string KeyHash, string? OrgId = null, long? ExpiresAt = null, bool Revoked = false);
public sealed record RsaJwk(string? Kid, string N, string E);

public sealed partial class AuthService
{
    private readonly List<(byte[] Secret, Identity Identity)>? _localUsers;
    private readonly string? _policyFile;
    private readonly byte[]? _sealKey;
    private readonly string? _tenant;
    private readonly string? _issuer;
    private readonly string? _audience;
    private readonly string _orgId;
    private readonly string _binding;
    private readonly int _sessionTtlSeconds;

    [GeneratedRegex(@"^Bearer ([a-f0-9]{64})$")]
    private static partial Regex LocalKeyHeaderRegex();

    [GeneratedRegex(@"^Bearer session:([a-f0-9]{64})$")]
    private static partial Regex SessionHeaderRegex();

    [GeneratedRegex(@"^Bearer svc:([A-Za-z0-9._-]{1,48}):([A-Za-z0-9_-]{16,128})$")]
    private static partial Regex ServiceHeaderRegex();

    [GeneratedRegex(@"^[A-Za-z0-9._-]{1,48}$")]
    private static partial Regex NameRegex();

    [GeneratedRegex(@"^[a-f0-9]{64}$")]
    private static partial Regex Hex64Regex();

    public string Binding => _binding;
    public string DefaultOrgId => _orgId;
    public bool IsCorporate => _policyFile is not null;
    public int SessionTtlSeconds => _sessionTtlSeconds;

    private AuthService(List<(byte[], Identity)> localUsers)
    {
        _localUsers = localUsers;
        _orgId = Tenancy.DefaultOrgId;
        _binding = "local";
        _sessionTtlSeconds = 3600;
    }

    private AuthService(string policyFile, byte[] sealKey, CorporatePolicy initial)
    {
        _policyFile = policyFile;
        _sealKey = sealKey;
        _tenant = initial.Tenant;
        _issuer = initial.Issuer;
        _audience = initial.Audience;
        _orgId = initial.OrgId ?? initial.Tenant;
        _binding = JsonSerializer.Serialize(new[] { _tenant, _issuer, _audience });
        _sessionTtlSeconds = initial.SessionTtlSeconds;
    }

    public static LocalUser NewOperator() =>
        new("operator", "operator", Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32)));

    public static string Sha256Hex(string value) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(value)));

    public static (string Id, string Token, string TokenHash) IssueSessionToken()
    {
        var raw = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
        return (Guid.NewGuid().ToString(), "session:" + raw, Sha256Hex(raw));
    }

    public static string? ExtractSessionTokenHash(string? header)
    {
        if (string.IsNullOrEmpty(header)) return null;
        var m = SessionHeaderRegex().Match(header);
        return m.Success ? Sha256Hex(m.Groups[1].Value) : null;
    }

    public static AuthService CreateLocal(IEnumerable<LocalUser> users)
    {
        var list = users.ToList();
        if (list.Count is 0 or > 100) throw new ArgumentException("Invalid account list.");
        var names = new HashSet<string>();
        var keys = new HashSet<string>();
        foreach (var u in list)
        {
            if (string.IsNullOrEmpty(u.Name) || !NameRegex().IsMatch(u.Name) || !names.Add(u.Name) ||
                !Tenancy.IsValidRole(u.Role) ||
                string.IsNullOrEmpty(u.Key) || !Hex64Regex().IsMatch(u.Key) || !keys.Add(u.Key))
            {
                throw new ArgumentException("Invalid account, role or duplicate key.");
            }
        }
        if (!list.Any(u => Tenancy.CanRunTests(u.Role)))
            throw new ArgumentException("Account list must include an operator.");

        var entries = list.Select(u => (
            Convert.FromHexString(u.Key),
            new Identity(u.Name, u.Role, u.OrgId ?? Tenancy.DefaultOrgId, Provider: "local")
        )).ToList();
        return new AuthService(entries);
    }

    public static AuthService CreateCorporate(string policyFile, string sealKeyFile)
    {
        var initial = LoadPolicy(policyFile);
        var sealHex = File.ReadAllText(sealKeyFile).Trim();
        if (!Hex64Regex().IsMatch(sealHex)) throw new ArgumentException("Expected a 32-byte hex seal key.");
        return new AuthService(policyFile, Convert.FromHexString(sealHex), initial);
    }

    public static AuthService LoadFromDirectory(string directory, out string? accountsFilePath, out string? generatedKey)
    {
        Directory.CreateDirectory(directory);
        var policyPath = Environment.GetEnvironmentVariable("LAB_POLICY");
        var sealPath = Environment.GetEnvironmentVariable("LAB_SEAL_KEY");
        if (policyPath is not null || sealPath is not null)
        {
            if (string.IsNullOrEmpty(policyPath) || string.IsNullOrEmpty(sealPath))
                throw new ArgumentException("Both LAB_POLICY and LAB_SEAL_KEY must be set for corporate mode.");
            accountsFilePath = null;
            generatedKey = null;
            return CreateCorporate(policyPath, sealPath);
        }

        accountsFilePath = Path.Combine(directory, "accounts.json");
        generatedKey = null;
        if (!File.Exists(accountsFilePath))
        {
            var op = NewOperator();
            generatedKey = op.Key;
            var json = JsonSerializer.Serialize(new[]
            {
                new { name = op.Name, role = op.Role, key = op.Key }
            }, new JsonSerializerOptions { WriteIndented = true });
            File.WriteAllText(accountsFilePath, json + "\n");
        }

        using var doc = JsonDocument.Parse(File.ReadAllText(accountsFilePath));
        if (doc.RootElement.ValueKind != JsonValueKind.Array)
            throw new ArgumentException("Cannot read the accounts file. Expected JSON array.");
        var users = new List<LocalUser>();
        foreach (var el in doc.RootElement.EnumerateArray())
        {
            users.Add(new LocalUser(
                el.GetProperty("name").GetString() ?? "",
                el.GetProperty("role").GetString() ?? "",
                el.GetProperty("key").GetString() ?? "",
                el.TryGetProperty("orgId", out var o) ? o.GetString() : null));
        }
        return CreateLocal(users);
    }

    public string Seal(string canonicalPayload)
    {
        if (_sealKey is null) return "";
        var data = JsonSerializer.Serialize(new object[] { _binding, canonicalPayload });
        return Convert.ToHexStringLower(HMACSHA256.HashData(_sealKey, Encoding.UTF8.GetBytes(data)));
    }

    public Identity? Identify(string? header, LoadLabStore? store = null)
    {
        if (string.IsNullOrEmpty(header) || header.Length > 8200) return null;

        // Enterprise revocable session token
        var sessionHash = ExtractSessionTokenHash(header);
        if (sessionHash is not null && store is not null)
        {
            return store.GetActiveSessionIdentity(sessionHash);
        }

        if (_localUsers is not null)
        {
            var m = LocalKeyHeaderRegex().Match(header);
            if (!m.Success) return null;
            var tokenBytes = Convert.FromHexString(m.Groups[1].Value);
            foreach (var (secret, identity) in _localUsers)
            {
                if (CryptographicOperations.FixedTimeEquals(tokenBytes, secret))
                    return identity;
            }
            return null;
        }

        if (_policyFile is null) return null;
        try
        {
            var policy = LoadPolicy(_policyFile);
            if (policy.Tenant != _tenant || policy.Issuer != _issuer || policy.Audience != _audience)
                return null;

            var svcMatch = ServiceHeaderRegex().Match(header);
            if (svcMatch.Success)
            {
                var id = svcMatch.Groups[1].Value;
                var secret = svcMatch.Groups[2].Value;
                var entry = policy.ServiceIdentities?.FirstOrDefault(s => s.Id == id);
                if (entry is null || entry.Revoked) return null;
                if (entry.ExpiresAt.HasValue && DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() > entry.ExpiresAt.Value) return null;
                if (entry.OrgId is not null && entry.OrgId != _orgId) return null;
                var cand = Convert.FromHexString(Sha256Hex(secret));
                var exp = Convert.FromHexString(entry.KeyHash);
                if (!CryptographicOperations.FixedTimeEquals(cand, exp)) return null;
                return new Identity(entry.Name, entry.Role, _orgId, Tenant: _tenant, Provider: "service-identity", ServiceIdentity: true);
            }

            if (!header.StartsWith("Bearer ", StringComparison.Ordinal)) return null;
            return VerifyJwt(header[7..], policy);
        }
        catch
        {
            return null;
        }
    }

    private Identity? VerifyJwt(string token, CorporatePolicy policy)
    {
        var parts = token.Split('.');
        if (parts.Length != 3) return null;

        var headerBytes = Base64Url.DecodeFromChars(parts[0]);
        var payloadBytes = Base64Url.DecodeFromChars(parts[1]);
        var sigBytes = Base64Url.DecodeFromChars(parts[2]);

        using var hDoc = JsonDocument.Parse(headerBytes);
        var h = hDoc.RootElement;
        if (!h.TryGetProperty("alg", out var alg) || alg.GetString() != "RS256") return null;
        if (!h.TryGetProperty("typ", out var typ) || typ.GetString() != "at+jwt") return null;
        var kid = h.TryGetProperty("kid", out var kEl) ? kEl.GetString() : null;

        var signedData = Encoding.ASCII.GetBytes(parts[0] + "." + parts[1]);
        var candidates = kid is not null ? policy.Keys.Where(k => k.Kid == kid).ToList() : policy.Keys;
        if (candidates.Count == 0) candidates = policy.Keys;

        var verified = false;
        foreach (var jwk in candidates)
        {
            using var rsa = RSA.Create();
            rsa.ImportParameters(new RSAParameters
            {
                Modulus = Base64Url.DecodeFromChars(jwk.N),
                Exponent = Base64Url.DecodeFromChars(jwk.E)
            });
            if (rsa.VerifyData(signedData, sigBytes, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1))
            {
                verified = true;
                break;
            }
        }
        if (!verified) return null;

        using var pDoc = JsonDocument.Parse(payloadBytes);
        var p = pDoc.RootElement;
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        if (!p.TryGetProperty("iss", out var iss) || iss.GetString() != policy.Issuer) return null;
        if (!p.TryGetProperty("tid", out var tid) || tid.GetString() != policy.Tenant) return null;
        if (!p.TryGetProperty("sub", out var subEl) || string.IsNullOrEmpty(subEl.GetString())) return null;
        if (!p.TryGetProperty("exp", out var expEl) || expEl.GetInt64() <= now) return null;
        if (!p.TryGetProperty("iat", out var iatEl)) return null;
        var iat = iatEl.GetInt64();
        if (iat > now + 60 || now - iat > policy.MaxTokenAgeSeconds) return null;

        var audMatches = p.TryGetProperty("aud", out var audEl) && (
            (audEl.ValueKind == JsonValueKind.String && audEl.GetString() == policy.Audience) ||
            (audEl.ValueKind == JsonValueKind.Array && audEl.EnumerateArray().Any(x => x.GetString() == policy.Audience)));
        if (!audMatches) return null;

        var sub = subEl.GetString()!;
        var mapped = policy.Subjects.FirstOrDefault(s => s.Sub == sub);
        if (mapped is not null)
        {
            return new Identity(mapped.Name, mapped.Role, _orgId, Tenant: _tenant, Sub: sub, Provider: "jwt");
        }

        if (policy.GroupRoleMap is { Count: > 0 })
        {
            var claims = new List<string>();
            if (p.TryGetProperty("groups", out var g) && g.ValueKind == JsonValueKind.Array)
                claims.AddRange(g.EnumerateArray().Select(x => x.GetString()).OfType<string>());
            if (p.TryGetProperty("roles", out var r) && r.ValueKind == JsonValueKind.Array)
                claims.AddRange(r.EnumerateArray().Select(x => x.GetString()).OfType<string>());

            string? bestRole = null;
            foreach (var c in claims)
            {
                if (policy.GroupRoleMap.TryGetValue(c, out var role) && Tenancy.IsValidRole(role))
                {
                    if (bestRole is null || Tenancy.RoleAtLeast(role, bestRole)) bestRole = role;
                }
            }
            if (bestRole is not null)
            {
                var rawName = (p.TryGetProperty("preferred_username", out var pu) ? pu.GetString() :
                              p.TryGetProperty("name", out var nm) ? nm.GetString() : sub) ?? "user";
                var clean = Regex.Replace(rawName, @"[^A-Za-z0-9._-]", "_");
                if (clean.Length > 48) clean = clean[..48];
                return new Identity(string.IsNullOrEmpty(clean) ? "user" : clean, bestRole, _orgId, Tenant: _tenant, Sub: sub, Provider: "jwt");
            }
        }
        return null;
    }

    private static CorporatePolicy LoadPolicy(string file)
    {
        using var doc = JsonDocument.Parse(File.ReadAllText(file));
        var root = doc.RootElement;
        var tenant = root.GetProperty("tenant").GetString() ?? "";
        var issuer = root.GetProperty("issuer").GetString() ?? "";
        var audience = root.GetProperty("audience").GetString() ?? "";
        var orgId = root.TryGetProperty("orgId", out var oEl) ? oEl.GetString() : null;

        if (!NameRegex().IsMatch(tenant) || tenant == "local" || string.IsNullOrEmpty(audience) ||
            !issuer.StartsWith("https://", StringComparison.Ordinal) || issuer.Contains('#'))
        {
            throw new ArgumentException("Invalid enterprise identity policy.");
        }

        var subjects = new List<PolicySubject>();
        if (root.TryGetProperty("subjects", out var sEl) && sEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var s in sEl.EnumerateArray())
            {
                var sub = s.GetProperty("sub").GetString() ?? "";
                var name = s.GetProperty("name").GetString() ?? "";
                var role = s.GetProperty("role").GetString() ?? "";
                if (string.IsNullOrEmpty(sub) || !NameRegex().IsMatch(name) || !Tenancy.IsValidRole(role))
                    throw new ArgumentException("Invalid enterprise identity policy.");
                subjects.Add(new PolicySubject(sub, name, role));
            }
        }

        Dictionary<string, string>? groupMap = null;
        if (root.TryGetProperty("groupRoleMap", out var gmEl) && gmEl.ValueKind == JsonValueKind.Object)
        {
            groupMap = new Dictionary<string, string>();
            foreach (var prop in gmEl.EnumerateObject())
            {
                var role = prop.Value.GetString() ?? "";
                if (!Tenancy.IsValidRole(role)) throw new ArgumentException("Invalid enterprise identity policy.");
                groupMap[prop.Name] = role;
            }
        }

        if (subjects.Count == 0 && (groupMap is null || groupMap.Count == 0))
            throw new ArgumentException("Invalid enterprise identity policy.");

        List<ServiceIdentityEntry>? svcs = null;
        if (root.TryGetProperty("serviceIdentities", out var svEl) && svEl.ValueKind == JsonValueKind.Array)
        {
            svcs = [];
            foreach (var s in svEl.EnumerateArray())
            {
                var id = s.GetProperty("id").GetString() ?? "";
                var name = s.GetProperty("name").GetString() ?? "";
                var role = s.GetProperty("role").GetString() ?? "";
                var hash = s.GetProperty("keyHash").GetString() ?? "";
                if (!NameRegex().IsMatch(id) || !NameRegex().IsMatch(name) || !Tenancy.IsValidRole(role) || !Hex64Regex().IsMatch(hash))
                    throw new ArgumentException("Invalid enterprise identity policy.");
                svcs.Add(new ServiceIdentityEntry(
                    id, name, role, hash,
                    s.TryGetProperty("orgId", out var so) ? so.GetString() : null,
                    s.TryGetProperty("expiresAt", out var se) && se.ValueKind == JsonValueKind.Number ? se.GetInt64() : null,
                    s.TryGetProperty("revoked", out var sr) && sr.ValueKind == JsonValueKind.True));
            }
        }

        var keys = new List<RsaJwk>();
        if (root.TryGetProperty("jwks", out var jwks) && jwks.TryGetProperty("keys", out var kArr))
        {
            foreach (var k in kArr.EnumerateArray())
            {
                if (k.TryGetProperty("d", out _)) throw new ArgumentException("Private key forbidden in policy.");
                if (k.GetProperty("kty").GetString() != "RSA") throw new ArgumentException("Only RSA JWKs are supported.");
                keys.Add(new RsaJwk(
                    k.TryGetProperty("kid", out var kid) ? kid.GetString() : null,
                    k.GetProperty("n").GetString() ?? "",
                    k.GetProperty("e").GetString() ?? ""));
            }
        }
        if (keys.Count == 0) throw new ArgumentException("Invalid enterprise identity policy.");

        var maxAge = 900;
        var sessionTtl = 3600;
        if (root.TryGetProperty("authPolicy", out var ap) && ap.ValueKind == JsonValueKind.Object)
        {
            if (ap.TryGetProperty("sessionTtlSeconds", out var st) && st.ValueKind == JsonValueKind.Number)
                sessionTtl = Math.Clamp(st.GetInt32(), 60, 86400);
        }

        return new CorporatePolicy(issuer, audience, tenant, orgId, subjects, groupMap, svcs, keys, maxAge, sessionTtl);
    }
}
