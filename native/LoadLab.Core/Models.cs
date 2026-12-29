using System.Text.Json.Serialization;

namespace LoadLab.Core;

public static class LoadLabVersion
{
    public const string Current = "2.3.0";
}

public sealed record RunConfig(
    [property: JsonPropertyName("target")] string Target,
    [property: JsonPropertyName("pattern")] string Pattern,
    [property: JsonPropertyName("users")] int Users,
    [property: JsonPropertyName("duration")] int Duration,
    [property: JsonPropertyName("think")] int Think,
    [property: JsonPropertyName("browse")] bool Browse,
    [property: JsonPropertyName("assets")] bool Assets,
    [property: JsonPropertyName("method")] string Method,
    [property: JsonPropertyName("budget")] int Budget,
    [property: JsonPropertyName("tolerance")] int Tolerance)
{
    public static readonly RunConfig Defaults = new(
        Target: "store",
        Pattern: "ramp",
        Users: 8,
        Duration: 15,
        Think: 600,
        Browse: true,
        Assets: false,
        Method: "GET",
        Budget: 500,
        Tolerance: 1);

    public static readonly HashSet<string> AllowedKeys =
    [
        "target", "pattern", "users", "duration", "think",
        "browse", "assets", "method", "budget", "tolerance"
    ];

    public static readonly Dictionary<string, string> Targets = new()
    {
        ["store"] = "Demo storefront",
        ["mixed"] = "Intermittent errors",
        ["slow"] = "Slow responses",
        ["app"] = "Local application"
    };

    public static readonly Dictionary<string, string> Patterns = new()
    {
        ["steady"] = "Steady",
        ["ramp"] = "Ramp up",
        ["burst"] = "Burst",
        ["random"] = "Random"
    };

    private static readonly HashSet<string> AllowedMethods = ["GET", "POST", "PUT", "PATCH", "DELETE"];
    private static readonly double[] RandomCurve = [0.25, 0.7, 0.4, 1.0, 0.6, 0.2, 0.85, 0.5, 0.9, 0.35];

    public static RunConfig Validate(RunConfig? input)
    {
        if (input is null) throw new ArgumentException("Use a complete test configuration.");
        CheckInt("users", input.Users, 1, 12);
        CheckInt("duration", input.Duration, 2, 60);
        CheckInt("think", input.Think, 100, 3000);
        CheckInt("budget", input.Budget, 1, 2000);
        CheckInt("tolerance", input.Tolerance, 0, 100);

        if (string.IsNullOrEmpty(input.Target) || !Targets.ContainsKey(input.Target) ||
            string.IsNullOrEmpty(input.Pattern) || !Patterns.ContainsKey(input.Pattern) ||
            string.IsNullOrEmpty(input.Method) || !AllowedMethods.Contains(input.Method) ||
            (input.Target == "app" && input.Method != "GET") ||
            ((input.Target == "app" || input.Method != "GET") && (input.Assets || input.Browse)))
        {
            throw new ArgumentException("Choose a supported scenario and method.");
        }

        return input;
    }

    private static void CheckInt(string name, int value, int min, int max)
    {
        if (value < min || value > max)
            throw new ArgumentException($"{name} must be a whole number from {min} to {max}.");
    }

    public static int UsersAt(RunConfig config, double fraction)
    {
        var p = Math.Min(0.999999, Math.Max(0.0, fraction));
        return config.Pattern switch
        {
            "steady" => config.Users,
            "ramp" => 1 + (int)Math.Floor(config.Users * p),
            "burst" => ((p * 3.0) % 1.0) < 0.6 ? (int)Math.Ceiling(config.Users / 4.0) : config.Users,
            "random" => (int)Math.Ceiling(config.Users * RandomCurve[(int)Math.Floor(p * 10.0)]),
            _ => config.Users
        };
    }
}

public sealed record SampleRecord(
    [property: JsonPropertyName("seq")] int Seq,
    [property: JsonPropertyName("path")] string Path,
    [property: JsonPropertyName("asset")] bool Asset,
    [property: JsonPropertyName("at")] int At,
    [property: JsonPropertyName("status")] object Status,
    [property: JsonPropertyName("bytes")] int Bytes,
    [property: JsonPropertyName("ms")] int Ms,
    [property: JsonPropertyName("pageMs")] int? PageMs = null);

public sealed record RunMetrics(
    [property: JsonPropertyName("total")] int Total,
    [property: JsonPropertyName("ok")] int Ok,
    [property: JsonPropertyName("failed")] int Failed,
    [property: JsonPropertyName("cancelled")] int Cancelled,
    [property: JsonPropertyName("bytes")] long Bytes,
    [property: JsonPropertyName("errors")] Dictionary<string, int> Errors,
    [property: JsonPropertyName("assets")] int Assets,
    [property: JsonPropertyName("pages")] int Pages,
    [property: JsonPropertyName("pageAvg")] int? PageAvg,
    [property: JsonPropertyName("p50")] int? P50,
    [property: JsonPropertyName("p95")] int? P95,
    [property: JsonPropertyName("p99")] int? P99,
    [property: JsonPropertyName("avg")] int? Avg,
    [property: JsonPropertyName("rps")] double Rps,
    [property: JsonPropertyName("pass")] bool? Pass);

public sealed record RunReport(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("actor")] string Actor,
    [property: JsonPropertyName("state")] string State,
    [property: JsonPropertyName("started")] string Started,
    [property: JsonPropertyName("config")] RunConfig Config,
    [property: JsonPropertyName("elapsed")] int Elapsed,
    [property: JsonPropertyName("metrics")] RunMetrics Metrics,
    [property: JsonPropertyName("pending")] int Pending,
    [property: JsonPropertyName("reason")] string Reason,
    [property: JsonPropertyName("users")] int Users,
    [property: JsonPropertyName("samples")] List<SampleRecord> Samples);

public static class MetricsCalculator
{
    public static RunMetrics Summarize(IReadOnlyList<SampleRecord> samples, int elapsedMs, RunConfig config)
    {
        var completed = samples.Where(s => !Equals(s.Status, "cancelled")).ToList();
        var total = completed.Count;
        var times = completed.Select(s => s.Ms).OrderBy(x => x).ToList();
        int? Rank(double p) => total > 0 ? times[(int)Math.Ceiling(total * p) - 1] : null;

        var errors = new Dictionary<string, int>
        {
            ["3xx"] = 0,
            ["4xx"] = 0,
            ["5xx"] = 0,
            ["timeout"] = 0,
            ["network"] = 0,
            ["oversize"] = 0
        };

        long bytes = 0;
        int ok = 0, assets = 0, pages = 0;
        long pageTime = 0;

        foreach (var s in completed)
        {
            bytes += s.Bytes;
            if (s.Asset) assets++;
            if (s.PageMs.HasValue)
            {
                pages++;
                pageTime += s.PageMs.Value;
            }

            if (TryGetHttpStatus(s.Status, out var code))
            {
                if (code is >= 200 and < 300) ok++;
                else
                {
                    var key = (code / 100) + "xx";
                    errors[key] = errors.GetValueOrDefault(key) + 1;
                }
            }
            else if (s.Status is string statusStr)
            {
                errors[statusStr] = errors.GetValueOrDefault(statusStr) + 1;
            }
        }

        var failed = total - ok;
        var p95 = Rank(0.95);
        bool? pass = total > 0 && p95.HasValue
            ? p95.Value <= config.Budget && failed * 100 <= config.Tolerance * total
            : null;

        return new RunMetrics(
            Total: total,
            Ok: ok,
            Failed: failed,
            Cancelled: samples.Count - total,
            Bytes: bytes,
            Errors: errors,
            Assets: assets,
            Pages: pages,
            PageAvg: pages > 0 ? (int)Math.Round((double)pageTime / pages) : null,
            P50: Rank(0.50),
            P95: p95,
            P99: Rank(0.99),
            Avg: total > 0 ? (int)Math.Round(times.Average()) : null,
            Rps: elapsedMs > 0 ? Math.Round(total * 1000.0 / elapsedMs, 2) : 0.0,
            Pass: pass);
    }

    public static bool TryGetHttpStatus(object status, out int code)
    {
        switch (status)
        {
            case int i:
                code = i;
                return true;
            case long l:
                code = (int)l;
                return true;
            case System.Text.Json.JsonElement el when el.ValueKind == System.Text.Json.JsonValueKind.Number:
                code = el.GetInt32();
                return true;
            default:
                code = 0;
                return false;
        }
    }
}

public sealed record Identity(
    [property: JsonPropertyName("name")] string Name,
    [property: JsonPropertyName("role")] string Role,
    [property: JsonPropertyName("orgId")] string OrgId,
    [property: JsonPropertyName("tenant")] string? Tenant = null,
    [property: JsonPropertyName("sub")] string? Sub = null,
    [property: JsonPropertyName("sessionId")] string? SessionId = null,
    [property: JsonPropertyName("provider")] string Provider = "local",
    [property: JsonPropertyName("serviceIdentity")] bool ServiceIdentity = false);

public sealed record AuditRow(
    [property: JsonPropertyName("id")] long Id,
    [property: JsonPropertyName("at")] string At,
    [property: JsonPropertyName("actor")] string Actor,
    [property: JsonPropertyName("action")] string Action,
    [property: JsonPropertyName("runId")] string? RunId);

public sealed class HttpErrorException(int statusCode, string message) : Exception(message)
{
    public int StatusCode { get; } = statusCode;
}
