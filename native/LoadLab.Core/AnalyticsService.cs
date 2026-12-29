using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace LoadLab.Core;

public static partial class AnalyticsService
{
    [GeneratedRegex(@"^#[0-9a-fA-F]{6}$")]
    private static partial Regex HexColorRegex();

    private static readonly (string Id, string Label, int Max)[] Buckets =
    [
        ("0-50", "0–50 ms", 50),
        ("50-100", "50–100 ms", 100),
        ("100-250", "100–250 ms", 250),
        ("250-500", "250–500 ms", 500),
        ("500-1000", "500–1000 ms", 1000),
        ("1000+", ">1000 ms", int.MaxValue)
    ];

    public static (string Code, string Label, string Warning) ClassifyProvenance(JsonElement run)
    {
        var target = run.TryGetProperty("config", out var cfg) && cfg.TryGetProperty("target", out var t)
            ? t.GetString()
            : "store";
        return target == "app"
            ? ("opted_in_local_app", "Measured · local opted-in app", "Measured against an opted-in loopback HTTP application. Does not establish public-site capacity.")
            : ("synthetic_fixture", "Synthetic local fixture", "Measured against Load Lab’s built-in loopback fixture. Does not reflect production infrastructure.");
    }

    public static List<Dictionary<string, object?>> LatencyHistogram(IEnumerable<JsonElement> samples)
    {
        var counts = new int[Buckets.Length];
        var total = 0;
        foreach (var s in samples)
        {
            if (s.TryGetProperty("status", out var st) && st.ValueKind == JsonValueKind.String && st.GetString() == "cancelled")
                continue;
            if (!s.TryGetProperty("ms", out var msEl) || msEl.ValueKind != JsonValueKind.Number) continue;
            var ms = msEl.GetDouble();
            var idx = ms <= 50 ? 0 : ms <= 100 ? 1 : ms <= 250 ? 2 : ms <= 500 ? 3 : ms <= 1000 ? 4 : 5;
            counts[idx]++;
            total++;
        }

        return Buckets.Select((b, i) => new Dictionary<string, object?>
        {
            ["id"] = b.Id,
            ["label"] = b.Label,
            ["count"] = counts[i],
            ["pct"] = total > 0 ? Math.Round(counts[i] * 100.0 / total, 1) : 0.0
        }).ToList();
    }

    public static List<Dictionary<string, object?>> PathBreakdown(IEnumerable<JsonElement> samples)
    {
        var map = new Dictionary<string, (int Count, int Ok, int Failed, long Bytes, List<int> Times)>();
        foreach (var s in samples)
        {
            if (s.TryGetProperty("status", out var st) && st.ValueKind == JsonValueKind.String && st.GetString() == "cancelled")
                continue;
            var path = s.TryGetProperty("path", out var p) ? p.GetString() ?? "/" : "/";
            if (!map.TryGetValue(path, out var entry))
                entry = (0, 0, 0, 0L, new List<int>());
            entry.Count++;
            if (s.TryGetProperty("bytes", out var b) && b.ValueKind == JsonValueKind.Number) entry.Bytes += b.GetInt64();
            if (s.TryGetProperty("ms", out var ms) && ms.ValueKind == JsonValueKind.Number) entry.Times.Add(ms.GetInt32());
            if (s.TryGetProperty("status", out var sc) && sc.ValueKind == JsonValueKind.Number && sc.GetInt32() is >= 200 and < 300)
                entry.Ok++;
            else
                entry.Failed++;
            map[path] = entry;
        }

        return map
            .Select(kv =>
            {
                var times = kv.Value.Times.OrderBy(x => x).ToList();
                int? avg = times.Count > 0 ? (int)Math.Round(times.Average()) : null;
                int? p95 = times.Count > 0 ? times[(int)Math.Ceiling(times.Count * 0.95) - 1] : null;
                return new Dictionary<string, object?>
                {
                    ["path"] = kv.Key,
                    ["count"] = kv.Value.Count,
                    ["ok"] = kv.Value.Ok,
                    ["failed"] = kv.Value.Failed,
                    ["bytes"] = kv.Value.Bytes,
                    ["avg"] = avg,
                    ["p95"] = p95
                };
            })
            .OrderByDescending(x => (int)x["count"]!)
            .ToList();
    }

    private static double? GetNullableDouble(JsonElement el, string prop)
    {
        if (!el.TryGetProperty(prop, out var v)) return null;
        return v.ValueKind == JsonValueKind.Number ? v.GetDouble() : null;
    }

    private static Dictionary<string, object?> Delta(double? b, double? c)
    {
        if (!b.HasValue || !c.HasValue)
            return new() { ["baseline"] = b, ["candidate"] = c, ["delta"] = null, ["pct"] = null };
        var delta = Math.Round(c.Value - b.Value, 3);
        double? pct = b.Value != 0 ? Math.Round((c.Value - b.Value) * 100.0 / Math.Abs(b.Value), 1) : (c.Value == 0 ? 0.0 : null);
        return new() { ["baseline"] = b.Value, ["candidate"] = c.Value, ["delta"] = delta, ["pct"] = pct };
    }

    public static Dictionary<string, object?> CompareRuns(JsonElement baseline, JsonElement candidate)
    {
        var bm = baseline.GetProperty("metrics");
        var cm = candidate.GetProperty("metrics");

        double? Avail(JsonElement m)
        {
            var tot = GetNullableDouble(m, "total") ?? 0;
            if (tot <= 0) return null;
            return Math.Round((GetNullableDouble(m, "ok") ?? 0) * 100.0 / tot, 3);
        }
        double? ErrRate(JsonElement m)
        {
            var tot = GetNullableDouble(m, "total") ?? 0;
            if (tot <= 0) return null;
            return Math.Round((GetNullableDouble(m, "failed") ?? 0) * 100.0 / tot, 2);
        }

        var metrics = new Dictionary<string, object?>
        {
            ["p50"] = Delta(GetNullableDouble(bm, "p50"), GetNullableDouble(cm, "p50")),
            ["p95"] = Delta(GetNullableDouble(bm, "p95"), GetNullableDouble(cm, "p95")),
            ["p99"] = Delta(GetNullableDouble(bm, "p99"), GetNullableDouble(cm, "p99")),
            ["avg"] = Delta(GetNullableDouble(bm, "avg"), GetNullableDouble(cm, "avg")),
            ["rps"] = Delta(GetNullableDouble(bm, "rps"), GetNullableDouble(cm, "rps")),
            ["errorRatePct"] = Delta(ErrRate(bm), ErrRate(cm)),
            ["availabilityPct"] = Delta(Avail(bm), Avail(cm)),
            ["bytes"] = Delta(GetNullableDouble(bm, "bytes"), GetNullableDouble(cm, "bytes")),
            ["cancelled"] = Delta(GetNullableDouble(bm, "cancelled"), GetNullableDouble(cm, "cancelled"))
        };

        var reasons = new List<string>();
        var severity = 0; // -1 improved, 0 stable, 1 warning, 2 regression
        var p95d = (Dictionary<string, object?>)metrics["p95"]!;
        if (p95d["pct"] is double p95Pct)
        {
            if (p95Pct >= 20)
            {
                severity = Math.Max(severity, 2);
                reasons.Add($"P95 latency increased by {p95Pct}% ({p95d["baseline"]} ms → {p95d["candidate"]} ms).");
            }
            else if (p95Pct >= 10)
            {
                severity = Math.Max(severity, 1);
                reasons.Add($"P95 latency rose by {p95Pct}% ({p95d["baseline"]} ms → {p95d["candidate"]} ms).");
            }
            else if (p95Pct <= -10)
            {
                if (severity == 0) severity = -1;
                reasons.Add($"P95 latency improved by {Math.Abs(p95Pct)}% ({p95d["baseline"]} ms → {p95d["candidate"]} ms).");
            }
        }

        var erd = (Dictionary<string, object?>)metrics["errorRatePct"]!;
        if (erd["delta"] is double errDelta)
        {
            if (errDelta >= 2)
            {
                severity = Math.Max(severity, 2);
                reasons.Add($"Error rate increased by {errDelta} percentage points.");
            }
            else if (errDelta >= 1)
            {
                severity = Math.Max(severity, 1);
                reasons.Add($"Error rate rose by {errDelta} percentage points.");
            }
            else if (errDelta <= -1)
            {
                if (severity == 0) severity = -1;
                reasons.Add($"Error rate improved by {Math.Abs(errDelta)} percentage points.");
            }
        }

        bool? bPass = bm.TryGetProperty("pass", out var bp) && bp.ValueKind is JsonValueKind.True or JsonValueKind.False ? bp.GetBoolean() : null;
        bool? cPass = cm.TryGetProperty("pass", out var cp) && cp.ValueKind is JsonValueKind.True or JsonValueKind.False ? cp.GetBoolean() : null;
        if (cPass == false && bPass == true)
        {
            severity = 2;
            reasons.Add("Candidate failed configured pass criteria while baseline passed.");
        }

        var verdict = severity switch { 2 => "regression", 1 => "warning", -1 => "improved", _ => "stable" };
        if (reasons.Count == 0) reasons.Add("Latency and error metrics remained within configured tolerances.");

        var baseSamples = baseline.TryGetProperty("samples", out var bs) ? bs.EnumerateArray().ToList() : [];
        var candSamples = candidate.TryGetProperty("samples", out var cs) ? cs.EnumerateArray().ToList() : [];

        return new Dictionary<string, object?>
        {
            ["baselineId"] = baseline.GetProperty("id").GetString(),
            ["candidateId"] = candidate.GetProperty("id").GetString(),
            ["verdict"] = verdict,
            ["metrics"] = metrics,
            ["reasons"] = reasons,
            ["baselineHistogram"] = LatencyHistogram(baseSamples),
            ["candidateHistogram"] = LatencyHistogram(candSamples)
        };
    }

    public static List<Dictionary<string, object?>> ParseTelemetry(JsonElement data, string format)
    {
        var rawRows = new List<Dictionary<string, string?>>();
        if (format == "csv")
        {
            var text = data.ValueKind == JsonValueKind.String ? data.GetString() ?? "" : "";
            var lines = text.Trim().Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries);
            if (lines.Length < 2) throw new ArgumentException("Telemetry CSV must contain a header and at least one row.");
            var headers = lines[0].Split(',').Select(h => h.Trim()).ToArray();
            foreach (var line in lines.Skip(1))
            {
                var cols = line.Split(',').Select(c => c.Trim()).ToArray();
                var d = new Dictionary<string, string?>();
                for (var i = 0; i < headers.Length; i++) d[headers[i]] = i < cols.Length ? cols[i] : null;
                rawRows.Add(d);
            }
        }
        else
        {
            JsonElement arr;
            if (data.ValueKind == JsonValueKind.String)
            {
                using var doc = JsonDocument.Parse(data.GetString() ?? "[]");
                arr = doc.RootElement.Clone();
            }
            else arr = data;

            if (arr.ValueKind == JsonValueKind.Object && arr.TryGetProperty("samples", out var s)) arr = s;
            if (arr.ValueKind != JsonValueKind.Array) throw new ArgumentException("Telemetry must provide 1-500 sample records.");
            foreach (var el in arr.EnumerateArray())
            {
                var d = new Dictionary<string, string?>();
                foreach (var prop in el.EnumerateObject()) d[prop.Name] = prop.Value.ToString();
                rawRows.Add(d);
            }
        }

        if (rawRows.Count is 0 or > 500) throw new ArgumentException("Telemetry must provide 1-500 sample records.");

        static double? Clamp(Dictionary<string, string?> r, string k1, string k2, double max)
        {
            var raw = r.GetValueOrDefault(k1) ?? r.GetValueOrDefault(k2);
            if (!double.TryParse(raw, System.Globalization.CultureInfo.InvariantCulture, out var n) || !double.IsFinite(n) || n < 0 || n > max)
                return null;
            return Math.Round(n, 2);
        }

        var result = new List<Dictionary<string, object?>>();
        for (var i = 0; i < rawRows.Count; i++)
        {
            var r = rawRows[i];
            var tsRaw = r.GetValueOrDefault("timestamp") ?? r.GetValueOrDefault("at") ?? r.GetValueOrDefault("time");
            if (!DateTimeOffset.TryParse(tsRaw, out var ts))
                throw new ArgumentException($"Invalid timestamp at telemetry row {i + 1}.");
            result.Add(new Dictionary<string, object?>
            {
                ["timestamp"] = ts.UtcDateTime.ToString("O"),
                ["cpuPct"] = Clamp(r, "cpuPct", "cpu", 100),
                ["memoryPct"] = Clamp(r, "memoryPct", "memory", 100),
                ["eventLoopMs"] = Clamp(r, "eventLoopMs", "eventLoop", 60000),
                ["dbLatencyMs"] = Clamp(r, "dbLatencyMs", "dbLatency", 60000),
                ["errorRatePct"] = Clamp(r, "errorRatePct", "errorRate", 100)
            });
        }
        return result.OrderBy(x => (string)x["timestamp"]!).ToList();
    }

    public static Dictionary<string, object?> CorrelateTelemetry(JsonElement? run, List<Dictionary<string, object?>> samples)
    {
        double? MaxOf(string key)
        {
            var vals = samples.Select(s => s[key]).OfType<double>().ToList();
            return vals.Count > 0 ? vals.Max() : null;
        }
        double? AvgOf(string key)
        {
            var vals = samples.Select(s => s[key]).OfType<double>().ToList();
            return vals.Count > 0 ? Math.Round(vals.Average(), 2) : null;
        }

        var maxCpu = MaxOf("cpuPct");
        var maxDb = MaxOf("dbLatencyMs");
        var maxLoop = MaxOf("eventLoopMs");
        var findings = new List<string>();
        var p95 = run.HasValue && run.Value.TryGetProperty("metrics", out var m) ? GetNullableDouble(m, "p95") : null;
        if (maxCpu >= 80 && p95 > 200) findings.Add("Elevated server CPU coincided with high P95 response latency.");
        if (maxDb >= 100) findings.Add($"Database latency peaked at {maxDb} ms.");
        if (maxLoop >= 50) findings.Add($"Event-loop delay peaked at {maxLoop} ms.");
        if (findings.Count == 0) findings.Add("No acute resource saturation detected in imported server telemetry.");

        return new Dictionary<string, object?>
        {
            ["count"] = samples.Count,
            ["avgCpuPct"] = AvgOf("cpuPct"),
            ["maxCpuPct"] = maxCpu,
            ["avgMemoryPct"] = AvgOf("memoryPct"),
            ["maxMemoryPct"] = MaxOf("memoryPct"),
            ["maxEventLoopMs"] = maxLoop,
            ["maxDbLatencyMs"] = maxDb,
            ["maxErrorRatePct"] = MaxOf("errorRatePct"),
            ["findings"] = findings
        };
    }

    public static string RenderExecutiveReport(JsonElement run, Dictionary<string, object?>? meta, Dictionary<string, object?>? branding)
    {
        static string Esc(object? v) => WebUtility.HtmlEncode(v?.ToString() ?? "");

        var (_, provLabel, provWarn) = ClassifyProvenance(run);
        var m = run.GetProperty("metrics");
        var cfg = run.GetProperty("config");
        var samples = run.TryGetProperty("samples", out var sEl) ? sEl.EnumerateArray().ToList() : [];
        var hist = LatencyHistogram(samples);
        var paths = PathBreakdown(samples);
        var maxBucket = Math.Max(1, hist.Max(b => (int)b["count"]!));

        var brandName = branding?.GetValueOrDefault("displayName") as string;
        if (string.IsNullOrWhiteSpace(brandName)) brandName = "Beyond Cloud Technology · Load Lab (Native .NET 11)";
        var accent = branding?.GetValueOrDefault("primaryColor") as string;
        if (string.IsNullOrEmpty(accent) || !HexColorRegex().IsMatch(accent)) accent = "#006c56";
        var footerNote = branding?.GetValueOrDefault("footerNote") as string;
        if (string.IsNullOrWhiteSpace(footerNote)) footerNote = $"Generated locally by Load Lab Native v{LoadLabVersion.Current}. Do not cite synthetic fixture runs as production capacity.";

        var total = GetNullableDouble(m, "total") ?? 0;
        var ok = GetNullableDouble(m, "ok") ?? 0;
        var failed = GetNullableDouble(m, "failed") ?? 0;
        var avail = total > 0 ? $"{Math.Round(ok * 100.0 / total, 3)}%" : "—";
        bool? pass = m.TryGetProperty("pass", out var passEl) && passEl.ValueKind is JsonValueKind.True or JsonValueKind.False ? passEl.GetBoolean() : null;
        var badgeText = pass.HasValue ? (pass.Value ? "Passed" : "Failed") : run.GetProperty("state").GetString();
        var badgeClass = pass == false ? "badge fail" : "badge";

        var sb = new StringBuilder();
        sb.Append($$"""
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Load Lab Executive Report — {{Esc(run.GetProperty("id").GetString())}}</title>
<style>
  :root { --accent: {{accent}}; --ink: #152527; --muted: #526468; --line: #d6dfe0; --bg: #f4f6f7; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.5 'Segoe UI', system-ui, sans-serif; color: var(--ink); background: var(--bg); padding: 28px; }
  .sheet { max-width: 960px; margin: auto; background: #fff; border: 1px solid var(--line); border-radius: 14px; padding: 32px; }
  .head { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid var(--accent); padding-bottom: 16px; gap: 16px; }
  .brand { color: var(--accent); font-weight: 700; text-transform: uppercase; letter-spacing: 1px; font-size: 12px; }
  h1 { margin: 4px 0; font-size: 26px; }
  h2 { margin: 26px 0 10px; font-size: 16px; border-bottom: 1px solid var(--line); padding-bottom: 6px; }
  .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; background: #e4f7ee; color: #005b48; }
  .badge.fail { background: #fdeaea; color: #9c2b25; }
  .notice { margin-top: 14px; padding: 10px 14px; border-left: 4px solid var(--accent); background: #f2f8f6; font-size: 13px; color: var(--muted); }
  .kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-top: 18px; }
  .kpi { border: 1px solid var(--line); border-radius: 10px; padding: 12px; }
  .kpi span { display: block; font-size: 12px; color: var(--muted); }
  .kpi strong { display: block; font-size: 22px; margin-top: 2px; font-variant-numeric: tabular-nums; }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; font-size: 13px; font-variant-numeric: tabular-nums; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--line); }
  th { background: #f7f9f9; font-weight: 600; }
  .bar-row { display: grid; grid-template-columns: 95px 1fr 78px; align-items: center; gap: 10px; margin: 6px 0; font-size: 13px; }
  .bar-track { background: #edf2f2; height: 14px; border-radius: 4px; overflow: hidden; }
  .bar-fill { background: var(--accent); height: 100%; }
  footer { margin-top: 28px; padding-top: 12px; border-top: 1px solid var(--line); font-size: 12px; color: var(--muted); }
  @media print { body { background: #fff; padding: 0; } .sheet { border: 0; padding: 0; } }
</style>
</head>
<body>
<div class="sheet">
  <div class="head">
    <div>
      <div class="brand">{{Esc(brandName)}}</div>
      <h1>Performance Test Executive Report</h1>
      <div>Run <code>{{Esc(run.GetProperty("id").GetString())}}</code> · Started {{Esc(run.GetProperty("started").GetString())}} · Actor {{Esc(run.GetProperty("actor").GetString())}}</div>
""");
        var releaseTag = meta?.GetValueOrDefault("releaseTag") as string;
        if (!string.IsNullOrEmpty(releaseTag))
        {
            var baseline = meta?.GetValueOrDefault("isBaseline") is true ? " (Baseline)" : "";
            sb.AppendLine($"      <div>Release tag: <strong>{Esc(releaseTag)}</strong>{baseline}</div>");
        }
        sb.Append($$"""
    </div>
    <div style="text-align:right">
      <span class="{{badgeClass}}">{{Esc(badgeText)}}</span>
      <div style="margin-top:6px;font-size:12px;color:var(--muted)">{{Esc(provLabel)}}</div>
    </div>
  </div>
  <div class="notice"><strong>Provenance:</strong> {{Esc(provWarn)}}</div>
""");
        var notes = meta?.GetValueOrDefault("notes") as string;
        if (!string.IsNullOrEmpty(notes)) sb.AppendLine($"  <p><strong>Notes:</strong> {Esc(notes)}</p>");

        sb.Append($$"""
  <div class="kpis">
    <div class="kpi"><span>Completed requests</span><strong>{{(int)total}}</strong></div>
    <div class="kpi"><span>P95 / P99 latency</span><strong>{{Esc(GetNullableDouble(m, "p95")?.ToString() ?? "—")}} / {{Esc(GetNullableDouble(m, "p99")?.ToString() ?? "—")}} ms</strong></div>
    <div class="kpi"><span>Availability</span><strong>{{Esc(avail)}}</strong></div>
    <div class="kpi"><span>Avg. throughput</span><strong>{{Esc(GetNullableDouble(m, "rps") ?? 0)}} req/s</strong></div>
  </div>
  <h2>Scenario &amp; Thresholds</h2>
  <table><tbody>
    <tr><th>Target</th><td>{{Esc(cfg.GetProperty("target").GetString())}}</td><th>Pattern</th><td>{{Esc(cfg.GetProperty("pattern").GetString())}}</td></tr>
    <tr><th>Virtual users</th><td>{{cfg.GetProperty("users").GetInt32()}}</td><th>Duration</th><td>{{cfg.GetProperty("duration").GetInt32()}} s</td></tr>
    <tr><th>P95 budget</th><td>{{cfg.GetProperty("budget").GetInt32()}} ms</td><th>Error tolerance</th><td>{{cfg.GetProperty("tolerance").GetInt32()}}%</td></tr>
    <tr><th>Cancelled (excluded)</th><td>{{(int)(GetNullableDouble(m, "cancelled") ?? 0)}}</td><th>Failed requests</th><td>{{(int)failed}}</td></tr>
  </tbody></table>
  <h2>Response Time Distribution</h2>
""");
        foreach (var b in hist)
        {
            var count = (int)b["count"]!;
            var width = (int)Math.Round(count * 100.0 / maxBucket);
            sb.AppendLine($"  <div class=\"bar-row\"><span>{Esc(b["label"])}</span><div class=\"bar-track\"><div class=\"bar-fill\" style=\"width:{width}%\"></div></div><span>{count} ({b["pct"]}%)</span></div>");
        }
        sb.AppendLine("  <h2>Endpoint Breakdown</h2>");
        sb.AppendLine("  <table><thead><tr><th>Path</th><th>Count</th><th>OK</th><th>Failed</th><th>Avg (ms)</th><th>P95 (ms)</th><th>Bytes</th></tr></thead><tbody>");
        if (paths.Count == 0)
            sb.AppendLine("    <tr><td colspan=\"7\">No completed samples.</td></tr>");
        else
            foreach (var p in paths)
                sb.AppendLine($"    <tr><td><code>{Esc(p["path"])}</code></td><td>{p["count"]}</td><td>{p["ok"]}</td><td>{p["failed"]}</td><td>{Esc(p["avg"] ?? "—")}</td><td>{Esc(p["p95"] ?? "—")}</td><td>{p["bytes"]}</td></tr>");
        sb.AppendLine("  </tbody></table>");
        sb.AppendLine($"  <footer>{Esc(footerNote)}</footer>\n</div>\n</body>\n</html>");
        return sb.ToString();
    }
}
