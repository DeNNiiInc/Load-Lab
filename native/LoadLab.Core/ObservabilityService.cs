using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace LoadLab.Core;

public sealed partial class ObservabilityService
{
    private readonly long _startedTicks = Stopwatch.GetTimestamp();
    private readonly object _lock = new();
    private readonly Action<string>? _logStream;
    private readonly List<double> _latencies = [];
    private readonly LinkedList<Dictionary<string, object?>> _spans = new();
    private readonly Dictionary<string, int> _statusClasses = new()
    {
        ["2xx"] = 0, ["3xx"] = 0, ["4xx"] = 0, ["5xx"] = 0
    };
    private long _httpRequests;
    private long _httpErrors;

    [GeneratedRegex(@"authorization|token|secret|password|key|cookie|credential", RegexOptions.IgnoreCase)]
    private static partial Regex SensitiveKeyRegex();

    [GeneratedRegex(@"Bearer\s+[^\s""']+", RegexOptions.IgnoreCase)]
    private static partial Regex BearerRegex();

    [GeneratedRegex(@"\b[a-f0-9]{64}\b", RegexOptions.IgnoreCase)]
    private static partial Regex Hex64Regex();

    public ObservabilityService(Action<string>? logStream = null)
    {
        _logStream = logStream;
    }

    public static string RedactString(string input)
    {
        var s = BearerRegex().Replace(input, "Bearer [REDACTED]");
        return Hex64Regex().Replace(s, "[REDACTED]");
    }

    public static object? Redact(object? value, int depth = 0)
    {
        if (depth > 5) return "[truncated]";
        switch (value)
        {
            case string s:
                return RedactString(s);
            case IDictionary<string, object?> dict:
                var clean = new Dictionary<string, object?>();
                foreach (var (k, v) in dict)
                    clean[k] = SensitiveKeyRegex().IsMatch(k) ? "[REDACTED]" : Redact(v, depth + 1);
                return clean;
            default:
                return value;
        }
    }

    public void Log(string level, string msg, Dictionary<string, object?>? fields = null)
    {
        if (_logStream is null) return;
        var entry = new Dictionary<string, object?>
        {
            ["ts"] = DateTime.UtcNow.ToString("O"),
            ["level"] = level,
            ["service"] = "load-lab-native",
            ["version"] = LoadLabVersion.Current,
            ["msg"] = RedactString(msg)
        };
        if (fields is not null)
        {
            foreach (var (k, v) in fields)
                entry[k] = SensitiveKeyRegex().IsMatch(k) ? "[REDACTED]" : Redact(v, 1);
        }
        _logStream(JsonSerializer.Serialize(entry));
    }

    public void RecordHttp(string method, string route, int status, double durationMs, string? actor = null, string? orgId = null)
    {
        lock (_lock)
        {
            _httpRequests++;
            var cls = (status / 100) + "xx";
            if (_statusClasses.ContainsKey(cls)) _statusClasses[cls]++;
            if (status >= 500) _httpErrors++;
            _latencies.Add(durationMs);
            if (_latencies.Count > 500) _latencies.RemoveAt(0);

            var attrs = new Dictionary<string, object?>
            {
                ["http.method"] = method,
                ["http.route"] = route,
                ["http.status_code"] = status
            };
            if (!string.IsNullOrEmpty(orgId)) attrs["loadlab.org_id"] = orgId;
            if (!string.IsNullOrEmpty(actor)) attrs["enduser.id"] = actor;

            var span = new Dictionary<string, object?>
            {
                ["traceId"] = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(16)),
                ["spanId"] = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(8)),
                ["name"] = $"{method} {route}",
                ["startTimeUnixNano"] = ((DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - (long)durationMs) * 1_000_000L).ToString(),
                ["durationMs"] = Math.Round(durationMs, 2),
                ["status"] = status >= 500 ? "ERROR" : "OK",
                ["attributes"] = attrs
            };
            _spans.AddFirst(span);
            while (_spans.Count > 200) _spans.RemoveLast();
        }
    }

    public List<Dictionary<string, object?>> RecentSpans(int limit = 50)
    {
        var max = Math.Clamp(limit, 1, 200);
        lock (_lock)
        {
            return _spans.Take(max).ToList();
        }
    }

    public long UptimeSeconds => (long)Stopwatch.GetElapsedTime(_startedTicks).TotalSeconds;

    public Dictionary<string, object?> RuntimeSnapshot()
    {
        using var proc = Process.GetCurrentProcess();
        var heap = GC.GetTotalMemory(false);
        double? avg = null, p95 = null;
        long reqs, errs;
        Dictionary<string, int> classes;
        lock (_lock)
        {
            reqs = _httpRequests;
            errs = _httpErrors;
            classes = new Dictionary<string, int>(_statusClasses);
            if (_latencies.Count > 0)
            {
                var sorted = _latencies.OrderBy(x => x).ToList();
                avg = Math.Round(sorted.Average(), 2);
                p95 = Math.Round(sorted[(int)Math.Ceiling(sorted.Count * 0.95) - 1], 2);
            }
        }

        return new Dictionary<string, object?>
        {
            ["uptimeSeconds"] = UptimeSeconds,
            ["runtime"] = $".NET {Environment.Version}",
            ["memory"] = new Dictionary<string, object?>
            {
                ["rssBytes"] = proc.WorkingSet64,
                ["heapUsedBytes"] = heap,
                ["heapTotalBytes"] = GC.GetGCMemoryInfo().TotalCommittedBytes
            },
            ["eventLoopDelayMs"] = null,
            ["http"] = new Dictionary<string, object?>
            {
                ["requestsTotal"] = reqs,
                ["errorsTotal"] = errs,
                ["statusClasses"] = classes,
                ["latencyAvgMs"] = avg,
                ["latencyP95Ms"] = p95
            }
        };
    }

    public string PrometheusText(bool storageHealthy, long deniedCredentials, int reports, int domains)
    {
        var rt = RuntimeSnapshot();
        var mem = (Dictionary<string, object?>)rt["memory"]!;
        var http = (Dictionary<string, object?>)rt["http"]!;
        var sb = new StringBuilder();
        sb.AppendLine("# HELP loadlab_uptime_seconds Process uptime in seconds.");
        sb.AppendLine("# TYPE loadlab_uptime_seconds gauge");
        sb.AppendLine($"loadlab_uptime_seconds {rt["uptimeSeconds"]}");
        sb.AppendLine("# HELP loadlab_storage_healthy Whether SQLite report storage is healthy (1=ok, 0=degraded).");
        sb.AppendLine("# TYPE loadlab_storage_healthy gauge");
        sb.AppendLine($"loadlab_storage_healthy {(storageHealthy ? 1 : 0)}");
        sb.AppendLine("# HELP loadlab_denied_credentials_total Rejected credential attempts.");
        sb.AppendLine("# TYPE loadlab_denied_credentials_total counter");
        sb.AppendLine($"loadlab_denied_credentials_total {deniedCredentials}");
        sb.AppendLine("# HELP loadlab_reports_total Retained reports count.");
        sb.AppendLine("# TYPE loadlab_reports_total gauge");
        sb.AppendLine($"loadlab_reports_total {reports}");
        sb.AppendLine("# HELP loadlab_domains_total Registered domain records count.");
        sb.AppendLine("# TYPE loadlab_domains_total gauge");
        sb.AppendLine($"loadlab_domains_total {domains}");
        sb.AppendLine("# HELP loadlab_http_requests_total Total management API HTTP requests.");
        sb.AppendLine("# TYPE loadlab_http_requests_total counter");
        sb.AppendLine($"loadlab_http_requests_total {http["requestsTotal"]}");
        sb.AppendLine("# HELP loadlab_http_errors_total Total HTTP 5xx responses.");
        sb.AppendLine("# TYPE loadlab_http_errors_total counter");
        sb.AppendLine($"loadlab_http_errors_total {http["errorsTotal"]}");
        sb.AppendLine("# HELP loadlab_process_rss_bytes Resident set size memory in bytes.");
        sb.AppendLine("# TYPE loadlab_process_rss_bytes gauge");
        sb.AppendLine($"loadlab_process_rss_bytes {mem["rssBytes"]}");
        sb.AppendLine("# HELP loadlab_process_heap_used_bytes Managed heap used memory in bytes.");
        sb.AppendLine("# TYPE loadlab_process_heap_used_bytes gauge");
        sb.AppendLine($"loadlab_process_heap_used_bytes {mem["heapUsedBytes"]}");
        if (http["latencyP95Ms"] is double p95)
        {
            sb.AppendLine("# HELP loadlab_http_latency_p95_ms Management API P95 latency in milliseconds.");
            sb.AppendLine("# TYPE loadlab_http_latency_p95_ms gauge");
            sb.AppendLine($"loadlab_http_latency_p95_ms {p95}");
        }
        return sb.ToString();
    }
}
