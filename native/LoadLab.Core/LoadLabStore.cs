using System.Text.Json;
using Microsoft.Data.Sqlite;

namespace LoadLab.Core;

public sealed class LoadLabStore : IDisposable
{
    private readonly SqliteConnection _conn;
    private readonly AuthService? _auth;
    private readonly Action<string>? _auditSink;
    private readonly object _lock = new();
    private readonly int _reportRetention;
    private readonly int _auditRetention;
    private bool _failed;
    private long _lastAuditId;

    public bool IsHealthy { get { lock (_lock) return !_failed; } }
    public string DefaultOrgId { get; }
    public int ReportRetention => _reportRetention;
    public int AuditRetention => _auditRetention;

    private static readonly string[] SealedEnterpriseTables =
    [
        "organizations", "projects", "memberships", "report_meta",
        "sessions", "telemetry_imports", "report_schedules"
    ];

    public LoadLabStore(string dbPath, AuthService? auth = null, int reportRetention = 20, int auditRetention = 10000, string? auditLogFile = null)
    {
        _auth = auth;
        _reportRetention = Math.Clamp(reportRetention, 5, 500);
        _auditRetention = Math.Clamp(auditRetention, 100, 100000);
        DefaultOrgId = auth?.DefaultOrgId ?? Tenancy.DefaultOrgId;

        if (!string.IsNullOrEmpty(auditLogFile))
        {
            var path = Path.GetFullPath(auditLogFile);
            _auditSink = line => File.AppendAllText(path, line + "\n");
        }

        var connStr = new SqliteConnectionStringBuilder
        {
            DataSource = dbPath,
            Mode = dbPath == ":memory:" ? SqliteOpenMode.Memory : SqliteOpenMode.ReadWriteCreate,
            Pooling = false
        }.ToString();

        _conn = new SqliteConnection(connStr);
        _conn.Open();

        try
        {
            Exec("PRAGMA busy_timeout = 10000;");
            if (dbPath != ":memory:")
            {
                Exec("PRAGMA journal_mode = WAL;");
                Exec("PRAGMA synchronous = NORMAL;");
            }

            ApplyMigrations();
            InitializeIntegrityAndStartup();
        }
        catch
        {
            _conn.Dispose();
            throw;
        }
    }

    private void Exec(string sql)
    {
        using var cmd = _conn.CreateCommand();
        cmd.CommandText = sql;
        cmd.ExecuteNonQuery();
    }

    private void ApplyMigrations()
    {
        Exec("""
            CREATE TABLE IF NOT EXISTS schema_migrations (
              version INTEGER PRIMARY KEY,
              name TEXT NOT NULL,
              appliedAt TEXT NOT NULL
            );
            """);

        var applied = new HashSet<int>();
        using (var cmd = _conn.CreateCommand())
        {
            cmd.CommandText = "SELECT version FROM schema_migrations";
            using var r = cmd.ExecuteReader();
            while (r.Read()) applied.Add(r.GetInt32(0));
        }

        var migrations = new (int Version, string Name, string Sql)[]
        {
            (1, "baseline-v2.2.0", """
                CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, runId TEXT);
                CREATE TABLE IF NOT EXISTS reports (seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, body TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS active (id TEXT PRIMARY KEY, actor TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS domains (host TEXT PRIMARY KEY, body TEXT NOT NULL);
                """),
            (2, "enterprise-multitenancy-reporting-sessions-v2.3.0", """
                CREATE TABLE IF NOT EXISTS organizations (
                  id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
                  customerRef TEXT NOT NULL DEFAULT '', retentionCount INTEGER NOT NULL DEFAULT 20,
                  retentionDays INTEGER NOT NULL DEFAULT 90, brandingJson TEXT NOT NULL DEFAULT '{}', createdAt TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS projects (
                  id TEXT PRIMARY KEY, orgId TEXT NOT NULL, slug TEXT NOT NULL, name TEXT NOT NULL,
                  description TEXT NOT NULL DEFAULT '', sloJson TEXT NOT NULL DEFAULT '{}', createdAt TEXT NOT NULL,
                  UNIQUE(orgId, slug)
                );
                CREATE TABLE IF NOT EXISTS memberships (
                  id TEXT PRIMARY KEY, orgId TEXT NOT NULL, projectId TEXT, actor TEXT NOT NULL, role TEXT NOT NULL, createdAt TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS report_meta (
                  reportId TEXT PRIMARY KEY, orgId TEXT NOT NULL, projectId TEXT NOT NULL,
                  releaseTag TEXT NOT NULL DEFAULT '', tagsJson TEXT NOT NULL DEFAULT '[]',
                  notes TEXT NOT NULL DEFAULT '', isBaseline INTEGER NOT NULL DEFAULT 0,
                  provenance TEXT NOT NULL DEFAULT 'synthetic_fixture', createdAt TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS sessions (
                  id TEXT PRIMARY KEY, tokenHash TEXT UNIQUE NOT NULL, orgId TEXT NOT NULL, actor TEXT NOT NULL,
                  sub TEXT NOT NULL, role TEXT NOT NULL, provider TEXT NOT NULL, createdAt TEXT NOT NULL,
                  expiresAt INTEGER NOT NULL, revokedAt INTEGER
                );
                CREATE TABLE IF NOT EXISTS telemetry_imports (
                  id TEXT PRIMARY KEY, orgId TEXT NOT NULL, projectId TEXT NOT NULL, runId TEXT,
                  source TEXT NOT NULL, importedAt TEXT NOT NULL, samplesJson TEXT NOT NULL, summaryJson TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS report_schedules (
                  id TEXT PRIMARY KEY, orgId TEXT NOT NULL, projectId TEXT NOT NULL, name TEXT NOT NULL,
                  cadence TEXT NOT NULL, format TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
                  lastRunAt TEXT, nextRunAt TEXT, createdBy TEXT NOT NULL, createdAt TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_projects_org ON projects(orgId);
                CREATE INDEX IF NOT EXISTS idx_memberships_org_actor ON memberships(orgId, actor);
                CREATE INDEX IF NOT EXISTS idx_report_meta_org_proj ON report_meta(orgId, projectId, createdAt);
                CREATE INDEX IF NOT EXISTS idx_sessions_actor_exp ON sessions(actor, expiresAt);
                CREATE INDEX IF NOT EXISTS idx_telemetry_org_run ON telemetry_imports(orgId, runId);
                CREATE INDEX IF NOT EXISTS idx_audit_action_at ON audit(action, at);
                """)
        };

        foreach (var (ver, name, sql) in migrations)
        {
            if (applied.Contains(ver)) continue;
            using var tx = _conn.BeginTransaction();
            using (var migCmd = _conn.CreateCommand())
            {
                migCmd.Transaction = tx;
                migCmd.CommandText = sql;
                migCmd.ExecuteNonQuery();
            }
            using var ins = _conn.CreateCommand();
            ins.Transaction = tx;
            ins.CommandText = "INSERT INTO schema_migrations(version,name,appliedAt) VALUES ($v,$n,$a)";
            ins.Parameters.AddWithValue("$v", ver);
            ins.Parameters.AddWithValue("$n", name);
            ins.Parameters.AddWithValue("$a", DateTime.UtcNow.ToString("O"));
            ins.ExecuteNonQuery();
            tx.Commit();
        }
    }

    public int SchemaVersion()
    {
        lock (_lock)
        {
            using var cmd = _conn.CreateCommand();
            cmd.CommandText = "SELECT MAX(version) FROM schema_migrations";
            var val = cmd.ExecuteScalar();
            return val is long l ? (int)l : 0;
        }
    }

    private string ComputeCanonicalState(SqliteTransaction? tx = null)
    {
        var tables = new[] { "audit", "domains", "reports", "active" }.Concat(SealedEnterpriseTables);
        var dump = new Dictionary<string, List<Dictionary<string, object?>>>();
        foreach (var table in tables)
        {
            using var cmd = _conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = table switch
            {
                "audit" => "SELECT * FROM audit ORDER BY id",
                "domains" => "SELECT * FROM domains ORDER BY host",
                "reports" => "SELECT * FROM reports ORDER BY seq",
                "active" => "SELECT * FROM active ORDER BY id",
                _ => $"SELECT * FROM {table}"
            };
            var rows = new List<Dictionary<string, object?>>();
            using var r = cmd.ExecuteReader();
            while (r.Read())
            {
                var row = new Dictionary<string, object?>();
                for (var i = 0; i < r.FieldCount; i++)
                    row[r.GetName(i)] = r.IsDBNull(i) ? null : r.GetValue(i);
                rows.Add(row);
            }
            dump[table] = rows;
        }
        return JsonSerializer.Serialize(dump);
    }

    private void InitializeIntegrityAndStartup()
    {
        var binding = _auth?.Binding ?? "local";
        Exec("CREATE TABLE IF NOT EXISTS workspace (slot INTEGER PRIMARY KEY CHECK(slot=1), binding TEXT NOT NULL, mac TEXT);");

        string? storedBinding = null;
        string? storedMac = null;
        using (var cmd = _conn.CreateCommand())
        {
            cmd.CommandText = "SELECT binding, mac FROM workspace WHERE slot=1";
            using var r = cmd.ExecuteReader();
            if (r.Read())
            {
                storedBinding = r.GetString(0);
                storedMac = r.IsDBNull(1) ? null : r.GetString(1);
            }
        }

        if (storedBinding is not null)
        {
            if (storedBinding != binding)
                throw new InvalidOperationException("Database belongs to a different tenant or identity policy.");
            if (_auth?.IsCorporate == true)
            {
                var expected = _auth.Seal(ComputeCanonicalState());
                if (storedMac != expected)
                    throw new InvalidOperationException("Stored workspace integrity check failed.");
            }
        }
        else
        {
            using var cmd = _conn.CreateCommand();
            cmd.CommandText = "INSERT INTO workspace(slot,binding,mac) VALUES (1,$b,$m)";
            cmd.Parameters.AddWithValue("$b", binding);
            cmd.Parameters.AddWithValue("$m", _auth?.IsCorporate == true ? (object)_auth.Seal(ComputeCanonicalState()) : DBNull.Value);
            cmd.ExecuteNonQuery();
        }

        using (var maxCmd = _conn.CreateCommand())
        {
            maxCmd.CommandText = "SELECT COALESCE(MAX(id), 0) FROM audit";
            _lastAuditId = Convert.ToInt64(maxCmd.ExecuteScalar());
        }

        Transaction(tx =>
        {
            var interrupted = new List<(string Id, string Actor)>();
            using (var sel = _conn.CreateCommand())
            {
                sel.Transaction = tx;
                sel.CommandText = "SELECT id, actor FROM active";
                using var r = sel.ExecuteReader();
                while (r.Read()) interrupted.Add((r.GetString(0), r.GetString(1)));
            }
            foreach (var (id, actor) in interrupted) InsertAudit(tx, actor, "interrupted", id);
            using (var del = _conn.CreateCommand())
            {
                del.Transaction = tx;
                del.CommandText = "DELETE FROM active";
                del.ExecuteNonQuery();
            }

            var now = DateTime.UtcNow.ToString("O");
            var orgSlug = new string(DefaultOrgId.ToLowerInvariant().Select(c => char.IsAsciiLetterOrDigit(c) || c == '-' ? c : '-').ToArray());
            if (string.IsNullOrEmpty(orgSlug)) orgSlug = "default";
            using (var insOrg = _conn.CreateCommand())
            {
                insOrg.Transaction = tx;
                insOrg.CommandText = """
                    INSERT OR IGNORE INTO organizations(id,slug,name,customerRef,retentionCount,retentionDays,brandingJson,createdAt)
                    VALUES ($id,$slug,$name,'',$ret,90,'{}',$at)
                    """;
                insOrg.Parameters.AddWithValue("$id", DefaultOrgId);
                insOrg.Parameters.AddWithValue("$slug", orgSlug);
                insOrg.Parameters.AddWithValue("$name", DefaultOrgId == "default" ? "Default Organisation" : DefaultOrgId);
                insOrg.Parameters.AddWithValue("$ret", _reportRetention);
                insOrg.Parameters.AddWithValue("$at", now);
                insOrg.ExecuteNonQuery();
            }
            using (var insProj = _conn.CreateCommand())
            {
                insProj.Transaction = tx;
                insProj.CommandText = """
                    INSERT OR IGNORE INTO projects(id,orgId,slug,name,description,sloJson,createdAt)
                    VALUES ($id,$org,'default','Default Workspace','Primary performance testing workspace',$slo,$at)
                    """;
                insProj.Parameters.AddWithValue("$id", Tenancy.DefaultProjectId);
                insProj.Parameters.AddWithValue("$org", DefaultOrgId);
                insProj.Parameters.AddWithValue("$slo", JsonSerializer.Serialize(new { p95Ms = 500, errorRatePct = 1, availabilityPct = 99 }));
                insProj.Parameters.AddWithValue("$at", now);
                insProj.ExecuteNonQuery();
            }
            InsertAudit(tx, "system", "startup", null);
        });
    }

    private T Transaction<T>(Func<SqliteTransaction, T> action)
    {
        lock (_lock)
        {
            if (_failed) throw new InvalidOperationException("Report storage unavailable. Restart required.");
            const int maxAttempts = 5;
            for (var attempt = 1; ; attempt++)
            {
                SqliteTransaction? tx = null;
                try
                {
                    tx = _conn.BeginTransaction();
                    var result = action(tx);
                    using (var trim = _conn.CreateCommand())
                    {
                        trim.Transaction = tx;
                        trim.CommandText = "DELETE FROM audit WHERE id <= (SELECT max(id)-$max FROM audit)";
                        trim.Parameters.AddWithValue("$max", _auditRetention);
                        trim.ExecuteNonQuery();
                    }
                    if (_auth?.IsCorporate == true)
                    {
                        using var seal = _conn.CreateCommand();
                        seal.Transaction = tx;
                        seal.CommandText = "UPDATE workspace SET mac=$m WHERE slot=1";
                        seal.Parameters.AddWithValue("$m", _auth.Seal(ComputeCanonicalState(tx)));
                        seal.ExecuteNonQuery();
                    }
                    tx.Commit();
                    tx.Dispose();
                    EmitAudit();
                    return result;
                }
                catch (HttpErrorException) { try { tx?.Rollback(); } catch { } tx?.Dispose(); throw; }
                catch (ArgumentException) { try { tx?.Rollback(); } catch { } tx?.Dispose(); throw; }
                catch (SqliteException ex) when (ex.SqliteErrorCode == 19) { try { tx?.Rollback(); } catch { } tx?.Dispose(); throw new HttpErrorException(409, "Resource already exists or violates constraints."); }
                catch (SqliteException ex) when (ex.SqliteErrorCode is 5 or 6 && attempt < maxAttempts)
                {
                    try { tx?.Rollback(); } catch { }
                    tx?.Dispose();
                    Thread.Sleep(50 * attempt);
                }
                catch (Exception ex)
                {
                    try { tx?.Rollback(); } catch { }
                    tx?.Dispose();
                    _failed = true;
                    throw new InvalidOperationException("Report storage unavailable. Check the data directory before restarting.", ex);
                }
            }
        }
    }

    private void Transaction(Action<SqliteTransaction> action) => Transaction(tx => { action(tx); return true; });

    private void InsertAudit(SqliteTransaction tx, string actor, string action, string? runId)
    {
        using var cmd = _conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "INSERT INTO audit(at,actor,action,runId) VALUES ($at,$actor,$action,$runId)";
        cmd.Parameters.AddWithValue("$at", DateTime.UtcNow.ToString("O"));
        cmd.Parameters.AddWithValue("$actor", actor);
        cmd.Parameters.AddWithValue("$action", action);
        cmd.Parameters.AddWithValue("$runId", (object?)runId ?? DBNull.Value);
        cmd.ExecuteNonQuery();
    }

    private void EmitAudit()
    {
        if (_auditSink is null) return;
        using var cmd = _conn.CreateCommand();
        cmd.CommandText = "SELECT id, at, actor, action, runId FROM audit WHERE id > $last ORDER BY id";
        cmd.Parameters.AddWithValue("$last", _lastAuditId);
        using var r = cmd.ExecuteReader();
        while (r.Read())
        {
            var row = new AuditRow(r.GetInt64(0), r.GetString(1), r.GetString(2), r.GetString(3), r.IsDBNull(4) ? null : r.GetString(4));
            var json = JsonSerializer.Serialize(new { tenant = DefaultOrgId, @event = row, signature = _auth?.IsCorporate == true ? _auth.Seal(JsonSerializer.Serialize(row)) : null });
            _auditSink(json);
            _lastAuditId = row.Id;
        }
    }

    public Dictionary<string, object?> VerifyIntegrity()
    {
        lock (_lock)
        {
            long count;
            using (var c = _conn.CreateCommand()) { c.CommandText = "SELECT COUNT(*) FROM audit"; count = Convert.ToInt64(c.ExecuteScalar()); }
            var binding = _auth?.Binding ?? "local";
            using var cmd = _conn.CreateCommand();
            cmd.CommandText = "SELECT binding, mac FROM workspace WHERE slot=1";
            using var r = cmd.ExecuteReader();
            if (!r.Read() || r.GetString(0) != binding)
                return new() { ["ok"] = false, ["binding"] = binding, ["auditCount"] = count, ["reason"] = "Workspace binding mismatch." };
            var mac = r.IsDBNull(1) ? null : r.GetString(1);
            if (_auth?.IsCorporate != true)
                return new() { ["ok"] = true, ["sealed"] = false, ["binding"] = binding, ["auditCount"] = count, ["note"] = "Local mode stores plaintext SQLite without an HMAC seal." };
            var ok = mac == _auth.Seal(ComputeCanonicalState());
            return new() { ["ok"] = ok, ["sealed"] = true, ["binding"] = binding, ["auditCount"] = count, ["reason"] = ok ? null : "HMAC workspace integrity check failed." };
        }
    }

    public void Record(string actor, string action, string? runId = null) => Transaction(tx =>
    {
        InsertAudit(tx, actor, action, runId);
        if (action == "start" && runId is not null)
        {
            using var ins = _conn.CreateCommand();
            ins.Transaction = tx;
            ins.CommandText = "INSERT INTO active(id,actor) VALUES ($id,$actor)";
            ins.Parameters.AddWithValue("$id", runId);
            ins.Parameters.AddWithValue("$actor", actor);
            ins.ExecuteNonQuery();
        }
    });

    public void Finish(RunReport report, string? orgId = null, string? projectId = null) => Transaction(tx =>
    {
        var json = JsonSerializer.Serialize(report);
        using (var ins = _conn.CreateCommand())
        {
            ins.Transaction = tx;
            ins.CommandText = "INSERT INTO reports(id,body) VALUES ($id,$body)";
            ins.Parameters.AddWithValue("$id", report.Id);
            ins.Parameters.AddWithValue("$body", json);
            ins.ExecuteNonQuery();
        }
        using (var meta = _conn.CreateCommand())
        {
            meta.Transaction = tx;
            meta.CommandText = """
                INSERT OR REPLACE INTO report_meta(reportId,orgId,projectId,releaseTag,tagsJson,notes,isBaseline,provenance,createdAt)
                VALUES ($id,$org,$proj,'','[]','',0,$prov,$at)
                """;
            meta.Parameters.AddWithValue("$id", report.Id);
            meta.Parameters.AddWithValue("$org", orgId ?? DefaultOrgId);
            meta.Parameters.AddWithValue("$proj", projectId ?? Tenancy.DefaultProjectId);
            meta.Parameters.AddWithValue("$prov", report.Config.Target == "app" ? "opted_in_local_app" : "synthetic_fixture");
            meta.Parameters.AddWithValue("$at", DateTime.UtcNow.ToString("O"));
            meta.ExecuteNonQuery();
        }
        using (var trim = _conn.CreateCommand())
        {
            trim.Transaction = tx;
            trim.CommandText = "DELETE FROM reports WHERE seq <= (SELECT max(seq)-$ret FROM reports)";
            trim.Parameters.AddWithValue("$ret", _reportRetention);
            trim.ExecuteNonQuery();
        }
        using (var trimMeta = _conn.CreateCommand())
        {
            trimMeta.Transaction = tx;
            trimMeta.CommandText = "DELETE FROM report_meta WHERE reportId NOT IN (SELECT id FROM reports)";
            trimMeta.ExecuteNonQuery();
        }
        using (var del = _conn.CreateCommand())
        {
            del.Transaction = tx;
            del.CommandText = "DELETE FROM active WHERE id=$id";
            del.Parameters.AddWithValue("$id", report.Id);
            del.ExecuteNonQuery();
        }
        InsertAudit(tx, report.Actor, report.State, report.Id);
    });

    public List<JsonElement> History()
    {
        lock (_lock)
        {
            var list = new List<JsonElement>();
            using var cmd = _conn.CreateCommand();
            cmd.CommandText = "SELECT body FROM reports ORDER BY seq DESC LIMIT $lim";
            cmd.Parameters.AddWithValue("$lim", _reportRetention);
            using var r = cmd.ExecuteReader();
            while (r.Read())
            {
                using var doc = JsonDocument.Parse(r.GetString(0));
                list.Add(doc.RootElement.Clone());
            }
            return list;
        }
    }

    public List<AuditRow> Audit(string? actor = null, string? action = null, string? since = null, int limit = 10000)
    {
        lock (_lock)
        {
            var clauses = new List<string>();
            using var cmd = _conn.CreateCommand();
            if (!string.IsNullOrEmpty(actor)) { clauses.Add("actor = $actor"); cmd.Parameters.AddWithValue("$actor", actor); }
            if (!string.IsNullOrEmpty(action)) { clauses.Add("action LIKE $action"); cmd.Parameters.AddWithValue("$action", $"%{action}%"); }
            if (!string.IsNullOrEmpty(since)) { clauses.Add("at >= $since"); cmd.Parameters.AddWithValue("$since", since); }
            var where = clauses.Count > 0 ? "WHERE " + string.Join(" AND ", clauses) : "";
            cmd.CommandText = $"SELECT id, at, actor, action, runId FROM audit {where} ORDER BY id DESC LIMIT $lim";
            cmd.Parameters.AddWithValue("$lim", Math.Clamp(limit, 1, 10000));
            var list = new List<AuditRow>();
            using var r = cmd.ExecuteReader();
            while (r.Read())
                list.Add(new AuditRow(r.GetInt64(0), r.GetString(1), r.GetString(2), r.GetString(3), r.IsDBNull(4) ? null : r.GetString(4)));
            return list;
        }
    }

    public List<JsonElement> Domains()
    {
        lock (_lock)
        {
            var list = new List<JsonElement>();
            using var cmd = _conn.CreateCommand();
            cmd.CommandText = "SELECT body FROM domains ORDER BY host";
            using var r = cmd.ExecuteReader();
            while (r.Read())
            {
                using var doc = JsonDocument.Parse(r.GetString(0));
                list.Add(doc.RootElement.Clone());
            }
            return list;
        }
    }

    public List<Dictionary<string, object?>> ListOrgs(string orgId)
    {
        lock (_lock)
        {
            using var cmd = _conn.CreateCommand();
            cmd.CommandText = "SELECT id,slug,name,customerRef,retentionCount,retentionDays,brandingJson,createdAt FROM organizations WHERE id=$id ORDER BY createdAt";
            cmd.Parameters.AddWithValue("$id", orgId);
            return ReadOrgs(cmd);
        }
    }

    public Dictionary<string, object?>? GetOrg(string orgId) => ListOrgs(orgId).FirstOrDefault();

    public Dictionary<string, object?> CreateOrg(string actor, string? id, string slug, string name, string customerRef = "", int retentionCount = 20, int retentionDays = 90, Dictionary<string, object?>? branding = null) =>
        Transaction(tx =>
        {
            var orgId = string.IsNullOrEmpty(id) ? Guid.NewGuid().ToString() : id;
            var now = DateTime.UtcNow.ToString("O");
            using (var cmd = _conn.CreateCommand())
            {
                cmd.Transaction = tx;
                cmd.CommandText = "INSERT INTO organizations(id,slug,name,customerRef,retentionCount,retentionDays,brandingJson,createdAt) VALUES ($id,$slug,$name,$cref,$rc,$rd,$b,$at)";
                cmd.Parameters.AddWithValue("$id", orgId);
                cmd.Parameters.AddWithValue("$slug", slug);
                cmd.Parameters.AddWithValue("$name", name);
                cmd.Parameters.AddWithValue("$cref", customerRef);
                cmd.Parameters.AddWithValue("$rc", Math.Clamp(retentionCount, 5, 500));
                cmd.Parameters.AddWithValue("$rd", Math.Clamp(retentionDays, 7, 3650));
                cmd.Parameters.AddWithValue("$b", JsonSerializer.Serialize(branding ?? []));
                cmd.Parameters.AddWithValue("$at", now);
                cmd.ExecuteNonQuery();
            }
            using (var pcmd = _conn.CreateCommand())
            {
                pcmd.Transaction = tx;
                pcmd.CommandText = "INSERT INTO projects(id,orgId,slug,name,description,sloJson,createdAt) VALUES ($id,$org,'default','Default Workspace',$desc,$slo,$at)";
                pcmd.Parameters.AddWithValue("$id", Guid.NewGuid().ToString());
                pcmd.Parameters.AddWithValue("$org", orgId);
                pcmd.Parameters.AddWithValue("$desc", "Primary workspace for " + name);
                pcmd.Parameters.AddWithValue("$slo", JsonSerializer.Serialize(new { p95Ms = 500, errorRatePct = 1, availabilityPct = 99 }));
                pcmd.Parameters.AddWithValue("$at", now);
                pcmd.ExecuteNonQuery();
            }
            InsertAudit(tx, actor, "org.created " + slug, orgId);
            using var sel = _conn.CreateCommand();
            sel.Transaction = tx;
            sel.CommandText = "SELECT id,slug,name,customerRef,retentionCount,retentionDays,brandingJson,createdAt FROM organizations WHERE id=$id";
            sel.Parameters.AddWithValue("$id", orgId);
            return ReadOrgs(sel).First();
        });

    public Dictionary<string, object?> UpdateOrg(string actor, string orgId, string? name, Dictionary<string, object?>? brandingPatch) =>
        Transaction(tx =>
        {
            Dictionary<string, object?> existing;
            using (var sel = _conn.CreateCommand())
            {
                sel.Transaction = tx;
                sel.CommandText = "SELECT id,slug,name,customerRef,retentionCount,retentionDays,brandingJson,createdAt FROM organizations WHERE id=$id";
                sel.Parameters.AddWithValue("$id", orgId);
                existing = ReadOrgs(sel).FirstOrDefault() ?? throw new HttpErrorException(404, "Organisation not found.");
            }
            var merged = new Dictionary<string, object?>((Dictionary<string, object?>)existing["branding"]!);
            if (brandingPatch is not null) foreach (var (k, v) in brandingPatch) merged[k] = v;
            var nextName = name ?? (string)existing["name"]!;
            using (var upd = _conn.CreateCommand())
            {
                upd.Transaction = tx;
                upd.CommandText = "UPDATE organizations SET name=$name, brandingJson=$b WHERE id=$id";
                upd.Parameters.AddWithValue("$name", nextName);
                upd.Parameters.AddWithValue("$b", JsonSerializer.Serialize(merged));
                upd.Parameters.AddWithValue("$id", orgId);
                upd.ExecuteNonQuery();
            }
            InsertAudit(tx, actor, "org.updated " + existing["slug"], orgId);
            existing["name"] = nextName;
            existing["branding"] = merged;
            return existing;
        });

    private static List<Dictionary<string, object?>> ReadOrgs(SqliteCommand cmd)
    {
        var list = new List<Dictionary<string, object?>>();
        using var r = cmd.ExecuteReader();
        while (r.Read())
        {
            var branding = JsonSerializer.Deserialize<Dictionary<string, object?>>(r.GetString(6)) ?? [];
            list.Add(new()
            {
                ["id"] = r.GetString(0),
                ["slug"] = r.GetString(1),
                ["name"] = r.GetString(2),
                ["customerRef"] = r.GetString(3),
                ["retentionCount"] = r.GetInt32(4),
                ["retentionDays"] = r.GetInt32(5),
                ["branding"] = branding,
                ["createdAt"] = r.GetString(7)
            });
        }
        return list;
    }

    public List<Dictionary<string, object?>> ListProjects(string orgId)
    {
        lock (_lock)
        {
            using var cmd = _conn.CreateCommand();
            cmd.CommandText = "SELECT id,orgId,slug,name,description,sloJson,createdAt FROM projects WHERE orgId=$org ORDER BY createdAt";
            cmd.Parameters.AddWithValue("$org", orgId);
            return ReadProjects(cmd);
        }
    }

    public Dictionary<string, object?>? GetProject(string id)
    {
        lock (_lock)
        {
            using var cmd = _conn.CreateCommand();
            cmd.CommandText = "SELECT id,orgId,slug,name,description,sloJson,createdAt FROM projects WHERE id=$id";
            cmd.Parameters.AddWithValue("$id", id);
            return ReadProjects(cmd).FirstOrDefault();
        }
    }

    public Dictionary<string, object?> CreateProject(string actor, string orgId, string slug, string name, string description = "", Dictionary<string, object?>? slo = null) =>
        Transaction(tx =>
        {
            var id = Guid.NewGuid().ToString();
            var now = DateTime.UtcNow.ToString("O");
            using (var cmd = _conn.CreateCommand())
            {
                cmd.Transaction = tx;
                cmd.CommandText = "INSERT INTO projects(id,orgId,slug,name,description,sloJson,createdAt) VALUES ($id,$org,$slug,$name,$desc,$slo,$at)";
                cmd.Parameters.AddWithValue("$id", id);
                cmd.Parameters.AddWithValue("$org", orgId);
                cmd.Parameters.AddWithValue("$slug", slug);
                cmd.Parameters.AddWithValue("$name", name);
                cmd.Parameters.AddWithValue("$desc", description);
                cmd.Parameters.AddWithValue("$slo", JsonSerializer.Serialize(slo ?? []));
                cmd.Parameters.AddWithValue("$at", now);
                cmd.ExecuteNonQuery();
            }
            InsertAudit(tx, actor, "project.created " + slug, id);
            using var sel = _conn.CreateCommand();
            sel.Transaction = tx;
            sel.CommandText = "SELECT id,orgId,slug,name,description,sloJson,createdAt FROM projects WHERE id=$id";
            sel.Parameters.AddWithValue("$id", id);
            return ReadProjects(sel).First();
        });

    private static List<Dictionary<string, object?>> ReadProjects(SqliteCommand cmd)
    {
        var list = new List<Dictionary<string, object?>>();
        using var r = cmd.ExecuteReader();
        while (r.Read())
        {
            var slo = JsonSerializer.Deserialize<Dictionary<string, object?>>(r.GetString(5)) ?? [];
            list.Add(new()
            {
                ["id"] = r.GetString(0),
                ["orgId"] = r.GetString(1),
                ["slug"] = r.GetString(2),
                ["name"] = r.GetString(3),
                ["description"] = r.GetString(4),
                ["slo"] = slo,
                ["createdAt"] = r.GetString(6)
            });
        }
        return list;
    }

    public (JsonElement Report, Dictionary<string, object?> Meta, bool Forbidden)? GetReport(string reportId, string? orgId = null)
    {
        lock (_lock)
        {
            string? body = null;
            using (var cmd = _conn.CreateCommand())
            {
                cmd.CommandText = "SELECT body FROM reports WHERE id=$id";
                cmd.Parameters.AddWithValue("$id", reportId);
                body = cmd.ExecuteScalar() as string;
            }
            if (body is null) return null;
            var meta = ReadMetaForReport(reportId);
            var ownerOrg = (string)meta["orgId"]!;
            using var doc = JsonDocument.Parse(body);
            if (orgId is not null && ownerOrg != orgId)
                return (doc.RootElement.Clone(), meta, true);
            return (doc.RootElement.Clone(), meta, false);
        }
    }

    private Dictionary<string, object?> ReadMetaForReport(string reportId)
    {
        using var cmd = _conn.CreateCommand();
        cmd.CommandText = "SELECT reportId,orgId,projectId,releaseTag,tagsJson,notes,isBaseline,provenance,createdAt FROM report_meta WHERE reportId=$id";
        cmd.Parameters.AddWithValue("$id", reportId);
        using var r = cmd.ExecuteReader();
        if (!r.Read())
        {
            return new()
            {
                ["reportId"] = reportId,
                ["orgId"] = DefaultOrgId,
                ["projectId"] = Tenancy.DefaultProjectId,
                ["releaseTag"] = "",
                ["tags"] = new List<string>(),
                ["notes"] = "",
                ["isBaseline"] = false,
                ["provenance"] = "synthetic_fixture"
            };
        }
        return new()
        {
            ["reportId"] = r.GetString(0),
            ["orgId"] = r.GetString(1),
            ["projectId"] = r.GetString(2),
            ["releaseTag"] = r.GetString(3),
            ["tags"] = JsonSerializer.Deserialize<List<string>>(r.GetString(4)) ?? [],
            ["notes"] = r.GetString(5),
            ["isBaseline"] = r.GetInt32(6) != 0,
            ["provenance"] = r.GetString(7),
            ["createdAt"] = r.GetString(8)
        };
    }

    public List<Dictionary<string, object?>> ListReportsWithMeta(string orgId, string? q = null, string? tag = null, string? projectId = null, string? target = null, string? pass = null)
    {
        lock (_lock)
        {
            var results = new List<Dictionary<string, object?>>();
            using var cmd = _conn.CreateCommand();
            cmd.CommandText = """
                SELECT r.body, m.reportId, m.orgId, m.projectId, m.releaseTag, m.tagsJson, m.notes, m.isBaseline, m.provenance, m.createdAt
                FROM reports r LEFT JOIN report_meta m ON m.reportId = r.id
                ORDER BY r.seq DESC LIMIT $lim
                """;
            cmd.Parameters.AddWithValue("$lim", _reportRetention);
            var query = q?.Trim().ToLowerInvariant() ?? "";
            using var r = cmd.ExecuteReader();
            while (r.Read())
            {
                using var doc = JsonDocument.Parse(r.GetString(0));
                var rep = doc.RootElement.Clone();
                var metaOrg = r.IsDBNull(1) ? DefaultOrgId : r.GetString(2);
                if (metaOrg != orgId) continue;

                var metaProj = r.IsDBNull(1) ? Tenancy.DefaultProjectId : r.GetString(3);
                var releaseTag = r.IsDBNull(1) ? "" : r.GetString(4);
                var tags = r.IsDBNull(1) ? [] : JsonSerializer.Deserialize<List<string>>(r.GetString(5)) ?? [];
                var notes = r.IsDBNull(1) ? "" : r.GetString(6);
                var isBase = !r.IsDBNull(1) && r.GetInt32(7) != 0;
                var prov = r.IsDBNull(1) ? "synthetic_fixture" : r.GetString(8);

                if (!string.IsNullOrEmpty(projectId) && metaProj != projectId) continue;
                var repTarget = rep.TryGetProperty("config", out var cfg) && cfg.TryGetProperty("target", out var tgt) ? tgt.GetString() : "";
                if (!string.IsNullOrEmpty(target) && repTarget != target) continue;
                var repPass = rep.TryGetProperty("metrics", out var m) && m.TryGetProperty("pass", out var p) && p.ValueKind is JsonValueKind.True or JsonValueKind.False
                    ? p.GetBoolean().ToString().ToLowerInvariant()
                    : "";
                if (!string.IsNullOrEmpty(pass) && repPass != pass) continue;
                if (!string.IsNullOrEmpty(tag) && !tags.Contains(tag) && releaseTag != tag) continue;
                if (!string.IsNullOrEmpty(query))
                {
                    var hay = $"{rep.GetProperty("id").GetString()} {rep.GetProperty("actor").GetString()} {repTarget} {releaseTag} {notes} {string.Join(' ', tags)}".ToLowerInvariant();
                    if (!hay.Contains(query)) continue;
                }

                results.Add(new()
                {
                    ["report"] = rep,
                    ["meta"] = new Dictionary<string, object?>
                    {
                        ["reportId"] = rep.GetProperty("id").GetString(),
                        ["orgId"] = metaOrg,
                        ["projectId"] = metaProj,
                        ["releaseTag"] = releaseTag,
                        ["tags"] = tags,
                        ["notes"] = notes,
                        ["isBaseline"] = isBase,
                        ["provenance"] = prov
                    }
                });
            }
            return results;
        }
    }

    public Dictionary<string, object?> UpsertReportMeta(string actor, string orgId, string reportId, string? releaseTag, List<string>? tags, string? notes, bool? isBaseline, string? projectId) =>
        Transaction(tx =>
        {
            using (var chk = _conn.CreateCommand())
            {
                chk.Transaction = tx;
                chk.CommandText = "SELECT id FROM reports WHERE id=$id";
                chk.Parameters.AddWithValue("$id", reportId);
                if (chk.ExecuteScalar() is null) throw new HttpErrorException(404, "Report not found.");
            }
            var existing = ReadMetaForReport(reportId);
            if ((string)existing["orgId"]! != orgId) throw new HttpErrorException(403, "Cannot modify report belonging to another organisation.");

            var nextTag = releaseTag ?? (string)existing["releaseTag"]!;
            var nextTags = tags ?? (List<string>)existing["tags"]!;
            var nextNotes = notes ?? (string)existing["notes"]!;
            var nextBase = isBaseline ?? (bool)existing["isBaseline"]!;
            var nextProj = projectId ?? (string)existing["projectId"]!;
            var now = existing.GetValueOrDefault("createdAt") as string ?? DateTime.UtcNow.ToString("O");

            using (var up = _conn.CreateCommand())
            {
                up.Transaction = tx;
                up.CommandText = """
                    INSERT OR REPLACE INTO report_meta(reportId,orgId,projectId,releaseTag,tagsJson,notes,isBaseline,provenance,createdAt)
                    VALUES ($id,$org,$proj,$rt,$tags,$notes,$base,$prov,$at)
                    """;
                up.Parameters.AddWithValue("$id", reportId);
                up.Parameters.AddWithValue("$org", orgId);
                up.Parameters.AddWithValue("$proj", nextProj);
                up.Parameters.AddWithValue("$rt", nextTag);
                up.Parameters.AddWithValue("$tags", JsonSerializer.Serialize(nextTags));
                up.Parameters.AddWithValue("$notes", nextNotes);
                up.Parameters.AddWithValue("$base", nextBase ? 1 : 0);
                up.Parameters.AddWithValue("$prov", (string)existing["provenance"]!);
                up.Parameters.AddWithValue("$at", now);
                up.ExecuteNonQuery();
            }
            InsertAudit(tx, actor, "report.meta.updated " + (string.IsNullOrEmpty(nextTag) ? reportId : nextTag), reportId);
            return ReadMetaForReport(reportId);
        });

    public void DeleteReport(string actor, string orgId, string reportId) => Transaction(tx =>
    {
        using (var chk = _conn.CreateCommand())
        {
            chk.Transaction = tx;
            chk.CommandText = "SELECT id FROM reports WHERE id=$id";
            chk.Parameters.AddWithValue("$id", reportId);
            if (chk.ExecuteScalar() is null) throw new HttpErrorException(404, "Report not found.");
        }
        var meta = ReadMetaForReport(reportId);
        if ((string)meta["orgId"]! != orgId) throw new HttpErrorException(403, "Cannot delete report belonging to another organisation.");
        using (var del = _conn.CreateCommand())
        {
            del.Transaction = tx;
            del.CommandText = "DELETE FROM reports WHERE id=$id; DELETE FROM report_meta WHERE reportId=$id;";
            del.Parameters.AddWithValue("$id", reportId);
            del.ExecuteNonQuery();
        }
        InsertAudit(tx, actor, "report.deleted", reportId);
    });

    public Dictionary<string, object?> CreateSession(string id, string tokenHash, string orgId, string actor, string sub, string role, string provider, int ttlSeconds = 3600) =>
        Transaction<Dictionary<string, object?>>(tx =>
        {
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var exp = now + ttlSeconds * 1000L;
            using var cmd = _conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = "INSERT INTO sessions(id,tokenHash,orgId,actor,sub,role,provider,createdAt,expiresAt,revokedAt) VALUES ($id,$th,$org,$actor,$sub,$role,$prov,$at,$exp,NULL)";
            cmd.Parameters.AddWithValue("$id", id);
            cmd.Parameters.AddWithValue("$th", tokenHash);
            cmd.Parameters.AddWithValue("$org", orgId);
            cmd.Parameters.AddWithValue("$actor", actor);
            cmd.Parameters.AddWithValue("$sub", sub);
            cmd.Parameters.AddWithValue("$role", role);
            cmd.Parameters.AddWithValue("$prov", provider);
            cmd.Parameters.AddWithValue("$at", DateTime.UtcNow.ToString("O"));
            cmd.Parameters.AddWithValue("$exp", exp);
            cmd.ExecuteNonQuery();
            InsertAudit(tx, actor, "auth.session.created " + provider, id);
            return new() { ["id"] = id, ["orgId"] = orgId, ["actor"] = actor, ["role"] = role, ["provider"] = provider, ["expiresAt"] = exp };
        });

    public Identity? GetActiveSessionIdentity(string tokenHash)
    {
        lock (_lock)
        {
            using var cmd = _conn.CreateCommand();
            cmd.CommandText = "SELECT id,orgId,actor,sub,role,provider,expiresAt,revokedAt FROM sessions WHERE tokenHash=$th";
            cmd.Parameters.AddWithValue("$th", tokenHash);
            using var r = cmd.ExecuteReader();
            if (!r.Read()) return null;
            if (!r.IsDBNull(7)) return null;
            if (r.GetInt64(6) <= DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()) return null;
            return new Identity(r.GetString(2), r.GetString(4), r.GetString(1), Sub: r.GetString(3), SessionId: r.GetString(0), Provider: r.GetString(5));
        }
    }

    public List<Dictionary<string, object?>> ListSessions(string orgId)
    {
        lock (_lock)
        {
            using var cmd = _conn.CreateCommand();
            cmd.CommandText = "SELECT id,orgId,actor,sub,role,provider,createdAt,expiresAt,revokedAt FROM sessions WHERE orgId=$org ORDER BY createdAt DESC LIMIT 100";
            cmd.Parameters.AddWithValue("$org", orgId);
            var list = new List<Dictionary<string, object?>>();
            using var r = cmd.ExecuteReader();
            while (r.Read())
            {
                list.Add(new()
                {
                    ["id"] = r.GetString(0), ["orgId"] = r.GetString(1), ["actor"] = r.GetString(2),
                    ["sub"] = r.GetString(3), ["role"] = r.GetString(4), ["provider"] = r.GetString(5),
                    ["createdAt"] = r.GetString(6), ["expiresAt"] = r.GetInt64(7),
                    ["revokedAt"] = r.IsDBNull(8) ? null : r.GetInt64(8)
                });
            }
            return list;
        }
    }

    public void RevokeSession(string actor, string orgId, string id) => Transaction(tx =>
    {
        string targetActor;
        using (var sel = _conn.CreateCommand())
        {
            sel.Transaction = tx;
            sel.CommandText = "SELECT actor FROM sessions WHERE id=$id AND orgId=$org";
            sel.Parameters.AddWithValue("$id", id);
            sel.Parameters.AddWithValue("$org", orgId);
            targetActor = sel.ExecuteScalar() as string ?? throw new HttpErrorException(404, "Session not found.");
        }
        using var upd = _conn.CreateCommand();
        upd.Transaction = tx;
        upd.CommandText = "UPDATE sessions SET revokedAt=$now WHERE id=$id AND orgId=$org";
        upd.Parameters.AddWithValue("$now", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        upd.Parameters.AddWithValue("$id", id);
        upd.Parameters.AddWithValue("$org", orgId);
        upd.ExecuteNonQuery();
        InsertAudit(tx, actor, "auth.session.revoked " + targetActor, id);
    });

    public Dictionary<string, object?> SaveTelemetry(string actor, string orgId, string projectId, string? runId, string source, List<Dictionary<string, object?>> samples, Dictionary<string, object?> summary) =>
        Transaction<Dictionary<string, object?>>(tx =>
        {
            var id = Guid.NewGuid().ToString();
            var now = DateTime.UtcNow.ToString("O");
            using var cmd = _conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = "INSERT INTO telemetry_imports(id,orgId,projectId,runId,source,importedAt,samplesJson,summaryJson) VALUES ($id,$org,$proj,$run,$src,$at,$samples,$sum)";
            cmd.Parameters.AddWithValue("$id", id);
            cmd.Parameters.AddWithValue("$org", orgId);
            cmd.Parameters.AddWithValue("$proj", projectId);
            cmd.Parameters.AddWithValue("$run", (object?)runId ?? DBNull.Value);
            cmd.Parameters.AddWithValue("$src", source);
            cmd.Parameters.AddWithValue("$at", now);
            cmd.Parameters.AddWithValue("$samples", JsonSerializer.Serialize(samples));
            cmd.Parameters.AddWithValue("$sum", JsonSerializer.Serialize(summary));
            cmd.ExecuteNonQuery();
            InsertAudit(tx, actor, "telemetry.imported " + source, runId ?? id);
            return new() { ["id"] = id, ["orgId"] = orgId, ["projectId"] = projectId, ["runId"] = runId, ["source"] = source, ["importedAt"] = now, ["samples"] = samples, ["summary"] = summary };
        });

    public List<Dictionary<string, object?>> ListTelemetry(string orgId, string? runId = null)
    {
        lock (_lock)
        {
            using var cmd = _conn.CreateCommand();
            cmd.CommandText = string.IsNullOrEmpty(runId)
                ? "SELECT id,orgId,projectId,runId,source,importedAt,samplesJson,summaryJson FROM telemetry_imports WHERE orgId=$org ORDER BY importedAt DESC LIMIT 50"
                : "SELECT id,orgId,projectId,runId,source,importedAt,samplesJson,summaryJson FROM telemetry_imports WHERE orgId=$org AND runId=$run ORDER BY importedAt DESC LIMIT 50";
            cmd.Parameters.AddWithValue("$org", orgId);
            if (!string.IsNullOrEmpty(runId)) cmd.Parameters.AddWithValue("$run", runId);
            var list = new List<Dictionary<string, object?>>();
            using var r = cmd.ExecuteReader();
            while (r.Read())
            {
                list.Add(new()
                {
                    ["id"] = r.GetString(0), ["orgId"] = r.GetString(1), ["projectId"] = r.GetString(2),
                    ["runId"] = r.IsDBNull(3) ? null : r.GetString(3), ["source"] = r.GetString(4),
                    ["importedAt"] = r.GetString(5),
                    ["samples"] = JsonSerializer.Deserialize<List<Dictionary<string, object?>>>(r.GetString(6)) ?? [],
                    ["summary"] = JsonSerializer.Deserialize<Dictionary<string, object?>>(r.GetString(7)) ?? []
                });
            }
            return list;
        }
    }

    public List<Dictionary<string, object?>> ListSchedules(string orgId)
    {
        lock (_lock)
        {
            using var cmd = _conn.CreateCommand();
            cmd.CommandText = "SELECT id,orgId,projectId,name,cadence,format,enabled,lastRunAt,nextRunAt,createdBy,createdAt FROM report_schedules WHERE orgId=$org ORDER BY createdAt DESC";
            cmd.Parameters.AddWithValue("$org", orgId);
            var list = new List<Dictionary<string, object?>>();
            using var r = cmd.ExecuteReader();
            while (r.Read())
            {
                list.Add(new()
                {
                    ["id"] = r.GetString(0), ["orgId"] = r.GetString(1), ["projectId"] = r.GetString(2),
                    ["name"] = r.GetString(3), ["cadence"] = r.GetString(4), ["format"] = r.GetString(5),
                    ["enabled"] = r.GetInt32(6) != 0,
                    ["lastRunAt"] = r.IsDBNull(7) ? null : r.GetString(7),
                    ["nextRunAt"] = r.IsDBNull(8) ? null : r.GetString(8),
                    ["createdBy"] = r.GetString(9), ["createdAt"] = r.GetString(10)
                });
            }
            return list;
        }
    }

    public Dictionary<string, object?> SaveSchedule(string actor, string orgId, string projectId, string name, string cadence, string format, bool enabled) =>
        Transaction<Dictionary<string, object?>>(tx =>
        {
            var id = Guid.NewGuid().ToString();
            var now = DateTime.UtcNow;
            var next = enabled ? NextScheduleTime(cadence, now) : null;
            using var cmd = _conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = "INSERT INTO report_schedules(id,orgId,projectId,name,cadence,format,enabled,lastRunAt,nextRunAt,createdBy,createdAt) VALUES ($id,$org,$proj,$name,$cad,$fmt,$en,NULL,$next,$by,$at)";
            cmd.Parameters.AddWithValue("$id", id);
            cmd.Parameters.AddWithValue("$org", orgId);
            cmd.Parameters.AddWithValue("$proj", projectId);
            cmd.Parameters.AddWithValue("$name", name);
            cmd.Parameters.AddWithValue("$cad", cadence);
            cmd.Parameters.AddWithValue("$fmt", format);
            cmd.Parameters.AddWithValue("$en", enabled ? 1 : 0);
            cmd.Parameters.AddWithValue("$next", (object?)next ?? DBNull.Value);
            cmd.Parameters.AddWithValue("$by", actor);
            cmd.Parameters.AddWithValue("$at", now.ToString("O"));
            cmd.ExecuteNonQuery();
            InsertAudit(tx, actor, "schedule.created " + name, id);
            return new() { ["id"] = id, ["orgId"] = orgId, ["projectId"] = projectId, ["name"] = name, ["cadence"] = cadence, ["format"] = format, ["enabled"] = enabled, ["lastRunAt"] = null, ["nextRunAt"] = next, ["createdBy"] = actor, ["createdAt"] = now.ToString("O") };
        });

    public Dictionary<string, object?> MarkScheduleRun(string actor, string orgId, string id) =>
        Transaction<Dictionary<string, object?>>(tx =>
        {
            string? cadence, name;
            using (var sel = _conn.CreateCommand())
            {
                sel.Transaction = tx;
                sel.CommandText = "SELECT cadence, name FROM report_schedules WHERE id=$id AND orgId=$org";
                sel.Parameters.AddWithValue("$id", id);
                sel.Parameters.AddWithValue("$org", orgId);
                using var r = sel.ExecuteReader();
                if (!r.Read()) throw new HttpErrorException(404, "Schedule not found.");
                cadence = r.GetString(0);
                name = r.GetString(1);
            }
            var now = DateTime.UtcNow;
            var next = NextScheduleTime(cadence, now);
            using var upd = _conn.CreateCommand();
            upd.Transaction = tx;
            upd.CommandText = "UPDATE report_schedules SET lastRunAt=$last, nextRunAt=$next WHERE id=$id AND orgId=$org";
            upd.Parameters.AddWithValue("$last", now.ToString("O"));
            upd.Parameters.AddWithValue("$next", next);
            upd.Parameters.AddWithValue("$id", id);
            upd.Parameters.AddWithValue("$org", orgId);
            upd.ExecuteNonQuery();
            InsertAudit(tx, actor, "schedule.triggered " + name, id);
            return new() { ["id"] = id, ["lastRunAt"] = now.ToString("O"), ["nextRunAt"] = next };
        });

    public void DeleteSchedule(string actor, string orgId, string id) => Transaction(tx =>
    {
        string? name;
        using (var sel = _conn.CreateCommand())
        {
            sel.Transaction = tx;
            sel.CommandText = "SELECT name FROM report_schedules WHERE id=$id AND orgId=$org";
            sel.Parameters.AddWithValue("$id", id);
            sel.Parameters.AddWithValue("$org", orgId);
            name = sel.ExecuteScalar() as string ?? throw new HttpErrorException(404, "Schedule not found.");
        }
        using var del = _conn.CreateCommand();
        del.Transaction = tx;
        del.CommandText = "DELETE FROM report_schedules WHERE id=$id AND orgId=$org";
        del.Parameters.AddWithValue("$id", id);
        del.Parameters.AddWithValue("$org", orgId);
        del.ExecuteNonQuery();
        InsertAudit(tx, actor, "schedule.deleted " + name, id);
    });

    private static string NextScheduleTime(string cadence, DateTime from) => cadence switch
    {
        "daily" => from.AddDays(1).ToString("O"),
        "weekly" => from.AddDays(7).ToString("O"),
        _ => from.AddMonths(1).ToString("O")
    };

    public List<Dictionary<string, object?>> ListMemberships(string orgId)
    {
        lock (_lock)
        {
            using var cmd = _conn.CreateCommand();
            cmd.CommandText = "SELECT id,orgId,projectId,actor,role,createdAt FROM memberships WHERE orgId=$org ORDER BY createdAt";
            cmd.Parameters.AddWithValue("$org", orgId);
            var list = new List<Dictionary<string, object?>>();
            using var r = cmd.ExecuteReader();
            while (r.Read())
                list.Add(new() { ["id"] = r.GetString(0), ["orgId"] = r.GetString(1), ["projectId"] = r.IsDBNull(2) ? null : r.GetString(2), ["actor"] = r.GetString(3), ["role"] = r.GetString(4), ["createdAt"] = r.GetString(5) });
            return list;
        }
    }

    public Dictionary<string, object?> AddMembership(string actor, string orgId, string memberActor, string role, string? projectId) =>
        Transaction<Dictionary<string, object?>>(tx =>
        {
            var id = Guid.NewGuid().ToString();
            var now = DateTime.UtcNow.ToString("O");
            using var cmd = _conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = "INSERT INTO memberships(id,orgId,projectId,actor,role,createdAt) VALUES ($id,$org,$proj,$actor,$role,$at)";
            cmd.Parameters.AddWithValue("$id", id);
            cmd.Parameters.AddWithValue("$org", orgId);
            cmd.Parameters.AddWithValue("$proj", (object?)projectId ?? DBNull.Value);
            cmd.Parameters.AddWithValue("$actor", memberActor);
            cmd.Parameters.AddWithValue("$role", role);
            cmd.Parameters.AddWithValue("$at", now);
            cmd.ExecuteNonQuery();
            InsertAudit(tx, actor, $"membership.added {memberActor} {role}", id);
            return new() { ["id"] = id, ["orgId"] = orgId, ["projectId"] = projectId, ["actor"] = memberActor, ["role"] = role, ["createdAt"] = now };
        });

    public void RemoveMembership(string actor, string orgId, string id) => Transaction(tx =>
    {
        string? target;
        using (var sel = _conn.CreateCommand())
        {
            sel.Transaction = tx;
            sel.CommandText = "SELECT actor FROM memberships WHERE id=$id AND orgId=$org";
            sel.Parameters.AddWithValue("$id", id);
            sel.Parameters.AddWithValue("$org", orgId);
            target = sel.ExecuteScalar() as string ?? throw new HttpErrorException(404, "Membership not found.");
        }
        using var del = _conn.CreateCommand();
        del.Transaction = tx;
        del.CommandText = "DELETE FROM memberships WHERE id=$id AND orgId=$org";
        del.Parameters.AddWithValue("$id", id);
        del.Parameters.AddWithValue("$org", orgId);
        del.ExecuteNonQuery();
        InsertAudit(tx, actor, "membership.removed " + target, id);
    });

    public void Dispose()
    {
        try { _conn.Close(); } catch { }
        _conn.Dispose();
        SqliteConnection.ClearPool(_conn);
    }
}
