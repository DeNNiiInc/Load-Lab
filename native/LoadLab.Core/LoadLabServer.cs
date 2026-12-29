using System.Diagnostics;
using System.Net;
using System.Reflection;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace LoadLab.Core;

public sealed partial class LoadLabServer : IAsyncDisposable
{
    private readonly WebApplication _app;
    private readonly WorkloadEngine _engine;
    private readonly LoadLabStore _store;
    private readonly ObservabilityService _obs;
    private readonly SocketsHttpHandler _probeHandler;
    private readonly HttpClient _probeClient;
    private bool _closing;

    public string Origin { get; }
    public int Port { get; }
    public string? AccountsFilePath { get; }
    public string? LocalOperatorKey { get; }
    public bool OpenAccess { get; }
    public LoadLabStore Store => _store;
    public WorkloadEngine Engine => _engine;

    private static readonly Dictionary<string, (string Resource, string ContentType)> StaticAssets = new()
    {
        ["/"] = ("assets/index.html", "text/html; charset=utf-8"),
        ["/index.html"] = ("assets/index.html", "text/html; charset=utf-8"),
        ["/styles.css"] = ("assets/styles.css", "text/css; charset=utf-8"),
        ["/script.js"] = ("assets/script.js", "text/javascript; charset=utf-8"),
        ["/model.js"] = ("assets/model.js", "text/javascript; charset=utf-8"),
        ["/insights.js"] = ("assets/insights.js", "text/javascript; charset=utf-8"),
        ["/analytics.js"] = ("assets/analytics.js", "text/javascript; charset=utf-8"),
        ["/api/example"] = ("assets/example.json", "application/json; charset=utf-8"),
        ["/mark.svg"] = ("assets/mark.svg", "image/svg+xml; charset=utf-8")
    };

    [GeneratedRegex(@"^/api/runs/([a-f0-9-]{36})/(pause|resume|stop)$")]
    private static partial Regex RunActionRegex();

    [GeneratedRegex(@"^/api/reports/([a-f0-9-]{36})/executive$")]
    private static partial Regex ExecReportRegex();

    [GeneratedRegex(@"^/api/reports/([a-f0-9-]{36})/meta$")]
    private static partial Regex MetaRegex();

    [GeneratedRegex(@"^/api/reports/([a-f0-9-]{36})$")]
    private static partial Regex ReportIdRegex();

    [GeneratedRegex(@"^/api/auth/sessions/([a-f0-9-]{36})/revoke$")]
    private static partial Regex RevokeSessionRegex();

    [GeneratedRegex(@"^/api/orgs/([A-Za-z0-9._-]{1,64})$")]
    private static partial Regex OrgIdRegex();

    [GeneratedRegex(@"^/api/projects/([A-Za-z0-9._-]{1,64})$")]
    private static partial Regex ProjectIdRegex();

    [GeneratedRegex(@"^/api/memberships/([a-f0-9-]{36})$")]
    private static partial Regex MembershipIdRegex();

    [GeneratedRegex(@"^/api/schedules/([a-f0-9-]{36})(?:/(run))?$")]
    private static partial Regex ScheduleIdRegex();

    [GeneratedRegex(@"[a-f0-9-]{36}")]
    private static partial Regex UuidRegex();

    private LoadLabServer(
        WebApplication app,
        WorkloadEngine engine,
        LoadLabStore store,
        ObservabilityService obs,
        SocketsHttpHandler probeHandler,
        HttpClient probeClient,
        string origin,
        int port,
        string? accountsFilePath,
        string? localOperatorKey,
        bool openAccess)
    {
        _app = app;
        _engine = engine;
        _store = store;
        _obs = obs;
        _probeHandler = probeHandler;
        _probeClient = probeClient;
        Origin = origin;
        Port = port;
        AccountsFilePath = accountsFilePath;
        LocalOperatorKey = localOperatorKey;
        OpenAccess = openAccess;
    }

    public static async Task<LoadLabServer> StartAsync(
        int port = 3000,
        string? dataDir = null,
        int? appPort = null,
        AuthService? customAuth = null,
        string dbPath = "",
        int reportRetention = 20,
        bool openAccess = false,
        Action<string>? logStream = null)
    {
        string? accountsFile = null;
        string? generatedKey = null;
        AuthService auth;
        string resolvedDb;

        if (customAuth is not null)
        {
            auth = customAuth;
            resolvedDb = string.IsNullOrEmpty(dbPath) ? ":memory:" : dbPath;
        }
        else
        {
            var dir = Path.GetFullPath(dataDir ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "LoadLab"));
            auth = AuthService.LoadFromDirectory(dir, out accountsFile, out generatedKey);
            resolvedDb = string.IsNullOrEmpty(dbPath) ? Path.Combine(dir, "reports.sqlite") : dbPath;
        }

        var retEnv = Environment.GetEnvironmentVariable("LAB_REPORT_RETENTION");
        if (int.TryParse(retEnv, out var parsedRet)) reportRetention = parsedRet;
        var auditLogFile = Environment.GetEnvironmentVariable("LAB_AUDIT_LOG_FILE");

        var store = new LoadLabStore(resolvedDb, auth, reportRetention, auditLogFile: auditLogFile);
        var engine = await WorkloadEngine.CreateAsync(appPort, store);
        var obs = new ObservabilityService(logStream);

        var asm = typeof(LoadLabServer).Assembly;
        var assets = new Dictionary<string, (string Type, byte[] Bytes)>();
        foreach (var (route, (resName, type)) in StaticAssets)
        {
            using var s = asm.GetManifestResourceStream(resName)
                ?? throw new InvalidOperationException($"Missing embedded asset: {resName}");
            using var ms = new MemoryStream();
            await s.CopyToAsync(ms);
            assets[route] = (type, ms.ToArray());
        }

        var builder = WebApplication.CreateSlimBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.ConfigureKestrel(k =>
        {
            k.Listen(IPAddress.Loopback, port);
            k.Limits.MaxRequestBodySize = 300 * 1024;
            k.Limits.MaxConcurrentConnections = 32;
        });

        var app = builder.Build();
        string origin = "";
        long denied = 0;
        int analyzingUrl = 0;
        var idempotency = new Dictionary<string, string>();
        var idemLock = new object();
        var isOpenLocal = openAccess && !auth.IsCorporate;
        var urlProbeHandler = new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            PooledConnectionLifetime = TimeSpan.FromSeconds(15),
            AutomaticDecompression = DecompressionMethods.All
        };
        var urlProbeClient = new HttpClient(urlProbeHandler, disposeHandler: false)
        {
            Timeout = TimeSpan.FromSeconds(15)
        };
        LoadLabServer? holder = null;

        static async Task WriteJson(HttpContext ctx, int status, object payload)
        {
            ctx.Response.StatusCode = status;
            if (status >= 400) ctx.Response.Headers.Connection = "close";
            ctx.Response.ContentType = "application/json";
            await ctx.Response.WriteAsync(JsonSerializer.Serialize(payload));
        }

        static async Task<JsonElement> ReadBodyAsync(HttpContext ctx, int maxBytes)
        {
            if (ctx.Request.ContentLength > maxBytes)
                throw new HttpErrorException(413, "Body too large.");
            using var ms = new MemoryStream();
            var buf = new byte[4096];
            while (true)
            {
                var read = await ctx.Request.Body.ReadAsync(buf);
                if (read == 0) break;
                if (ms.Length + read > maxBytes)
                    throw new HttpErrorException(413, "Body too large.");
                ms.Write(buf, 0, read);
            }
            try
            {
                using var doc = JsonDocument.Parse(ms.ToArray());
                return doc.RootElement.Clone();
            }
            catch
            {
                throw new HttpErrorException(400, "Invalid JSON.");
            }
        }

        app.Run(async ctx =>
        {
            var reqStart = Stopwatch.GetTimestamp();
            var h = ctx.Response.Headers;
            h.CacheControl = "no-store";
            h.ContentSecurityPolicy = "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
            h.XContentTypeOptions = "nosniff";
            h["Referrer-Policy"] = "no-referrer";
            h["Cross-Origin-Resource-Policy"] = "same-origin";

            var method = ctx.Request.Method;
            var path = ctx.Request.Path.Value ?? "/";
            var query = ctx.Request.Query;
            Identity? identity = null;

            void Record()
            {
                if (path.StartsWith("/api/", StringComparison.Ordinal) || path is "/health" or "/ready")
                {
                    var route = UuidRegex().Replace(path, ":id");
                    var ms = Stopwatch.GetElapsedTime(reqStart).TotalMilliseconds;
                    obs.RecordHttp(method, route, ctx.Response.StatusCode, ms, identity?.Name, identity is not null ? Tenancy.EffectiveOrgId(identity) : null);
                }
            }

            try
            {
                var hostHeader = "http://" + ctx.Request.Host.Value;
                var originHeader = ctx.Request.Headers.Origin.ToString();
                var secFetch = ctx.Request.Headers["sec-fetch-site"].ToString();
                if (hostHeader != origin ||
                    (!string.IsNullOrEmpty(originHeader) && originHeader != origin) ||
                    (!string.IsNullOrEmpty(secFetch) && secFetch is not ("none" or "same-origin")))
                {
                    await WriteJson(ctx, 403, new { error = "Use the local dashboard address." });
                    Record();
                    return;
                }

                if (method == "GET" && path == "/health")
                {
                    await WriteJson(ctx, store.IsHealthy ? 200 : 503, new { status = store.IsHealthy ? "ok" : "degraded", version = LoadLabVersion.Current });
                    Record();
                    return;
                }
                if (method == "GET" && path == "/ready")
                {
                    var ready = holder is { _closing: false } && store.IsHealthy;
                    await WriteJson(ctx, ready ? 200 : 503, new { status = ready ? "ready" : "not_ready", storageHealthy = store.IsHealthy, schemaVersion = store.SchemaVersion(), version = LoadLabVersion.Current });
                    Record();
                    return;
                }
                if (method == "GET" && path is "/auth/oidc/login" or "/auth/oidc/callback")
                {
                    await WriteJson(ctx, 501, new { error = "OIDC interactive login is handled by the Node.js web server or configured corporate IdP." });
                    return;
                }

                if (method == "GET" && assets.TryGetValue(path, out var asset))
                {
                    ctx.Response.StatusCode = 200;
                    ctx.Response.ContentType = asset.Type;
                    await ctx.Response.Body.WriteAsync(asset.Bytes);
                    return;
                }

                if (!path.StartsWith("/api/", StringComparison.Ordinal))
                {
                    await WriteJson(ctx, 404, new { error = "Not found." });
                    return;
                }

                var authHeader = ctx.Request.Headers.Authorization.ToString();
                identity = string.IsNullOrWhiteSpace(authHeader) && isOpenLocal
                    ? new Identity("local-operator", "org_admin", auth.DefaultOrgId, null, null, null, "local")
                    : auth.Identify(authHeader, store);
                if (identity is null)
                {
                    Interlocked.Increment(ref denied);
                    await WriteJson(ctx, 401, new { error = "Enter a valid credential." });
                    Record();
                    return;
                }

                var actorOrg = Tenancy.EffectiveOrgId(identity);

                if (method is "POST" or "PUT" or "DELETE")
                {
                    if (originHeader != origin || ctx.Request.Headers["x-load-lab"].ToString() != "dashboard")
                    {
                        await WriteJson(ctx, 403, new { error = "Open the dashboard to control tests." });
                        Record();
                        return;
                    }
                    if (method != "DELETE" && !string.Equals(ctx.Request.ContentType?.Split(';')[0].Trim(), "application/json", StringComparison.OrdinalIgnoreCase))
                    {
                        await WriteJson(ctx, 415, new { error = "Expected JSON." });
                        Record();
                        return;
                    }
                }
                else if (method != "GET")
                {
                    await WriteJson(ctx, 405, new { error = "Method not allowed." });
                    Record();
                    return;
                }

                // -------- GET --------
                if (method == "GET")
                {
                    if (path == "/api/status")
                    {
                        await WriteJson(ctx, 200, new { run = engine.Snapshot(), appPort = engine.AppPort, identity, storage = store.IsHealthy, version = LoadLabVersion.Current, oidcEnabled = false, openAccess = isOpenLocal, domainVerificationEnabled = false });
                    }
                    else if (path == "/api/domains")
                    {
                        await WriteJson(ctx, 200, store.Domains());
                    }
                    else if (path == "/api/history")
                    {
                        await WriteJson(ctx, 200, store.History());
                    }
                    else if (path == "/api/metrics")
                    {
                        if (!Tenancy.CanReadAudit(identity.Role)) { store.Record(identity.Name, "denied"); await WriteJson(ctx, 403, new { error = "Operator access required." }); }
                        else
                        {
                            var rt = obs.RuntimeSnapshot();
                            await WriteJson(ctx, 200, new
                            {
                                uptimeSeconds = obs.UptimeSeconds,
                                deniedCredentials = Interlocked.Read(ref denied),
                                storageHealthy = store.IsHealthy,
                                state = engine.Snapshot()?.State ?? "idle",
                                reports = store.History().Count,
                                domains = store.Domains().Count,
                                runtime = rt,
                                auditCount = store.Audit().Count,
                                schemaVersion = store.SchemaVersion()
                            });
                        }
                    }
                    else if (path == "/api/metrics/prometheus")
                    {
                        if (!Tenancy.CanReadAudit(identity.Role)) { store.Record(identity.Name, "denied"); await WriteJson(ctx, 403, new { error = "Operator access required." }); }
                        else
                        {
                            var text = obs.PrometheusText(store.IsHealthy, Interlocked.Read(ref denied), store.History().Count, store.Domains().Count);
                            ctx.Response.StatusCode = 200;
                            ctx.Response.ContentType = "text/plain; version=0.0.4; charset=utf-8";
                            await ctx.Response.WriteAsync(text);
                        }
                    }
                    else if (path == "/api/telemetry/traces")
                    {
                        if (!Tenancy.CanReadAudit(identity.Role)) { store.Record(identity.Name, "denied"); await WriteJson(ctx, 403, new { error = "Operator access required." }); }
                        else
                        {
                            var lim = int.TryParse(query["limit"], out var l) ? l : 50;
                            await WriteJson(ctx, 200, obs.RecentSpans(lim));
                        }
                    }
                    else if (path == "/api/audit")
                    {
                        if (!Tenancy.CanReadAudit(identity.Role)) { store.Record(identity.Name, "denied"); await WriteJson(ctx, 403, new { error = "Operator access required." }); }
                        else
                        {
                            var lim = int.TryParse(query["limit"], out var l) ? l : 10000;
                            await WriteJson(ctx, 200, store.Audit(query["actor"].FirstOrDefault(), query["action"].FirstOrDefault(), query["since"].FirstOrDefault(), lim));
                        }
                    }
                    else if (path == "/api/audit/verify")
                    {
                        if (!Tenancy.CanReadAudit(identity.Role)) { store.Record(identity.Name, "denied"); await WriteJson(ctx, 403, new { error = "Operator access required." }); }
                        else await WriteJson(ctx, 200, store.VerifyIntegrity());
                    }
                    else if (path == "/api/auth/sessions")
                    {
                        if (!Tenancy.CanReadAudit(identity.Role)) { store.Record(identity.Name, "denied"); await WriteJson(ctx, 403, new { error = "Operator access required." }); }
                        else await WriteJson(ctx, 200, store.ListSessions(actorOrg));
                    }
                    else if (path == "/api/orgs")
                    {
                        await WriteJson(ctx, 200, store.ListOrgs(actorOrg));
                    }
                    else if (path == "/api/projects")
                    {
                        var reqOrg = query["orgId"].FirstOrDefault();
                        if (!string.IsNullOrEmpty(reqOrg) && reqOrg != actorOrg) { store.Record(identity.Name, "denied.cross_org"); await WriteJson(ctx, 403, new { error = "Cannot access resources belonging to another organisation." }); }
                        else await WriteJson(ctx, 200, store.ListProjects(actorOrg));
                    }
                    else if (path == "/api/memberships")
                    {
                        if (!Tenancy.CanManageMemberships(identity.Role)) { store.Record(identity.Name, "denied"); await WriteJson(ctx, 403, new { error = "Admin or operator access required." }); }
                        else await WriteJson(ctx, 200, store.ListMemberships(actorOrg));
                    }
                    else if (path == "/api/reports")
                    {
                        var reqOrg = query["orgId"].FirstOrDefault();
                        if (!string.IsNullOrEmpty(reqOrg) && reqOrg != actorOrg) { store.Record(identity.Name, "denied.cross_org"); await WriteJson(ctx, 403, new { error = "Cannot access resources belonging to another organisation." }); }
                        else await WriteJson(ctx, 200, store.ListReportsWithMeta(actorOrg, query["q"].FirstOrDefault(), query["tag"].FirstOrDefault(), query["projectId"].FirstOrDefault(), query["target"].FirstOrDefault(), query["pass"].FirstOrDefault()));
                    }
                    else if (path == "/api/reports/compare")
                    {
                        var bId = query["baseline"].FirstOrDefault();
                        var cId = query["candidate"].FirstOrDefault();
                        if (string.IsNullOrEmpty(bId) || string.IsNullOrEmpty(cId)) { await WriteJson(ctx, 400, new { error = "Provide both baseline and candidate report IDs." }); }
                        else
                        {
                            var b = store.GetReport(bId, actorOrg);
                            var c = store.GetReport(cId, actorOrg);
                            if (b?.Forbidden == true || c?.Forbidden == true) { store.Record(identity.Name, "denied.cross_org"); await WriteJson(ctx, 403, new { error = "Cannot compare reports belonging to another organisation." }); }
                            else if (b is null || c is null) await WriteJson(ctx, 404, new { error = "One or both reports were not found." });
                            else await WriteJson(ctx, 200, AnalyticsService.CompareRuns(b.Value.Report, c.Value.Report));
                        }
                    }
                    else if (ExecReportRegex().Match(path) is { Success: true } execM)
                    {
                        var found = store.GetReport(execM.Groups[1].Value, actorOrg);
                        if (found?.Forbidden == true) { store.Record(identity.Name, "denied.cross_org"); await WriteJson(ctx, 403, new { error = "Cannot access report belonging to another organisation." }); }
                        else if (found is null) await WriteJson(ctx, 404, new { error = "Report not found." });
                        else
                        {
                            var org = store.GetOrg(actorOrg);
                            var branding = org?.GetValueOrDefault("branding") as Dictionary<string, object?>;
                            var html = AnalyticsService.RenderExecutiveReport(found.Value.Report, found.Value.Meta, branding);
                            ctx.Response.StatusCode = 200;
                            ctx.Response.ContentType = "text/html; charset=utf-8";
                            await ctx.Response.WriteAsync(html);
                        }
                    }
                    else if (path == "/api/telemetry")
                    {
                        await WriteJson(ctx, 200, store.ListTelemetry(actorOrg, query["runId"].FirstOrDefault()));
                    }
                    else if (path == "/api/schedules")
                    {
                        await WriteJson(ctx, 200, store.ListSchedules(actorOrg));
                    }
                    else await WriteJson(ctx, 404, new { error = "Not found." });
                    Record();
                    return;
                }

                // -------- Mutations --------
                if (method == "POST" && path == "/api/auth/logout")
                {
                    if (!string.IsNullOrEmpty(identity.SessionId)) store.RevokeSession(identity.Name, actorOrg, identity.SessionId);
                    else store.Record(identity.Name, "auth.logout");
                    await WriteJson(ctx, 200, new { signedOut = true });
                }
                else if (method == "POST" && path == "/api/runs")
                {
                    if (!Tenancy.CanRunTests(identity.Role)) { store.Record(identity.Name, "denied"); await WriteJson(ctx, 403, new { error = "Operator access required." }); }
                    else
                    {
                        var el = await ReadBodyAsync(ctx, 2048);
                        if (el.ValueKind != JsonValueKind.Object) throw new ArgumentException("Use a complete test configuration.");
                        var keys = el.EnumerateObject().Select(p => p.Name).ToHashSet();
                        if (!keys.SetEquals(RunConfig.AllowedKeys)) throw new ArgumentException("Use a complete test configuration.");

                        var idem = ctx.Request.Headers["idempotency-key"].ToString();
                        if (!string.IsNullOrEmpty(idem) && idem.Length <= 128)
                        {
                            string? existingId = null;
                            lock (idemLock) idempotency.TryGetValue($"{actorOrg}:{idem}", out existingId);
                            if (existingId is not null)
                            {
                                var snap = engine.Snapshot();
                                if (snap?.Id == existingId) { await WriteJson(ctx, 200, snap); Record(); return; }
                                var saved = store.GetReport(existingId, actorOrg);
                                if (saved is not null) { await WriteJson(ctx, 200, saved.Value.Report); Record(); return; }
                            }
                        }

                        var cfg = JsonSerializer.Deserialize<RunConfig>(el.GetRawText()) ?? throw new ArgumentException("Use a complete test configuration.");
                        var started = engine.Start(cfg, identity.Name, actorOrg);
                        if (!string.IsNullOrEmpty(idem) && idem.Length <= 128)
                        {
                            lock (idemLock)
                            {
                                idempotency[$"{actorOrg}:{idem}"] = started.Id;
                                if (idempotency.Count > 100) idempotency.Remove(idempotency.Keys.First());
                            }
                        }
                        await WriteJson(ctx, 201, started);
                    }
                }
                else if (method == "POST" && RunActionRegex().Match(path) is { Success: true } runM)
                {
                    if (!Tenancy.CanRunTests(identity.Role)) { store.Record(identity.Name, "denied"); await WriteJson(ctx, 403, new { error = "Operator access required." }); }
                    else
                    {
                        _ = await ReadBodyAsync(ctx, 2048);
                        await engine.ControlAsync(runM.Groups[1].Value, runM.Groups[2].Value, identity.Name);
                        await WriteJson(ctx, 200, engine.Snapshot()!);
                    }
                }
                else if (method == "POST" && path == "/api/local-app")
                {
                    if (!Tenancy.CanRunTests(identity.Role)) { store.Record(identity.Name, "denied"); await WriteJson(ctx, 403, new { error = "Operator access required." }); }
                    else
                    {
                        var el = await ReadBodyAsync(ctx, 2048);
                        var raw = el.ValueKind == JsonValueKind.Object && el.TryGetProperty("url", out var uEl) && uEl.ValueKind == JsonValueKind.String
                            ? uEl.GetString()?.Trim() ?? ""
                            : "";
                        if (string.IsNullOrEmpty(raw))
                        {
                            engine.SetAppPort(null);
                            store.Record(identity.Name, "local_app.disconnect");
                            await WriteJson(ctx, 200, new { appPort = (int?)null, origin = (string?)null });
                        }
                        else
                        {
                            const string msg = "Only local loopback URLs (http://127.0.0.1:<port> or http://localhost:<port>, ports 1024–65535) are supported for live workload tests.";
                            var normalized = raw.Contains("://", StringComparison.Ordinal) ? raw : "http://" + raw;
                            if (!Uri.TryCreate(normalized, UriKind.Absolute, out var parsed)
                                || parsed.Scheme != "http"
                                || parsed.Host is not ("127.0.0.1" or "localhost")
                                || !string.IsNullOrEmpty(parsed.UserInfo)
                                || parsed.IsDefaultPort
                                || parsed.Port < 1024
                                || parsed.Port > 65535
                                || (holder is not null && parsed.Port == holder.Port))
                            {
                                throw new ArgumentException(msg);
                            }

                            var targetPort = parsed.Port;
                            var probeStatus = await engine.ProbeLocalAppAsync(targetPort, ctx.RequestAborted);
                            if (probeStatus is "denied")
                                throw new ArgumentException("Local app responded, but did not send the required \"X-Load-Lab: allow\" opt-in header on HEAD /.");
                            if (probeStatus is not int)
                                throw new ArgumentException($"Could not reach a local server at http://127.0.0.1:{targetPort}. Start your local app first.");

                            engine.SetAppPort(targetPort);
                            store.Record(identity.Name, "local_app.connect");
                            await WriteJson(ctx, 200, new { appPort = targetPort, origin = $"http://127.0.0.1:{targetPort}", optInVerified = true });
                        }
                    }
                }
                else if (method == "POST" && path == "/api/analyze-url")
                {
                    if (!Tenancy.CanRunTests(identity.Role)) { store.Record(identity.Name, "denied"); await WriteJson(ctx, 403, new { error = "Operator access required." }); }
                    else
                    {
                        var el = await ReadBodyAsync(ctx, 4096);
                        var rawUrl = el.ValueKind == JsonValueKind.Object && el.TryGetProperty("url", out var uEl) && uEl.ValueKind == JsonValueKind.String
                            ? uEl.GetString()?.Trim() ?? ""
                            : "";
                        if (string.IsNullOrEmpty(rawUrl) || rawUrl.Length > 2048)
                            throw new ArgumentException("Enter a valid http:// or https:// URL.");
                        if (!rawUrl.StartsWith("http://", StringComparison.OrdinalIgnoreCase) && !rawUrl.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                        {
                            if (rawUrl.Contains("://", StringComparison.Ordinal))
                                throw new ArgumentException("Only http:// and https:// URLs are supported.");
                            rawUrl = "https://" + rawUrl;
                        }
                        if (!Uri.TryCreate(rawUrl, UriKind.Absolute, out var targetUri)
                            || targetUri.Scheme is not ("http" or "https")
                            || !string.IsNullOrEmpty(targetUri.UserInfo)
                            || string.IsNullOrEmpty(targetUri.Host)
                            || targetUri.Host.Length > 255)
                            throw new ArgumentException("Enter a valid http:// or https:// URL without credentials.");

                        if (Interlocked.CompareExchange(ref analyzingUrl, 1, 0) != 0)
                            throw new HttpErrorException(409, "Another URL analysis is already in progress.");

                        try
                        {
                            var currentUri = targetUri;
                            var redirects = 0;
                            var startTs = Stopwatch.GetTimestamp();
                            HttpResponseMessage? resp = null;
                            try
                            {
                                while (true)
                                {
                                    using var reqMsg = new HttpRequestMessage(HttpMethod.Get, currentUri);
                                    reqMsg.Headers.TryAddWithoutValidation("User-Agent", $"LoadLab-SingleVisit/{LoadLabVersion.Current}");
                                    reqMsg.Headers.TryAddWithoutValidation("Accept", "text/html,application/xhtml+xml,*/*;q=0.8");
                                    var next = await urlProbeClient.SendAsync(reqMsg, HttpCompletionOption.ResponseHeadersRead, ctx.RequestAborted);
                                    var statusNum = (int)next.StatusCode;
                                    if (statusNum is >= 300 and < 400 && next.Headers.Location is not null)
                                    {
                                        if (redirects >= 5)
                                        {
                                            next.Dispose();
                                            throw new HttpErrorException(502, "Target exceeded maximum redirect limit (5).");
                                        }
                                        var nextUri = next.Headers.Location.IsAbsoluteUri
                                            ? next.Headers.Location
                                            : new Uri(currentUri, next.Headers.Location);
                                        next.Dispose();
                                        if (nextUri.Scheme is not ("http" or "https") || !string.IsNullOrEmpty(nextUri.UserInfo))
                                            throw new HttpErrorException(502, "Redirect target used an unsupported URL scheme.");
                                        currentUri = nextUri;
                                        redirects++;
                                        continue;
                                    }
                                    resp = next;
                                    break;
                                }

                                var ttfbMs = Math.Max(1, (int)Math.Round(Stopwatch.GetElapsedTime(startTs).TotalMilliseconds));
                                const int maxBytes = 5 * 1024 * 1024;
                                long totalBytes = 0;
                                bool truncated = false;
                                using (var stream = await resp.Content.ReadAsStreamAsync(ctx.RequestAborted))
                                {
                                    var buf = new byte[16384];
                                    while (true)
                                    {
                                        var n = await stream.ReadAsync(buf, ctx.RequestAborted);
                                        if (n == 0) break;
                                        totalBytes += n;
                                        if (totalBytes >= maxBytes)
                                        {
                                            totalBytes = maxBytes;
                                            truncated = true;
                                            break;
                                        }
                                    }
                                }
                                var loadMs = Math.Max(ttfbMs, (int)Math.Round(Stopwatch.GetElapsedTime(startTs).TotalMilliseconds));
                                var contentType = resp.Content.Headers.ContentType?.MediaType ?? "";
                                var serverHdr = resp.Headers.TryGetValues("Server", out var sv) ? string.Join(", ", sv) : "";
                                var cacheHdr = resp.Headers.CacheControl?.ToString() ?? "";
                                var encHdr = resp.Content.Headers.ContentEncoding.Count > 0 ? string.Join(", ", resp.Content.Headers.ContentEncoding) : "";
                                var statusCode = (int)resp.StatusCode;
                                var originOnly = currentUri.GetLeftPart(UriPartial.Authority);
                                var finalUrl = originOnly + currentUri.AbsolutePath;
                                store.Record(identity.Name, "analyze_url");
                                await WriteJson(ctx, 200, new
                                {
                                    origin = originOnly,
                                    finalUrl,
                                    observed = DateTime.UtcNow.ToString("O"),
                                    status = statusCode,
                                    ttfbMs,
                                    domMs = loadMs,
                                    loadMs,
                                    bytes = totalBytes,
                                    contentType,
                                    server = serverHdr,
                                    cacheControl = cacheHdr,
                                    contentEncoding = encHdr,
                                    redirects,
                                    truncated,
                                    provenance = "single_visit_probe",
                                    resources = new[] { new { ms = loadMs, bytes = (long?)totalBytes } }
                                });
                            }
                            catch (HttpErrorException) { throw; }
                            catch (TaskCanceledException)
                            {
                                throw new HttpErrorException(502, "Request timed out after 15 seconds.");
                            }
                            catch (Exception ex)
                            {
                                throw new HttpErrorException(502, $"Could not fetch URL: {ex.Message}");
                            }
                            finally
                            {
                                resp?.Dispose();
                            }
                        }
                        finally
                        {
                            Volatile.Write(ref analyzingUrl, 0);
                        }
                    }
                }
                else if (method == "POST" && path == "/api/domains")
                {
                    await WriteJson(ctx, 501, new { error = "Domain verification changes are disabled in the native standalone edition." });
                }
                else if (method == "POST" && RevokeSessionRegex().Match(path) is { Success: true } revM)
                {
                    if (!Tenancy.CanReadAudit(identity.Role)) { store.Record(identity.Name, "denied"); await WriteJson(ctx, 403, new { error = "Operator access required." }); }
                    else { store.RevokeSession(identity.Name, actorOrg, revM.Groups[1].Value); await WriteJson(ctx, 200, new { revoked = true, id = revM.Groups[1].Value }); }
                }
                else if (method == "POST" && path == "/api/orgs")
                {
                    if (!Tenancy.CanManageOrg(identity.Role)) { store.Record(identity.Name, "denied"); await WriteJson(ctx, 403, new { error = "Organisation admin or operator access required." }); }
                    else
                    {
                        var el = await ReadBodyAsync(ctx, 16384);
                        var slug = el.GetProperty("slug").GetString();
                        Tenancy.ValidateSlug(slug, "Organisation");
                        var name = Tenancy.ValidateName(el.GetProperty("name").GetString(), "Organisation");
                        var id = el.TryGetProperty("id", out var idEl) ? idEl.GetString() : null;
                        var branding = el.TryGetProperty("branding", out var br) && br.ValueKind == JsonValueKind.Object ? Tenancy.ParseBrandingPatch(br) : null;
                        await WriteJson(ctx, 201, store.CreateOrg(identity.Name, id, slug!, name, branding: branding));
                    }
                }
                else if (method == "PUT" && OrgIdRegex().Match(path) is { Success: true } orgM)
                {
                    if (!Tenancy.CanManageOrg(identity.Role)) { store.Record(identity.Name, "denied"); await WriteJson(ctx, 403, new { error = "Organisation admin or operator access required." }); }
                    else
                    {
                        Tenancy.AssertOrgAccess(identity, orgM.Groups[1].Value);
                        var el = await ReadBodyAsync(ctx, 16384);
                        var name = el.TryGetProperty("name", out var nEl) ? Tenancy.ValidateName(nEl.GetString(), "Organisation") : null;
                        var branding = el.TryGetProperty("branding", out var br) && br.ValueKind == JsonValueKind.Object ? Tenancy.ParseBrandingPatch(br) : null;
                        await WriteJson(ctx, 200, store.UpdateOrg(identity.Name, orgM.Groups[1].Value, name, branding));
                    }
                }
                else if (method == "POST" && path == "/api/projects")
                {
                    if (!Tenancy.CanManageOrg(identity.Role)) { store.Record(identity.Name, "denied"); await WriteJson(ctx, 403, new { error = "Organisation admin or operator access required." }); }
                    else
                    {
                        var el = await ReadBodyAsync(ctx, 16384);
                        if (el.TryGetProperty("orgId", out var oEl) && oEl.ValueKind == JsonValueKind.String && oEl.GetString() != actorOrg)
                        {
                            store.Record(identity.Name, "denied.cross_org");
                            throw new HttpErrorException(403, "Cannot create project in another organisation.");
                        }
                        var slug = el.GetProperty("slug").GetString();
                        Tenancy.ValidateSlug(slug, "Project");
                        var name = Tenancy.ValidateName(el.GetProperty("name").GetString(), "Project");
                        var desc = el.TryGetProperty("description", out var dEl) ? dEl.GetString()?.Trim() ?? "" : "";
                        var slo = el.TryGetProperty("slo", out var sEl) && sEl.ValueKind == JsonValueKind.Object ? Tenancy.ParseSloPatch(sEl) : null;
                        await WriteJson(ctx, 201, store.CreateProject(identity.Name, actorOrg, slug!, name, desc, slo));
                    }
                }
                else if (method == "POST" && path == "/api/memberships")
                {
                    if (!Tenancy.CanManageMemberships(identity.Role)) { store.Record(identity.Name, "denied"); await WriteJson(ctx, 403, new { error = "Admin or operator access required." }); }
                    else
                    {
                        var el = await ReadBodyAsync(ctx, 8192);
                        var mActor = el.GetProperty("actor").GetString();
                        var mRole = el.GetProperty("role").GetString();
                        Tenancy.ValidateActor(mActor);
                        if (!Tenancy.IsValidRole(mRole)) throw new ArgumentException("Invalid role.");
                        var proj = el.TryGetProperty("projectId", out var pEl) && pEl.ValueKind == JsonValueKind.String ? pEl.GetString() : null;
                        await WriteJson(ctx, 201, store.AddMembership(identity.Name, actorOrg, mActor!, mRole!, proj));
                    }
                }
                else if (method == "DELETE" && MembershipIdRegex().Match(path) is { Success: true } memM)
                {
                    if (!Tenancy.CanManageMemberships(identity.Role)) { store.Record(identity.Name, "denied"); await WriteJson(ctx, 403, new { error = "Admin or operator access required." }); }
                    else { store.RemoveMembership(identity.Name, actorOrg, memM.Groups[1].Value); await WriteJson(ctx, 200, new { deleted = true, id = memM.Groups[1].Value }); }
                }
                else if (method == "POST" && MetaRegex().Match(path) is { Success: true } metaM)
                {
                    if (!Tenancy.CanTagReports(identity.Role)) { store.Record(identity.Name, "denied"); await WriteJson(ctx, 403, new { error = "Reviewer or operator access required." }); }
                    else
                    {
                        var el = await ReadBodyAsync(ctx, 8192);
                        var rt = el.TryGetProperty("releaseTag", out var rtEl) ? rtEl.GetString() : null;
                        Tenancy.ValidateTag(rt);
                        List<string>? tags = null;
                        if (el.TryGetProperty("tags", out var tEl) && tEl.ValueKind == JsonValueKind.Array)
                        {
                            tags = tEl.EnumerateArray().Select(x => x.GetString() ?? "").ToList();
                            foreach (var t in tags) Tenancy.ValidateTag(t);
                        }
                        var notes = el.TryGetProperty("notes", out var nEl) ? nEl.GetString()?.Trim() : null;
                        if (notes?.Length > 500) throw new ArgumentException("notes must be at most 500 characters.");
                        bool? isBase = el.TryGetProperty("isBaseline", out var bEl) && bEl.ValueKind is JsonValueKind.True or JsonValueKind.False ? bEl.GetBoolean() : null;
                        var proj = el.TryGetProperty("projectId", out var pEl) && pEl.ValueKind == JsonValueKind.String ? pEl.GetString() : null;
                        await WriteJson(ctx, 200, store.UpsertReportMeta(identity.Name, actorOrg, metaM.Groups[1].Value, rt, tags, notes, isBase, proj));
                    }
                }
                else if (method == "DELETE" && ReportIdRegex().Match(path) is { Success: true } delM)
                {
                    if (!Tenancy.CanDeleteReports(identity.Role)) { store.Record(identity.Name, "denied"); await WriteJson(ctx, 403, new { error = "Operator access required." }); }
                    else { store.DeleteReport(identity.Name, actorOrg, delM.Groups[1].Value); await WriteJson(ctx, 200, new { deleted = true, id = delM.Groups[1].Value }); }
                }
                else if (method == "POST" && path == "/api/telemetry")
                {
                    if (!Tenancy.CanRunTests(identity.Role)) { store.Record(identity.Name, "denied"); await WriteJson(ctx, 403, new { error = "Operator access required." }); }
                    else
                    {
                        var el = await ReadBodyAsync(ctx, 262144);
                        var fmt = el.TryGetProperty("format", out var fEl) && fEl.GetString() == "csv" ? "csv" : "json";
                        var src = el.TryGetProperty("source", out var sEl) ? Regex.Replace(sEl.GetString() ?? "imported", @"[^A-Za-z0-9._ -]", "") : "imported";
                        if (src.Length > 64) src = src[..64];
                        if (string.IsNullOrEmpty(src)) src = "imported";
                        var runId = el.TryGetProperty("runId", out var rEl) && rEl.ValueKind == JsonValueKind.String && UuidRegex().IsMatch(rEl.GetString()!) ? rEl.GetString() : null;
                        JsonElement? targetRun = null;
                        if (runId is not null)
                        {
                            var found = store.GetReport(runId, actorOrg);
                            if (found?.Forbidden == true) { store.Record(identity.Name, "denied.cross_org"); throw new HttpErrorException(403, "Cannot correlate telemetry with another organisation's report."); }
                            targetRun = found?.Report;
                        }
                        var data = el.GetProperty("data");
                        var samples = AnalyticsService.ParseTelemetry(data, fmt);
                        var summary = AnalyticsService.CorrelateTelemetry(targetRun, samples);
                        var proj = el.TryGetProperty("projectId", out var pEl) && pEl.ValueKind == JsonValueKind.String ? pEl.GetString()! : Tenancy.DefaultProjectId;
                        await WriteJson(ctx, 201, store.SaveTelemetry(identity.Name, actorOrg, proj, runId, src, samples, summary));
                    }
                }
                else if (method == "POST" && path == "/api/schedules")
                {
                    if (!Tenancy.CanRunTests(identity.Role)) { store.Record(identity.Name, "denied"); await WriteJson(ctx, 403, new { error = "Operator access required." }); }
                    else
                    {
                        var el = await ReadBodyAsync(ctx, 8192);
                        var name = Tenancy.ValidateName(el.GetProperty("name").GetString(), "Schedule");
                        var cad = el.GetProperty("cadence").GetString() ?? "";
                        var fmt = el.GetProperty("format").GetString() ?? "";
                        if (cad is not ("daily" or "weekly" or "monthly")) throw new ArgumentException("Invalid cadence.");
                        if (fmt is not ("html" or "json" or "csv")) throw new ArgumentException("Invalid format.");
                        var enabled = !el.TryGetProperty("enabled", out var enEl) || enEl.ValueKind != JsonValueKind.False;
                        var proj = el.TryGetProperty("projectId", out var pEl) && pEl.ValueKind == JsonValueKind.String ? pEl.GetString()! : Tenancy.DefaultProjectId;
                        await WriteJson(ctx, 201, store.SaveSchedule(identity.Name, actorOrg, proj, name, cad, fmt, enabled));
                    }
                }
                else if (ScheduleIdRegex().Match(path) is { Success: true } schedM)
                {
                    if (!Tenancy.CanRunTests(identity.Role)) { store.Record(identity.Name, "denied"); await WriteJson(ctx, 403, new { error = "Operator access required." }); }
                    else if (method == "POST" && schedM.Groups[2].Value == "run")
                        await WriteJson(ctx, 200, store.MarkScheduleRun(identity.Name, actorOrg, schedM.Groups[1].Value));
                    else if (method == "DELETE" && string.IsNullOrEmpty(schedM.Groups[2].Value))
                    {
                        store.DeleteSchedule(identity.Name, actorOrg, schedM.Groups[1].Value);
                        await WriteJson(ctx, 200, new { deleted = true, id = schedM.Groups[1].Value });
                    }
                    else await WriteJson(ctx, 404, new { error = "Not found." });
                }
                else await WriteJson(ctx, 404, new { error = "Not found." });
                Record();
            }
            catch (HttpErrorException ex)
            {
                if (ex.StatusCode == 403 && identity is not null && ex.Message.Contains("another organisation", StringComparison.OrdinalIgnoreCase))
                {
                    try { store.Record(identity.Name, "denied.cross_org"); } catch { }
                }
                await WriteJson(ctx, ex.StatusCode, new { error = ex.Message });
                Record();
            }
            catch (ArgumentException ex)
            {
                await WriteJson(ctx, 400, new { error = ex.Message });
                Record();
            }
            catch (InvalidOperationException ex)
            {
                var status = !store.IsHealthy ? 503 : (ex.Message.Contains("active") || ex.Message.Contains("transition") ? 409 : 400);
                await WriteJson(ctx, status, new { error = ex.Message });
                Record();
            }
            catch (KeyNotFoundException)
            {
                await WriteJson(ctx, 400, new { error = "Missing required field." });
                Record();
            }
        });

        await app.StartAsync();
        var address = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
        var actualPort = new Uri(address).Port;
        origin = $"http://127.0.0.1:{actualPort}";
        holder = new LoadLabServer(app, engine, store, obs, urlProbeHandler, urlProbeClient, origin, actualPort, accountsFile, generatedKey, isOpenLocal);
        obs.Log("info", "server_ready", new() { ["origin"] = origin, ["schemaVersion"] = store.SchemaVersion() });
        return holder;
    }

    public async ValueTask DisposeAsync()
    {
        _closing = true;
        await _engine.DisposeAsync();
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        try { await _app.StopAsync(cts.Token); } catch (OperationCanceledException) { }
        await _app.DisposeAsync();
        _probeClient.Dispose();
        _probeHandler.Dispose();
        _store.Dispose();
    }
}
