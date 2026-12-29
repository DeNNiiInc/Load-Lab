using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using LoadLab.Core;
using Xunit;

namespace LoadLab.Tests;

public class StorageAnalyticsObservabilityTests
{
    [Fact]
    public async Task Server_EnforcesSecurityHeadersAllowlistObservabilityAndExports()
    {
        var op = AuthService.NewOperator();
        var auth = AuthService.CreateLocal([op]);
        await using var srv = await LoadLabServer.StartAsync(port: 0, customAuth: auth);
        using var http = new HttpClient { BaseAddress = new Uri(srv.Origin) };
        http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", op.Key);

        // /health and /ready
        var health = await http.GetAsync("/health");
        Assert.Equal(HttpStatusCode.OK, health.StatusCode);
        Assert.Contains("frame-ancestors 'none'", health.Headers.GetValues("Content-Security-Policy").First());
        Assert.Contains("2.3.2", await health.Content.ReadAsStringAsync());

        var ready = await http.GetAsync("/ready");
        Assert.Equal(HttpStatusCode.OK, ready.StatusCode);
        Assert.Contains("\"ready\"", await ready.Content.ReadAsStringAsync());

        // Static allowlist serves embedded UI & blocks unlisted files
        Assert.Equal(HttpStatusCode.OK, (await http.GetAsync("/")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await http.GetAsync("/analytics.js")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await http.GetAsync("/package.json")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await http.GetAsync("/engine.js")).StatusCode);

        // Body limit enforced on /api/runs
        using var huge = new HttpRequestMessage(HttpMethod.Post, "/api/runs");
        huge.Headers.TryAddWithoutValidation("Origin", srv.Origin);
        huge.Headers.TryAddWithoutValidation("X-Load-Lab", "dashboard");
        huge.Content = new StringContent(new string('x', 3000), Encoding.UTF8, "application/json");
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, (await http.SendAsync(huge)).StatusCode);

        // Idempotency-Key deduplicates run starts
        HttpRequestMessage StartReq()
        {
            var m = new HttpRequestMessage(HttpMethod.Post, "/api/runs");
            m.Headers.TryAddWithoutValidation("Origin", srv.Origin);
            m.Headers.TryAddWithoutValidation("X-Load-Lab", "dashboard");
            m.Headers.TryAddWithoutValidation("Idempotency-Key", "idem-1");
            m.Content = new StringContent(JsonSerializer.Serialize(RunConfig.Defaults), Encoding.UTF8, "application/json");
            return m;
        }
        var r1 = await http.SendAsync(StartReq());
        Assert.Equal(HttpStatusCode.Created, r1.StatusCode);
        var id1 = JsonDocument.Parse(await r1.Content.ReadAsStringAsync()).RootElement.GetProperty("id").GetString()!;
        var r2 = await http.SendAsync(StartReq());
        Assert.Equal(HttpStatusCode.OK, r2.StatusCode);
        var id2 = JsonDocument.Parse(await r2.Content.ReadAsStringAsync()).RootElement.GetProperty("id").GetString()!;
        Assert.Equal(id1, id2);

        // Stop & check executive HTML XSS escaping
        using var stop = new HttpRequestMessage(HttpMethod.Post, $"/api/runs/{id1}/stop");
        stop.Headers.TryAddWithoutValidation("Origin", srv.Origin);
        stop.Headers.TryAddWithoutValidation("X-Load-Lab", "dashboard");
        stop.Content = new StringContent("{}", Encoding.UTF8, "application/json");
        Assert.Equal(HttpStatusCode.OK, (await http.SendAsync(stop)).StatusCode);

        using var tag = new HttpRequestMessage(HttpMethod.Post, $"/api/reports/{id1}/meta");
        tag.Headers.TryAddWithoutValidation("Origin", srv.Origin);
        tag.Headers.TryAddWithoutValidation("X-Load-Lab", "dashboard");
        tag.Content = new StringContent(JsonSerializer.Serialize(new { notes = "<script>alert(1)</script>" }), Encoding.UTF8, "application/json");
        Assert.Equal(HttpStatusCode.OK, (await http.SendAsync(tag)).StatusCode);

        var execHtml = await http.GetStringAsync($"/api/reports/{id1}/executive");
        Assert.DoesNotContain("<script>alert(1)</script>", execHtml);
        Assert.Contains("Synthetic local fixture", execHtml);

        // Prometheus, traces, audit verify, and secret redaction
        var prom = await http.GetStringAsync("/api/metrics/prometheus");
        Assert.Contains("loadlab_storage_healthy 1", prom);
        var verify = await http.GetStringAsync("/api/audit/verify");
        Assert.Contains("\"ok\":true", verify);
        var traces = await http.GetStringAsync("/api/telemetry/traces?limit=5");
        Assert.Contains("traceId", traces);
        Assert.DoesNotContain("secret-tok", ObservabilityService.RedactString("Bearer secret-tok"));
    }

    [Fact]
    public void Store_HandlesRetentionAndCrashInterruptionRecovery()
    {
        var dir = Path.Combine(Path.GetTempPath(), "loadlab-cs-store-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var db = Path.Combine(dir, "reports.sqlite");
            using (var s1 = new LoadLabStore(db, reportRetention: 5))
            {
                s1.Record("ops", "start", "interrupted-run");
                for (var i = 0; i < 8; i++)
                {
                    var id = Guid.NewGuid().ToString();
                    s1.Record("ops", "start", id);
                    s1.Finish(new RunReport(id, "ops", "completed", DateTime.UtcNow.ToString("O"),
                        RunConfig.Defaults, 2000,
                        MetricsCalculator.Summarize([], 2000, RunConfig.Defaults),
                        0, "", 0, []));
                }
                Assert.Equal(5, s1.History().Count);
            }
            using (var s2 = new LoadLabStore(db, reportRetention: 5))
            {
                Assert.Contains(s2.Audit(), a => a.RunId == "interrupted-run" && a.Action == "interrupted");
                var firstId = s2.History()[0].GetProperty("id").GetString()!;
                s2.DeleteReport("ops", s2.DefaultOrgId, firstId);
                Assert.Equal(4, s2.History().Count);
            }
        }
        finally
        {
            Directory.Delete(dir, true);
        }
    }

    [Fact]
    public void Store_WalModeAllowsTwoConcurrentConnectionsWithoutLockError()
    {
        var dir = Path.Combine(Path.GetTempPath(), "loadlab-cs-wal-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var db = Path.Combine(dir, "reports.sqlite");
            using var s1 = new LoadLabStore(db);
            using var s2 = new LoadLabStore(db);
            s1.Record("actor-a", "wal-write-a");
            s2.Record("actor-b", "wal-write-b");
            var actions = s1.Audit(limit: 50).Select(a => a.Action).ToList();
            Assert.Contains("wal-write-a", actions);
            Assert.Contains("wal-write-b", actions);
        }
        finally
        {
            Directory.Delete(dir, true);
        }
    }

    [Fact]
    public async Task Server_OpenAccessAndAnalyzeUrlWorkWithoutTokenOrDomainVerification()
    {
        var listener = new HttpListener();
        var probePort = GetFreePort();
        listener.Prefixes.Add($"http://127.0.0.1:{probePort}/");
        listener.Start();
        var serverTask = Task.Run(async () =>
        {
            for (var i = 0; i < 2; i++)
            {
                var ctx = await listener.GetContextAsync();
                if (ctx.Request.Url?.AbsolutePath == "/redirect")
                {
                    ctx.Response.StatusCode = 302;
                    ctx.Response.RedirectLocation = "/landing";
                    ctx.Response.Close();
                }
                else
                {
                    var bytes = Encoding.UTF8.GetBytes("<html><body>Native Probe OK</body></html>");
                    ctx.Response.StatusCode = 200;
                    ctx.Response.ContentType = "text/html; charset=utf-8";
                    ctx.Response.ContentLength64 = bytes.Length;
                    await ctx.Response.OutputStream.WriteAsync(bytes);
                    ctx.Response.Close();
                }
            }
        });

        try
        {
            var op = AuthService.NewOperator();
            var auth = AuthService.CreateLocal([op]);
            await using var srv = await LoadLabServer.StartAsync(port: 0, customAuth: auth, openAccess: true);
            using var http = new HttpClient { BaseAddress = new Uri(srv.Origin) };

            // No Authorization header required in openAccess mode
            var statusRes = await http.GetAsync("/api/status");
            Assert.Equal(HttpStatusCode.OK, statusRes.StatusCode);
            var statusJson = JsonDocument.Parse(await statusRes.Content.ReadAsStringAsync()).RootElement;
            Assert.True(statusJson.GetProperty("openAccess").GetBoolean());
            Assert.False(statusJson.GetProperty("domainVerificationEnabled").GetBoolean());
            Assert.Equal("2.3.2", statusJson.GetProperty("version").GetString());

            // Direct single-visit URL analysis follows redirect
            using var req = new HttpRequestMessage(HttpMethod.Post, "/api/analyze-url");
            req.Headers.TryAddWithoutValidation("Origin", srv.Origin);
            req.Headers.TryAddWithoutValidation("X-Load-Lab", "dashboard");
            req.Content = new StringContent(JsonSerializer.Serialize(new { url = $"http://127.0.0.1:{probePort}/redirect" }), Encoding.UTF8, "application/json");
            var probeRes = await http.SendAsync(req);
            Assert.Equal(HttpStatusCode.OK, probeRes.StatusCode);
            var probe = JsonDocument.Parse(await probeRes.Content.ReadAsStringAsync()).RootElement;
            Assert.Equal(200, probe.GetProperty("status").GetInt32());
            Assert.Equal(1, probe.GetProperty("redirects").GetInt32());
            Assert.Equal($"http://127.0.0.1:{probePort}/landing", probe.GetProperty("finalUrl").GetString());
            Assert.Equal("single_visit_probe", probe.GetProperty("provenance").GetString());
            Assert.True(probe.GetProperty("bytes").GetInt64() > 0);
            Assert.True(probe.GetProperty("ttfbMs").GetInt32() >= 1);

            await serverTask;

            // Reject invalid scheme
            using var bad = new HttpRequestMessage(HttpMethod.Post, "/api/analyze-url");
            bad.Headers.TryAddWithoutValidation("Origin", srv.Origin);
            bad.Headers.TryAddWithoutValidation("X-Load-Lab", "dashboard");
            bad.Content = new StringContent(JsonSerializer.Serialize(new { url = "file:///etc/passwd" }), Encoding.UTF8, "application/json");
            Assert.Equal(HttpStatusCode.BadRequest, (await http.SendAsync(bad)).StatusCode);
        }
        finally
        {
            listener.Stop();
            listener.Close();
        }
    }

    [Fact]
    public async Task Server_LocalAppEndpointEnforcesLoopbackAndOptIn()
    {
        var okPort = GetFreePort();
        var denyPort = GetFreePort();
        var okListener = new HttpListener();
        var denyListener = new HttpListener();
        okListener.Prefixes.Add($"http://127.0.0.1:{okPort}/");
        denyListener.Prefixes.Add($"http://127.0.0.1:{denyPort}/");
        okListener.Start();
        denyListener.Start();
        var okTask = Task.Run(() =>
        {
            try { var c = okListener.GetContext(); c.Response.Headers["X-Load-Lab"] = "allow"; c.Response.StatusCode = 200; c.Response.Close(); } catch { }
        });
        var denyTask = Task.Run(() =>
        {
            try { var c = denyListener.GetContext(); c.Response.StatusCode = 200; c.Response.Close(); } catch { }
        });

        try
        {
            var op = AuthService.NewOperator();
            await using var srv = await LoadLabServer.StartAsync(port: 0, customAuth: AuthService.CreateLocal([op]), openAccess: true);
            using var http = new HttpClient { BaseAddress = new Uri(srv.Origin) };

            HttpRequestMessage PostLocal(string url)
            {
                var m = new HttpRequestMessage(HttpMethod.Post, "/api/local-app");
                m.Headers.TryAddWithoutValidation("Origin", srv.Origin);
                m.Headers.TryAddWithoutValidation("X-Load-Lab", "dashboard");
                m.Content = new StringContent(JsonSerializer.Serialize(new { url }), Encoding.UTF8, "application/json");
                return m;
            }

            Assert.Equal(HttpStatusCode.BadRequest, (await http.SendAsync(PostLocal("https://example.com"))).StatusCode);
            Assert.Equal(HttpStatusCode.BadRequest, (await http.SendAsync(PostLocal("http://example.com:8080"))).StatusCode);
            Assert.Equal(HttpStatusCode.BadRequest, (await http.SendAsync(PostLocal($"http://127.0.0.1:{denyPort}"))).StatusCode);

            var conn = await http.SendAsync(PostLocal($"http://127.0.0.1:{okPort}"));
            Assert.Equal(HttpStatusCode.OK, conn.StatusCode);
            Assert.Contains(okPort.ToString(), await http.GetStringAsync("/api/status"));

            var disc = await http.SendAsync(PostLocal(""));
            Assert.Equal(HttpStatusCode.OK, disc.StatusCode);
            Assert.Contains("\"appPort\":null", await http.GetStringAsync("/api/status"));
        }
        finally
        {
            okListener.Stop(); okListener.Close();
            denyListener.Stop(); denyListener.Close();
            await Task.WhenAll(okTask, denyTask);
        }
    }

    private static int GetFreePort()
    {
        var l = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        l.Start();
        var port = ((IPEndPoint)l.LocalEndpoint).Port;
        l.Stop();
        return port;
    }
}
