using System.Diagnostics;
using System.Net;
using System.Text;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace LoadLab.Core;

public sealed class WorkloadEngine : IAsyncDisposable
{
    private static readonly string[] Pages = ["/", "/catalog", "/product", "/cart"];
    private static readonly string[] Assets = ["/store.css", "/product.svg"];
    private const int MaxResponseBytes = 256 * 1024;
    private const int RequestTimeoutMs = 1000;
    private const int WallClockLimitMs = 120_000;

    private int? _appPort;
    private readonly LoadLabStore? _store;
    private readonly WebApplication _fixtureApp;
    private readonly int _fixturePort;
    private readonly HttpClient _http;
    private readonly object _lock = new();
    private readonly List<RunReport> _history = [];
    private ActiveRun? _run;
    private bool _closed;
    private long _nextStartTicks;

    private WorkloadEngine(int? appPort, LoadLabStore? store, WebApplication fixtureApp, int fixturePort)
    {
        _appPort = appPort;
        _store = store;
        _fixtureApp = fixtureApp;
        _fixturePort = fixturePort;
        _http = new HttpClient(new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            UseProxy = false,
            PooledConnectionLifetime = TimeSpan.Zero,
            ConnectTimeout = TimeSpan.FromMilliseconds(RequestTimeoutMs)
        })
        {
            Timeout = Timeout.InfiniteTimeSpan
        };
    }

    public static async Task<WorkloadEngine> CreateAsync(int? appPort = null, LoadLabStore? store = null)
    {
        if (appPort.HasValue && (appPort.Value < 1024 || appPort.Value > 65535))
            throw new ArgumentException("LAB_APP_PORT must be a local port between 1024 and 65535.");

        var builder = WebApplication.CreateSlimBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.ConfigureKestrel(k => k.Listen(IPAddress.Loopback, 0));
        var app = builder.Build();
        app.Map("/{**path}", async (HttpContext ctx) =>
        {
            var n = int.TryParse(ctx.Request.Headers["x-sample"], out var parsed) ? parsed : 0;
            var scenario = ctx.Request.Headers["x-scenario"].ToString();
            var reqPath = ctx.Request.Path.Value ?? "/";
            var isAsset = Assets.Contains(reqPath);
            var code = scenario == "mixed" && n % 5 == 0 ? (n % 10 != 0 ? 503 : 404) : 200;
            var delay = scenario == "slow" ? 1500 : (isAsset ? 28 : 65) + ((n * 47) % 125);
            try { await Task.Delay(delay, ctx.RequestAborted); }
            catch (OperationCanceledException) { return; }
            ctx.Response.StatusCode = code;
            ctx.Response.ContentType = isAsset ? "text/plain" : "text/html";
            if (isAsset)
                await ctx.Response.WriteAsync(string.Concat(Enumerable.Repeat("asset", 100)), ctx.RequestAborted);
            else
            {
                var idx = Math.Max(0, Array.IndexOf(Pages, reqPath));
                var next = Pages[(idx + 1) % Pages.Length];
                await ctx.Response.WriteAsync($"<link rel=\"stylesheet\" href=\"/store.css\"><img src=\"/product.svg\"><a href=\"{next}\">Next</a>{reqPath}", ctx.RequestAborted);
            }
        });
        await app.StartAsync();
        var addr = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
        var port = new Uri(addr).Port;
        return new WorkloadEngine(appPort, store, app, port);
    }

    private static bool IsActive(ActiveRun? r) => r is not null && r.State is "running" or "paused" or "stopping";

    private sealed class UserSlot
    {
        public int ReadyMs;
        public int PageIndex;
        public readonly Queue<string> Queue = new();
        public bool Busy;
        public long BeginTicks;
    }

    private sealed class ActiveRun
    {
        public required string Id;
        public required string Actor;
        public required string OrgId;
        public required RunConfig Config;
        public string State = "running";
        public required string Started;
        public double ElapsedMs;
        public long SinceTicks;
        public int Cursor;
        public int Sent;
        public readonly List<SampleRecord> Samples = [];
        public readonly HashSet<Task> Pending = [];
        public readonly CancellationTokenSource Abort = new();
        public string Reason = "";
        public required UserSlot[] Pool;
        public Timer? TickTimer;
        public Timer? ExpiryTimer;
        public Task? Done;
    }

    private static int ElapsedOf(ActiveRun r)
    {
        var delta = r.State == "running" ? Stopwatch.GetElapsedTime(r.SinceTicks).TotalMilliseconds : 0;
        return (int)Math.Round(r.ElapsedMs + delta);
    }

    public int? AppPort { get { lock (_lock) return _appPort; } }

    public void SetAppPort(int? port)
    {
        lock (_lock)
        {
            if (IsActive(_run))
                throw new InvalidOperationException("Stop the active test before changing the local app.");
            if (port.HasValue && (port.Value < 1024 || port.Value > 65535 || port.Value == _fixturePort))
                throw new ArgumentException("Local app port must be between 1024 and 65535.");
            _appPort = port;
        }
    }

    public async Task<object> ProbeLocalAppAsync(int port, CancellationToken ct = default)
    {
        var res = await SendRequestAsync(port, "/", RunConfig.Defaults with { Target = "app", Method = "GET" }, 0, ct, probe: true);
        return res.Status;
    }

    public RunReport? Snapshot()
    {
        lock (_lock) return _run is null ? null : BuildSnapshot(_run);
    }

    private static RunReport BuildSnapshot(ActiveRun r)
    {
        var ms = Math.Min(ElapsedOf(r), r.Config.Duration * 1000);
        var samplesCopy = r.Samples.ToList();
        var metrics = MetricsCalculator.Summarize(samplesCopy, ms, r.Config);
        if (r.State != "completed") metrics = metrics with { Pass = null };
        var users = r.State == "running" ? RunConfig.UsersAt(r.Config, ms / (r.Config.Duration * 1000.0)) : 0;
        return new RunReport(r.Id, r.Actor, r.State, r.Started, r.Config, ms, metrics, r.Pending.Count, r.Reason, users, samplesCopy);
    }

    public RunReport Start(RunConfig input, string actor = "operator", string? orgId = null)
    {
        var config = RunConfig.Validate(input);
        lock (_lock)
        {
            if (_closed || IsActive(_run)) throw new InvalidOperationException("A run is already active.");
            if (config.Target == "app" && (!_appPort.HasValue || _appPort.Value == _fixturePort))
                throw new ArgumentException("No local application configured.");

            var id = Guid.NewGuid().ToString();
            _store?.Record(actor, "start", id);

            var r = new ActiveRun
            {
                Id = id,
                Actor = actor,
                OrgId = orgId ?? Tenancy.DefaultOrgId,
                Config = config,
                Started = DateTime.UtcNow.ToString("O"),
                SinceTicks = Stopwatch.GetTimestamp(),
                Pool = Enumerable.Range(0, config.Users).Select(_ => new UserSlot()).ToArray()
            };
            _run = r;
            r.ExpiryTimer = new Timer(_ => _ = FinishAsync(r, "stopped", "Two-minute wall clock limit."), null, WallClockLimitMs, Timeout.Infinite);

            void BeginDispatch()
            {
                r.TickTimer = new Timer(_ => Tick(r), null, 0, 10);
            }

            if (config.Target == "app")
            {
                Task? probe = null;
                probe = Task.Run(async () =>
                {
                    try
                    {
                        var res = await SendRequestAsync(_appPort!.Value, "/", config, 0, r.Abort.Token, probe: true);
                        lock (_lock)
                        {
                            if (r.Done is not null) return;
                            if (!Equals(res.Status, 200))
                            {
                                _ = FinishAsync(r, "failed", "Expected HEAD / with HTTP 200 and X-Load-Lab set to allow.");
                                return;
                            }
                            BeginDispatch();
                        }
                    }
                    finally
                    {
                        lock (_lock) if (probe is not null) r.Pending.Remove(probe);
                    }
                });
                r.Pending.Add(probe);
            }
            else
            {
                BeginDispatch();
            }

            return BuildSnapshot(r);
        }
    }

    public async Task ControlAsync(string id, string action, string actor = "operator")
    {
        ActiveRun? r;
        Task? wait = null;
        lock (_lock)
        {
            r = _run;
            if (r is null || r.Id != id || !IsActive(r))
                throw new InvalidOperationException("Run is no longer active.");

            if (action == "stop")
            {
                try { _store?.Record(actor, action, id); } catch { }
                wait = FinishLocked(r, "stopped", "");
            }
            else if (action == "pause" && r.State == "running")
            {
                _store?.Record(actor, action, id);
                r.ElapsedMs = ElapsedOf(r);
                r.State = "paused";
            }
            else if (action == "resume" && r.State == "paused")
            {
                _store?.Record(actor, action, id);
                r.SinceTicks = Stopwatch.GetTimestamp();
                r.State = "running";
            }
            else
            {
                throw new InvalidOperationException("Invalid transition.");
            }
        }
        if (wait is not null) await wait;
    }

    private void TrackPending(ActiveRun r, Task job)
    {
        r.Pending.Add(job);
        _ = job.ContinueWith(_ =>
        {
            lock (_lock) r.Pending.Remove(job);
        }, TaskScheduler.Default);
    }

    private void Tick(ActiveRun r)
    {
        lock (_lock)
        {
            if (r.State != "running" || r.Done is not null) return;
            var ms = ElapsedOf(r);
            if (ms >= r.Config.Duration * 1000)
            {
                _ = FinishLocked(r, "completed", "");
                return;
            }
            var now = Stopwatch.GetTimestamp();
            if (now < _nextStartTicks) return;

            var count = RunConfig.UsersAt(r.Config, ms / (r.Config.Duration * 1000.0));
            for (var i = 0; i < count; i++)
            {
                var idx = (r.Cursor + i) % count;
                var user = r.Pool[idx];
                if (user.Busy || user.ReadyMs > ms) continue;
                r.Cursor = idx + 1;
                user.Busy = true;
                _nextStartTicks = now + (Stopwatch.Frequency / 20); // 50ms spacing = max 20 starts/s
                Task? job = null;
                job = Task.Run(async () =>
                {
                    try
                    {
                        await SendUserRequestAsync(r, user);
                    }
                    finally
                    {
                        lock (_lock) if (job is not null) r.Pending.Remove(job);
                    }
                });
                r.Pending.Add(job);
                break;
            }
        }
    }

    private async Task SendUserRequestAsync(ActiveRun r, UserSlot user)
    {
        string path;
        bool isAsset;
        int seq;
        int port;
        lock (_lock)
        {
            isAsset = user.Queue.Count > 0;
            path = isAsset ? user.Queue.Peek() : Pages[user.PageIndex];
            seq = ++r.Sent;
            if (!isAsset) user.BeginTicks = Stopwatch.GetTimestamp();
            port = r.Config.Target == "app" ? _appPort!.Value : _fixturePort;
        }

        var (status, bytes, ms) = await SendRequestAsync(port, path, r.Config, seq, r.Abort.Token);
        lock (_lock)
        {
            var finalStatus = status;
            if (Equals(status, "denied"))
            {
                finalStatus = "network";
                _ = FinishLocked(r, "failed", "Local application withdrew permission.");
            }
            var at = Math.Min(ElapsedOf(r), r.Config.Duration * 1000);
            if (isAsset) user.Queue.Dequeue();
            var ok = MetricsCalculator.TryGetHttpStatus(finalStatus, out var code) && code is >= 200 and < 300;
            if (!isAsset && ok && r.Config.Assets)
            {
                foreach (var a in Assets) user.Queue.Enqueue(a);
            }
            int? pageMs = null;
            if (user.Queue.Count == 0)
            {
                if (!Equals(finalStatus, "cancelled"))
                    pageMs = (int)Math.Round(Stopwatch.GetElapsedTime(user.BeginTicks).TotalMilliseconds);
                if (r.Config.Browse) user.PageIndex = ok ? (user.PageIndex + 1) % Pages.Length : 0;
                user.ReadyMs = ElapsedOf(r) + r.Config.Think;
            }
            r.Samples.Add(new SampleRecord(seq, path, isAsset, at, finalStatus, bytes, ms, pageMs));
            user.Busy = false;
        }
    }

    private async Task<(object Status, int Bytes, int Ms)> SendRequestAsync(
        int port, string path, RunConfig config, int seq, CancellationToken abortToken, bool probe = false)
    {
        var start = Stopwatch.GetTimestamp();
        using var timeoutCts = new CancellationTokenSource();
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(abortToken, timeoutCts.Token);
        // Enforce monotonic >= 1000ms timeout floor
        timeoutCts.CancelAfter(RequestTimeoutMs);

        try
        {
            using var req = new HttpRequestMessage(
                probe ? HttpMethod.Head : new HttpMethod(config.Method),
                $"http://127.0.0.1:{port}{path}");
            if (config.Target != "app")
            {
                req.Headers.TryAddWithoutValidation("X-Scenario", config.Target);
                req.Headers.TryAddWithoutValidation("X-Sample", seq.ToString());
            }
            if (!probe && config.Method is not ("GET" or "DELETE"))
                req.Content = new StringContent("{}", Encoding.UTF8, "application/json");

            using var res = await _http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, linked.Token);
            if (config.Target == "app")
            {
                if (!res.Headers.TryGetValues("X-Load-Lab", out var vals) || !vals.Contains("allow"))
                {
                    await WaitMonotonicIfTimeoutAsync(start, timeoutCts.IsCancellationRequested);
                    return ("denied", 0, (int)Math.Round(Stopwatch.GetElapsedTime(start).TotalMilliseconds));
                }
            }

            var bytes = 0;
            if (!probe)
            {
                using var stream = await res.Content.ReadAsStreamAsync(linked.Token);
                var buf = new byte[8192];
                while (true)
                {
                    var read = await stream.ReadAsync(buf, linked.Token);
                    if (read == 0) break;
                    bytes += read;
                    if (bytes > MaxResponseBytes)
                    {
                        return ("oversize", bytes, (int)Math.Round(Stopwatch.GetElapsedTime(start).TotalMilliseconds));
                    }
                }
            }
            return ((int)res.StatusCode, bytes, (int)Math.Round(Stopwatch.GetElapsedTime(start).TotalMilliseconds));
        }
        catch (OperationCanceledException) when (abortToken.IsCancellationRequested)
        {
            return ("cancelled", 0, (int)Math.Round(Stopwatch.GetElapsedTime(start).TotalMilliseconds));
        }
        catch (OperationCanceledException)
        {
            await WaitMonotonicIfTimeoutAsync(start, true);
            return ("timeout", 0, (int)Math.Round(Stopwatch.GetElapsedTime(start).TotalMilliseconds));
        }
        catch
        {
            return (abortToken.IsCancellationRequested ? "cancelled" : "network", 0, (int)Math.Round(Stopwatch.GetElapsedTime(start).TotalMilliseconds));
        }
    }

    private static async Task WaitMonotonicIfTimeoutAsync(long startTicks, bool isTimeout)
    {
        if (!isTimeout) return;
        var remaining = RequestTimeoutMs - Stopwatch.GetElapsedTime(startTicks).TotalMilliseconds;
        if (remaining > 0) await Task.Delay((int)Math.Ceiling(remaining));
    }

    private Task FinishAsync(ActiveRun r, string state, string reason)
    {
        lock (_lock) return FinishLocked(r, state, reason);
    }

    private Task FinishLocked(ActiveRun r, string state, string reason)
    {
        if (r.Done is not null) return r.Done;
        r.ElapsedMs = ElapsedOf(r);
        r.State = "stopping";
        r.TickTimer?.Dispose();
        r.ExpiryTimer?.Dispose();
        r.Abort.Cancel();
        var pending = r.Pending.ToArray();
        r.Done = Task.Run(async () =>
        {
            try { await Task.WhenAll(pending); } catch { }
            RunReport finalSnap;
            lock (_lock)
            {
                r.Pending.Clear();
                r.State = state;
                r.Reason = reason;
                finalSnap = BuildSnapshot(r);
                try
                {
                    _store?.Finish(finalSnap, r.OrgId, Tenancy.DefaultProjectId);
                }
                catch
                {
                    r.State = "failed";
                    r.Reason = "The report could not be saved. Export it now and check storage.";
                    finalSnap = BuildSnapshot(r);
                }
                _history.Insert(0, finalSnap);
                if (_history.Count > 20) _history.RemoveRange(20, _history.Count - 20);
            }
        });
        return r.Done;
    }

    public async ValueTask DisposeAsync()
    {
        Task? wait = null;
        lock (_lock)
        {
            _closed = true;
            if (IsActive(_run)) wait = FinishLocked(_run!, "stopped", "Server shutdown.");
        }
        if (wait is not null) await wait;
        _http.Dispose();
        await _fixtureApp.StopAsync();
        await _fixtureApp.DisposeAsync();
    }
}
