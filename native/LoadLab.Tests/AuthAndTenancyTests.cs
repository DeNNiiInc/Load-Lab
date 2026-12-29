using System.Buffers.Text;
using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using LoadLab.Core;
using Xunit;

namespace LoadLab.Tests;

public class AuthAndTenancyTests
{
    [Fact]
    public async Task MultiOrgIsolationAndRbacMatrix_FailClosed()
    {
        var alphaAdmin = AuthService.NewOperator() with { Name = "alpha-admin", Role = "org_admin", OrgId = "org-alpha" };
        var alphaReviewer = AuthService.NewOperator() with { Name = "alpha-rev", Role = "reviewer", OrgId = "org-alpha" };
        var alphaViewer = AuthService.NewOperator() with { Name = "alpha-view", Role = "viewer", OrgId = "org-alpha" };
        var betaAdmin = AuthService.NewOperator() with { Name = "beta-admin", Role = "org_admin", OrgId = "org-beta" };

        var auth = AuthService.CreateLocal([alphaAdmin, alphaReviewer, alphaViewer, betaAdmin]);
        await using var srv = await LoadLabServer.StartAsync(port: 0, customAuth: auth);
        using var http = new HttpClient { BaseAddress = new Uri(srv.Origin) };

        async Task<HttpResponseMessage> Send(HttpMethod method, string url, LocalUser actor, object? body = null)
        {
            using var req = new HttpRequestMessage(method, url);
            req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", actor.Key);
            req.Headers.TryAddWithoutValidation("Origin", srv.Origin);
            req.Headers.TryAddWithoutValidation("X-Load-Lab", "dashboard");
            if (body is not null) req.Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
            return await http.SendAsync(req);
        }

        // Alpha creates a run and stops it
        var startRes = await Send(HttpMethod.Post, "/api/runs", alphaAdmin, RunConfig.Defaults);
        Assert.Equal(HttpStatusCode.Created, startRes.StatusCode);
        using var startDoc = JsonDocument.Parse(await startRes.Content.ReadAsStringAsync());
        var runId = startDoc.RootElement.GetProperty("id").GetString()!;
        Assert.Equal(HttpStatusCode.OK, (await Send(HttpMethod.Post, $"/api/runs/{runId}/stop", alphaAdmin, new { })).StatusCode);

        // Reviewer can tag reports but cannot run tests, read audit, or delete
        Assert.Equal(HttpStatusCode.Forbidden, (await Send(HttpMethod.Post, "/api/runs", alphaReviewer, RunConfig.Defaults)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await Send(HttpMethod.Get, "/api/audit", alphaReviewer)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await Send(HttpMethod.Delete, $"/api/reports/{runId}", alphaReviewer)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await Send(HttpMethod.Post, $"/api/reports/{runId}/meta", alphaReviewer, new { releaseTag = "v2.3.0", isBaseline = true })).StatusCode);

        // Viewer cannot tag
        Assert.Equal(HttpStatusCode.Forbidden, (await Send(HttpMethod.Post, $"/api/reports/{runId}/meta", alphaViewer, new { releaseTag = "bad" })).StatusCode);

        // Cross-org isolation: beta cannot read, compare, export, tag, or delete alpha's report
        Assert.Equal(HttpStatusCode.Forbidden, (await Send(HttpMethod.Get, "/api/projects?orgId=org-alpha", betaAdmin)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await Send(HttpMethod.Get, "/api/reports?orgId=org-alpha", betaAdmin)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await Send(HttpMethod.Get, $"/api/reports/{runId}/executive", betaAdmin)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await Send(HttpMethod.Get, $"/api/reports/compare?baseline={runId}&candidate={runId}", betaAdmin)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await Send(HttpMethod.Post, $"/api/reports/{runId}/meta", betaAdmin, new { releaseTag = "hijack" })).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await Send(HttpMethod.Delete, $"/api/reports/{runId}", betaAdmin)).StatusCode);
    }

    [Fact]
    public void CorporateJwtAndServiceIdentity_ValidateAndSeal()
    {
        var dir = Path.Combine(Path.GetTempPath(), "loadlab-cs-auth-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            using var rsa = RSA.Create(2048);
            var p = rsa.ExportParameters(false);
            var svcSecret = "ci-secret-value-1234567890";
            var policyFile = Path.Combine(dir, "policy.json");
            var sealFile = Path.Combine(dir, "seal.key");
            File.WriteAllText(sealFile, Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32)));
            File.WriteAllText(policyFile, JsonSerializer.Serialize(new
            {
                issuer = "https://idp.example.org",
                audience = "load-lab",
                tenant = "acme",
                subjects = new[] { new { sub = "u1", name = "admin", role = "org_admin" } },
                groupRoleMap = new Dictionary<string, string> { ["rev-grp"] = "reviewer" },
                serviceIdentities = new[] { new { id = "ci-bot", name = "ci-runner", role = "operator", keyHash = AuthService.Sha256Hex(svcSecret) } },
                jwks = new { keys = new[] { new { kid = "k1", kty = "RSA", n = Base64Url.EncodeToString(p.Modulus!), e = Base64Url.EncodeToString(p.Exponent!) } } }
            }));

            var auth = AuthService.CreateCorporate(policyFile, sealFile);
            var svcId = auth.Identify($"Bearer svc:ci-bot:{svcSecret}");
            Assert.NotNull(svcId);
            Assert.Equal("ci-runner", svcId!.Name);
            Assert.Null(auth.Identify("Bearer svc:ci-bot:wrong-secret-value-0000"));

            // Sign valid RS256 at+jwt
            var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
            var h = Base64Url.EncodeToString(Encoding.UTF8.GetBytes("""{"alg":"RS256","typ":"at+jwt","kid":"k1"}"""));
            var payload = Base64Url.EncodeToString(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new
            {
                iss = "https://idp.example.org",
                aud = "load-lab",
                tid = "acme",
                sub = "u-grp",
                groups = new[] { "rev-grp" },
                preferred_username = "alice",
                iat = now,
                exp = now + 300
            })));
            var sig = Base64Url.EncodeToString(rsa.SignData(Encoding.ASCII.GetBytes($"{h}.{payload}"), HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1));
            var jwtId = auth.Identify($"Bearer {h}.{payload}.{sig}");
            Assert.NotNull(jwtId);
            Assert.Equal("reviewer", jwtId!.Role);
            Assert.Equal("alice", jwtId.Name);

            // Tamper fails HMAC check on store
            var db = Path.Combine(dir, "corp.sqlite");
            using (var store = new LoadLabStore(db, auth))
            {
                Assert.True((bool)store.VerifyIntegrity()["ok"]!);
            }
            using (var raw = new Microsoft.Data.Sqlite.SqliteConnection($"Data Source={db};Pooling=false"))
            {
                raw.Open();
                using var cmd = raw.CreateCommand();
                cmd.CommandText = "UPDATE audit SET actor='evil'";
                cmd.ExecuteNonQuery();
            }
            Assert.Throws<InvalidOperationException>(() => new LoadLabStore(db, auth));
        }
        finally
        {
            Directory.Delete(dir, true);
        }
    }
}
