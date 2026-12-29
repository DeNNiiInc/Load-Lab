import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { integrity, enterprise } from './enterprise.js';
import { applyMigrations, getSchemaVersion } from './migrations.js';
import { DEFAULT_ORG_ID, DEFAULT_PROJECT_ID, isValidRole } from './tenancy.js';
import { resolve } from 'node:path';

export function newOperator() {
  return { name: 'operator', role: 'operator', key: randomBytes(32).toString('hex') };
}

function createAuditSink(mirror, auditLogFile) {
  if (!mirror && !auditLogFile) return undefined;
  return (entry) => {
    if (auditLogFile) {
      appendFileSync(auditLogFile, JSON.stringify(entry) + '\n', { mode: 0o600 });
    }
    if (mirror) mirror(entry);
  };
}

// The access file is never served or embedded in a report.
export function serviceConfig(directory) {
  const path = resolve(directory);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const reportRetention = process.env.LAB_REPORT_RETENTION
    ? Math.min(500, Math.max(5, Number(process.env.LAB_REPORT_RETENTION)))
    : 20;
  const auditLogFile = process.env.LAB_AUDIT_LOG_FILE ? resolve(process.env.LAB_AUDIT_LOG_FILE) : null;
  if (process.env.LAB_POLICY !== undefined || process.env.LAB_SEAL_KEY !== undefined) {
    return {
      db: resolve(path, 'reports.sqlite'),
      access: enterprise(process.env.LAB_POLICY, process.env.LAB_SEAL_KEY),
      mirror: createAuditSink((entry) => console.log(JSON.stringify(entry)), auditLogFile),
      options: { reportRetention },
    };
  }
  const file = resolve(path, 'accounts.json');
  try {
    writeFileSync(file, JSON.stringify([newOperator()], null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  console.log('Access keys are in ' + file);
  let users;
  try {
    users = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw Error('Cannot read the accounts file. Check permissions and JSON syntax.');
  }
  return {
    db: resolve(path, 'reports.sqlite'),
    users,
    mirror: auditLogFile ? createAuditSink(null, auditLogFile) : undefined,
    options: { reportRetention, exclusive: process.env.LAB_EXCLUSIVE_DB === '1' },
  };
}

export function accessControl(users) {
  const names = new Set(),
    keys = new Set();
  if (!Array.isArray(users) || !users.length || users.length > 100) throw Error('Invalid account list.');
  for (const u of users) {
    if (
      typeof u?.name !== 'string' ||
      !/^[A-Za-z0-9._-]{1,48}$/.test(u.name) ||
      names.has(u.name) ||
      !isValidRole(u.role) ||
      typeof u.key !== 'string' ||
      !/^[a-f0-9]{64}$/.test(u.key) ||
      keys.has(u.key)
    )
      throw Error('Invalid account, role or duplicate key.');
    names.add(u.name);
    keys.add(u.key);
  }
  if (!users.some((u) => ['operator', 'project_admin', 'org_admin'].includes(u.role)))
    throw Error('Account list must include an operator.');
  const entries = users.map(({ key, name, role, orgId }) => ({
    secret: Buffer.from(key, 'hex'),
    identity: { name, role, orgId: orgId || DEFAULT_ORG_ID, provider: 'local' },
  }));
  return (header) => {
    if (!/^Bearer [a-f0-9]{64}$/.test(header || '')) return null;
    const token = Buffer.from(header.slice(7), 'hex');
    return entries.find((e) => timingSafeEqual(token, e.secret))?.identity ?? null;
  };
}

function nextScheduleTime(cadence, from = new Date()) {
  const next = new Date(from.getTime());
  if (cadence === 'daily') next.setUTCDate(next.getUTCDate() + 1);
  else if (cadence === 'weekly') next.setUTCDate(next.getUTCDate() + 7);
  else next.setUTCMonth(next.getUTCMonth() + 1);
  return next.toISOString();
}

export function openStore(path, access, mirror, options = {}) {
  const reportRetention = Number.isInteger(options.reportRetention)
    ? Math.min(500, Math.max(5, options.reportRetention))
    : 20;
  const auditRetention = Number.isInteger(options.auditRetention)
    ? Math.min(100000, Math.max(100, options.auditRetention))
    : 10000;
  const defaultOrgId = access?.orgId || access?.tenant || DEFAULT_ORG_ID;

  const exclusive = options.exclusive !== false;
  const db = new DatabaseSync(path);
  let failed = false;
  let upgradedFromV1 = false;
  try {
    if (exclusive) {
      db.exec(`
        PRAGMA busy_timeout = 1000;
        PRAGMA locking_mode = EXCLUSIVE;
        BEGIN EXCLUSIVE;
        COMMIT;
        PRAGMA synchronous = FULL;
      `);
    } else {
      db.exec(`
        PRAGMA busy_timeout = 10000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
      `);
    }
    const applied = applyMigrations(db);
    upgradedFromV1 = applied.includes(2);
  } catch (err) {
    db.close();
    throw Error('Could not open the report database exclusively.', { cause: err });
  }
  let guard;
  try {
    guard = integrity(db, access, mirror, { upgradedFromV1 });
  } catch (err) {
    db.close();
    throw err;
  }
  const insert = db.prepare('INSERT INTO audit(at,actor,action,runId) VALUES (?,?,?,?)');
  function transaction(fn) {
    try {
      db.exec('BEGIN IMMEDIATE');
      const result = fn();
      db.prepare('DELETE FROM audit WHERE id <= (SELECT max(id)-? FROM audit)').run(auditRetention);
      guard.seal();
      db.exec('COMMIT');
      guard.emit();
      return result;
    } catch (err) {
      if (db.isTransaction) db.exec('ROLLBACK');
      if (err?.code === 'SQLITE_CONSTRAINT' || err?.userError) throw err;
      failed = true;
      throw Error('Report storage unavailable. Check the data directory before restarting.', { cause: err });
    }
  }
  const event = (actor, action, id = null) => insert.run(new Date().toISOString(), actor, action, id);
  try {
    transaction(() => {
      for (const row of db.prepare('SELECT * FROM active').all()) event(row.actor, 'interrupted', row.id);
      db.exec('DELETE FROM active');
      // Idempotently bootstrap default org and project for this workspace.
      const now = new Date().toISOString();
      db.prepare(
        `INSERT OR IGNORE INTO organizations(id,slug,name,customerRef,retentionCount,retentionDays,brandingJson,createdAt)
         VALUES (?,?,?,?,?,?,?,?)`,
      ).run(
        defaultOrgId,
        defaultOrgId.toLowerCase().replace(/[^a-z0-9-]/g, '-') || 'default',
        defaultOrgId === 'default' ? 'Default Organisation' : defaultOrgId,
        '',
        reportRetention,
        90,
        '{}',
        now,
      );
      db.prepare(
        `INSERT OR IGNORE INTO projects(id,orgId,slug,name,description,sloJson,createdAt)
         VALUES (?,?,?,?,?,?,?)`,
      ).run(
        DEFAULT_PROJECT_ID,
        defaultOrgId,
        'default',
        'Default Workspace',
        'Primary performance testing workspace',
        JSON.stringify({ p95Ms: 500, errorRatePct: 1, availabilityPct: 99 }),
        now,
      );
      event('system', 'startup');
    });
  } catch (err) {
    db.close();
    throw err;
  }

  function mapOrg(row) {
    if (!row) return null;
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      customerRef: row.customerRef,
      retentionCount: row.retentionCount,
      retentionDays: row.retentionDays,
      branding: JSON.parse(row.brandingJson || '{}'),
      createdAt: row.createdAt,
    };
  }
  function mapProject(row) {
    if (!row) return null;
    return {
      id: row.id,
      orgId: row.orgId,
      slug: row.slug,
      name: row.name,
      description: row.description,
      slo: JSON.parse(row.sloJson || '{}'),
      createdAt: row.createdAt,
    };
  }
  function mapMeta(row, fallbackOrgId = defaultOrgId) {
    if (!row) {
      return {
        orgId: fallbackOrgId,
        projectId: DEFAULT_PROJECT_ID,
        releaseTag: '',
        tags: [],
        notes: '',
        isBaseline: false,
        provenance: 'synthetic_fixture',
      };
    }
    return {
      reportId: row.reportId,
      orgId: row.orgId,
      projectId: row.projectId,
      releaseTag: row.releaseTag,
      tags: JSON.parse(row.tagsJson || '[]'),
      notes: row.notes,
      isBaseline: Boolean(row.isBaseline),
      provenance: row.provenance,
      createdAt: row.createdAt,
    };
  }

  return {
    close: () => db.close(),
    healthy: () => !failed,
    schemaVersion: () => getSchemaVersion(db),
    verifyIntegrity: () => guard.verifyIntegrity(),
    defaultOrgId,
    reportRetention,
    auditRetention,

    // Existing v2.2.0 compatible methods
    domains: () =>
      db
        .prepare('SELECT body FROM domains ORDER BY host')
        .all()
        .map((r) => JSON.parse(r.body)),
    domain(actor, row, action, reclaim) {
      if (failed) throw Error('Report storage unavailable.');
      transaction(() => {
        if (reclaim) {
          db.prepare('DELETE FROM domains WHERE host=?').run(reclaim.host);
          event(actor, 'domain.archived ' + reclaim.host, reclaim.id);
        }
        db.prepare('INSERT OR REPLACE INTO domains VALUES (?,?)').run(row.host, JSON.stringify(row));
        event(actor, 'domain.' + action + ' ' + row.host + ' ' + row.kind + ' ' + row.reference, row.id);
      });
    },
    history: () =>
      db
        .prepare('SELECT body FROM reports ORDER BY seq DESC LIMIT ?')
        .all(reportRetention)
        .map((row) => JSON.parse(row.body)),
    audit: ({ actor, action, since, limit = 10000 } = {}) => {
      const clauses = [];
      const params = [];
      if (actor) {
        clauses.push('actor = ?');
        params.push(actor);
      }
      if (action) {
        clauses.push('action LIKE ?');
        params.push('%' + action + '%');
      }
      if (since) {
        clauses.push('at >= ?');
        params.push(since);
      }
      const max = Math.min(10000, Math.max(1, Number(limit) || 10000));
      const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
      return db
        .prepare(`SELECT * FROM audit ${where} ORDER BY id DESC LIMIT ?`)
        .all(...params, max);
    },
    record(actor, action, id = null) {
      if (failed) throw Error('Report storage unavailable. Restart required.');
      transaction(() => {
        event(actor, action, id);
        if (action === 'start') db.prepare('INSERT INTO active VALUES (?,?)').run(id, actor);
      });
    },
    finish(report, meta = null) {
      transaction(() => {
        db.prepare('INSERT INTO reports(id,body) VALUES (?,?)').run(report.id, JSON.stringify(report));
        if (meta) {
          const provenance =
            report.config?.target === 'app' ? 'opted_in_local_app' : 'synthetic_fixture';
          db.prepare(
            `INSERT OR REPLACE INTO report_meta(reportId,orgId,projectId,releaseTag,tagsJson,notes,isBaseline,provenance,createdAt)
             VALUES (?,?,?,?,?,?,?,?,?)`,
          ).run(
            report.id,
            meta.orgId || defaultOrgId,
            meta.projectId || DEFAULT_PROJECT_ID,
            meta.releaseTag || '',
            JSON.stringify(meta.tags || []),
            meta.notes || '',
            meta.isBaseline ? 1 : 0,
            meta.provenance || provenance,
            new Date().toISOString(),
          );
        }
        // Keep metadata aligned with report retention window.
        db.prepare('DELETE FROM reports WHERE seq <= (SELECT max(seq)-? FROM reports)').run(reportRetention);
        db.exec('DELETE FROM report_meta WHERE reportId NOT IN (SELECT id FROM reports)');
        db.prepare('DELETE FROM active WHERE id=?').run(report.id);
        event(report.actor, report.state, report.id);
      });
    },

    // Organisations
    listOrgs: (orgId = null) =>
      (orgId
        ? db.prepare('SELECT * FROM organizations WHERE id=? ORDER BY createdAt').all(orgId)
        : db.prepare('SELECT * FROM organizations ORDER BY createdAt').all()
      ).map(mapOrg),
    getOrg: (id) => mapOrg(db.prepare('SELECT * FROM organizations WHERE id=?').get(id)),
    createOrg(actor, input) {
      return transaction(() => {
        const id = input.id || randomUUID();
        const now = new Date().toISOString();
        db.prepare(
          `INSERT INTO organizations(id,slug,name,customerRef,retentionCount,retentionDays,brandingJson,createdAt)
           VALUES (?,?,?,?,?,?,?,?)`,
        ).run(
          id,
          input.slug,
          input.name,
          input.customerRef ?? '',
          input.retentionCount ?? reportRetention,
          input.retentionDays ?? 90,
          JSON.stringify(input.branding ?? {}),
          now,
        );
        db.prepare(
          `INSERT INTO projects(id,orgId,slug,name,description,sloJson,createdAt)
           VALUES (?,?,?,?,?,?,?)`,
        ).run(
          randomUUID(),
          id,
          'default',
          'Default Workspace',
          'Primary workspace for ' + input.name,
          JSON.stringify({ p95Ms: 500, errorRatePct: 1, availabilityPct: 99 }),
          now,
        );
        event(actor, 'org.created ' + input.slug, id);
        return mapOrg(db.prepare('SELECT * FROM organizations WHERE id=?').get(id));
      });
    },
    updateOrg(actor, id, patch) {
      return transaction(() => {
        const existing = mapOrg(db.prepare('SELECT * FROM organizations WHERE id=?').get(id));
        if (!existing) {
          const err = Error('Organisation not found.');
          err.userError = true;
          err.status = 404;
          throw err;
        }
        const next = {
          slug: patch.slug ?? existing.slug,
          name: patch.name ?? existing.name,
          customerRef: patch.customerRef ?? existing.customerRef,
          retentionCount: patch.retentionCount ?? existing.retentionCount,
          retentionDays: patch.retentionDays ?? existing.retentionDays,
          branding: patch.branding ? { ...existing.branding, ...patch.branding } : existing.branding,
        };
        db.prepare(
          `UPDATE organizations SET slug=?,name=?,customerRef=?,retentionCount=?,retentionDays=?,brandingJson=? WHERE id=?`,
        ).run(
          next.slug,
          next.name,
          next.customerRef,
          next.retentionCount,
          next.retentionDays,
          JSON.stringify(next.branding),
          id,
        );
        event(actor, 'org.updated ' + next.slug, id);
        return mapOrg(db.prepare('SELECT * FROM organizations WHERE id=?').get(id));
      });
    },

    // Projects
    listProjects: (orgId) =>
      db
        .prepare('SELECT * FROM projects WHERE orgId=? ORDER BY createdAt')
        .all(orgId)
        .map(mapProject),
    getProject: (id) => mapProject(db.prepare('SELECT * FROM projects WHERE id=?').get(id)),
    createProject(actor, orgId, input) {
      return transaction(() => {
        const id = input.id || randomUUID();
        const now = new Date().toISOString();
        db.prepare(
          `INSERT INTO projects(id,orgId,slug,name,description,sloJson,createdAt)
           VALUES (?,?,?,?,?,?,?)`,
        ).run(id, orgId, input.slug, input.name, input.description ?? '', JSON.stringify(input.slo ?? {}), now);
        event(actor, 'project.created ' + input.slug, id);
        return mapProject(db.prepare('SELECT * FROM projects WHERE id=?').get(id));
      });
    },
    updateProject(actor, orgId, id, patch) {
      return transaction(() => {
        const existing = mapProject(db.prepare('SELECT * FROM projects WHERE id=? AND orgId=?').get(id, orgId));
        if (!existing) {
          const err = Error('Project not found.');
          err.userError = true;
          err.status = 404;
          throw err;
        }
        const next = {
          slug: patch.slug ?? existing.slug,
          name: patch.name ?? existing.name,
          description: patch.description ?? existing.description,
          slo: patch.slo ? { ...existing.slo, ...patch.slo } : existing.slo,
        };
        db.prepare('UPDATE projects SET slug=?,name=?,description=?,sloJson=? WHERE id=? AND orgId=?').run(
          next.slug,
          next.name,
          next.description,
          JSON.stringify(next.slo),
          id,
          orgId,
        );
        event(actor, 'project.updated ' + next.slug, id);
        return mapProject(db.prepare('SELECT * FROM projects WHERE id=?').get(id));
      });
    },

    // Memberships
    listMemberships: (orgId) =>
      db.prepare('SELECT * FROM memberships WHERE orgId=? ORDER BY createdAt').all(orgId),
    addMembership(actor, orgId, input) {
      return transaction(() => {
        const id = randomUUID();
        const now = new Date().toISOString();
        db.prepare('INSERT INTO memberships(id,orgId,projectId,actor,role,createdAt) VALUES (?,?,?,?,?,?)').run(
          id,
          orgId,
          input.projectId ?? null,
          input.actor,
          input.role,
          now,
        );
        event(actor, 'membership.added ' + input.actor + ' ' + input.role, id);
        return db.prepare('SELECT * FROM memberships WHERE id=?').get(id);
      });
    },
    removeMembership(actor, orgId, id) {
      return transaction(() => {
        const row = db.prepare('SELECT * FROM memberships WHERE id=? AND orgId=?').get(id, orgId);
        if (!row) {
          const err = Error('Membership not found.');
          err.userError = true;
          err.status = 404;
          throw err;
        }
        db.prepare('DELETE FROM memberships WHERE id=? AND orgId=?').run(id, orgId);
        event(actor, 'membership.removed ' + row.actor, id);
        return row;
      });
    },

    // Reports & metadata
    getReport(reportId, orgId = null) {
      const row = db.prepare('SELECT body FROM reports WHERE id=?').get(reportId);
      if (!row) return null;
      const metaRow = db.prepare('SELECT * FROM report_meta WHERE reportId=?').get(reportId);
      const meta = mapMeta(metaRow, defaultOrgId);
      if (orgId && meta.orgId !== orgId) return { forbidden: true, orgId: meta.orgId };
      return { report: JSON.parse(row.body), meta };
    },
    listReportsWithMeta(orgId, { q = '', tag = '', projectId = '', target = '', pass = '' } = {}) {
      const rows = db
        .prepare(
          `SELECT r.body, m.reportId, m.orgId, m.projectId, m.releaseTag, m.tagsJson, m.notes, m.isBaseline, m.provenance, m.createdAt
           FROM reports r
           LEFT JOIN report_meta m ON m.reportId = r.id
           ORDER BY r.seq DESC
           LIMIT ?`,
        )
        .all(reportRetention);
      const query = q.trim().toLowerCase();
      return rows
        .map((row) => {
          const report = JSON.parse(row.body);
          const meta = row.reportId
            ? mapMeta(row, defaultOrgId)
            : {
                reportId: report.id,
                orgId: defaultOrgId,
                projectId: DEFAULT_PROJECT_ID,
                releaseTag: '',
                tags: [],
                notes: '',
                isBaseline: false,
                provenance: report.config?.target === 'app' ? 'opted_in_local_app' : 'synthetic_fixture',
                createdAt: report.started,
              };
          return { report, meta };
        })
        .filter(({ report, meta }) => {
          if (orgId && meta.orgId !== orgId) return false;
          if (projectId && meta.projectId !== projectId) return false;
          if (target && report.config?.target !== target) return false;
          if (pass === 'true' && report.metrics?.pass !== true) return false;
          if (pass === 'false' && report.metrics?.pass !== false) return false;
          if (tag && !meta.tags.includes(tag) && meta.releaseTag !== tag) return false;
          if (query) {
            const hay = [
              report.id,
              report.actor,
              report.config?.target,
              report.config?.pattern,
              meta.releaseTag,
              meta.notes,
              ...(meta.tags || []),
            ]
              .filter(Boolean)
              .join(' ')
              .toLowerCase();
            if (!hay.includes(query)) return false;
          }
          return true;
        });
    },
    upsertReportMeta(actor, orgId, reportId, patch) {
      return transaction(() => {
        const exists = db.prepare('SELECT id, body FROM reports WHERE id=?').get(reportId);
        if (!exists) {
          const err = Error('Report not found.');
          err.userError = true;
          err.status = 404;
          throw err;
        }
        const existingRow = db.prepare('SELECT * FROM report_meta WHERE reportId=?').get(reportId);
        if (existingRow && existingRow.orgId !== orgId) {
          const err = Error('Cannot modify report belonging to another organisation.');
          err.userError = true;
          err.status = 403;
          throw err;
        }
        const parsed = JSON.parse(exists.body);
        const current = mapMeta(existingRow, orgId);
        const next = {
          orgId,
          projectId: patch.projectId ?? current.projectId,
          releaseTag: patch.releaseTag ?? current.releaseTag,
          tags: patch.tags ?? current.tags,
          notes: patch.notes ?? current.notes,
          isBaseline: patch.isBaseline ?? current.isBaseline,
          provenance:
            existingRow?.provenance ||
            (parsed.config?.target === 'app' ? 'opted_in_local_app' : 'synthetic_fixture'),
          createdAt: existingRow?.createdAt || new Date().toISOString(),
        };
        db.prepare(
          `INSERT OR REPLACE INTO report_meta(reportId,orgId,projectId,releaseTag,tagsJson,notes,isBaseline,provenance,createdAt)
           VALUES (?,?,?,?,?,?,?,?,?)`,
        ).run(
          reportId,
          next.orgId,
          next.projectId,
          next.releaseTag,
          JSON.stringify(next.tags),
          next.notes,
          next.isBaseline ? 1 : 0,
          next.provenance,
          next.createdAt,
        );
        event(actor, 'report.meta.updated ' + (next.releaseTag || reportId), reportId);
        return mapMeta(db.prepare('SELECT * FROM report_meta WHERE reportId=?').get(reportId), orgId);
      });
    },
    deleteReport(actor, orgId, reportId) {
      return transaction(() => {
        const exists = db.prepare('SELECT id FROM reports WHERE id=?').get(reportId);
        if (!exists) {
          const err = Error('Report not found.');
          err.userError = true;
          err.status = 404;
          throw err;
        }
        const meta = db.prepare('SELECT orgId FROM report_meta WHERE reportId=?').get(reportId);
        const ownerOrg = meta?.orgId || defaultOrgId;
        if (ownerOrg !== orgId) {
          const err = Error('Cannot delete report belonging to another organisation.');
          err.userError = true;
          err.status = 403;
          throw err;
        }
        db.prepare('DELETE FROM reports WHERE id=?').run(reportId);
        db.prepare('DELETE FROM report_meta WHERE reportId=?').run(reportId);
        event(actor, 'report.deleted', reportId);
        return { deleted: true, id: reportId };
      });
    },

    // Sessions
    createSession({ id, tokenHash, orgId, actor, sub, role, provider, ttlSeconds = 3600 }) {
      return transaction(() => {
        const now = Date.now();
        db.prepare(
          `INSERT INTO sessions(id,tokenHash,orgId,actor,sub,role,provider,createdAt,expiresAt,revokedAt)
           VALUES (?,?,?,?,?,?,?,?,?,NULL)`,
        ).run(id, tokenHash, orgId, actor, sub || actor, role, provider, new Date(now).toISOString(), now + ttlSeconds * 1000);
        event(actor, 'auth.session.created ' + provider, id);
        return { id, orgId, actor, role, provider, expiresAt: now + ttlSeconds * 1000 };
      });
    },
    getSessionByHash(tokenHash) {
      const row = db.prepare('SELECT * FROM sessions WHERE tokenHash=?').get(tokenHash);
      if (!row || row.revokedAt || row.expiresAt <= Date.now()) return null;
      return row;
    },
    listSessions(orgId) {
      return db
        .prepare(
          'SELECT id, orgId, actor, sub, role, provider, createdAt, expiresAt, revokedAt FROM sessions WHERE orgId=? ORDER BY createdAt DESC LIMIT 100',
        )
        .all(orgId);
    },
    revokeSession(actor, orgId, id) {
      return transaction(() => {
        const row = db.prepare('SELECT * FROM sessions WHERE id=? AND orgId=?').get(id, orgId);
        if (!row) {
          const err = Error('Session not found.');
          err.userError = true;
          err.status = 404;
          throw err;
        }
        db.prepare('UPDATE sessions SET revokedAt=? WHERE id=? AND orgId=?').run(Date.now(), id, orgId);
        event(actor, 'auth.session.revoked ' + row.actor, id);
        return { revoked: true, id };
      });
    },

    // Telemetry imports
    saveTelemetry(actor, orgId, { projectId = DEFAULT_PROJECT_ID, runId = null, source, samples, summary }) {
      return transaction(() => {
        const id = randomUUID();
        const now = new Date().toISOString();
        db.prepare(
          `INSERT INTO telemetry_imports(id,orgId,projectId,runId,source,importedAt,samplesJson,summaryJson)
           VALUES (?,?,?,?,?,?,?,?)`,
        ).run(id, orgId, projectId, runId, source, now, JSON.stringify(samples), JSON.stringify(summary));
        event(actor, 'telemetry.imported ' + source, runId || id);
        return { id, orgId, projectId, runId, source, importedAt: now, samples, summary };
      });
    },
    listTelemetry(orgId, runId = null) {
      const rows = runId
        ? db
            .prepare('SELECT * FROM telemetry_imports WHERE orgId=? AND runId=? ORDER BY importedAt DESC LIMIT 50')
            .all(orgId, runId)
        : db
            .prepare('SELECT * FROM telemetry_imports WHERE orgId=? ORDER BY importedAt DESC LIMIT 50')
            .all(orgId);
      return rows.map((r) => ({
        id: r.id,
        orgId: r.orgId,
        projectId: r.projectId,
        runId: r.runId,
        source: r.source,
        importedAt: r.importedAt,
        samples: JSON.parse(r.samplesJson),
        summary: JSON.parse(r.summaryJson),
      }));
    },

    // Report schedules
    saveSchedule(actor, orgId, input) {
      return transaction(() => {
        const id = randomUUID();
        const now = new Date().toISOString();
        const nextRunAt = input.enabled ? nextScheduleTime(input.cadence) : null;
        db.prepare(
          `INSERT INTO report_schedules(id,orgId,projectId,name,cadence,format,enabled,lastRunAt,nextRunAt,createdBy,createdAt)
           VALUES (?,?,?,?,?,?,?,NULL,?,?,?)`,
        ).run(id, orgId, input.projectId, input.name, input.cadence, input.format, input.enabled ? 1 : 0, nextRunAt, actor, now);
        event(actor, 'schedule.created ' + input.name, id);
        return db.prepare('SELECT * FROM report_schedules WHERE id=?').get(id);
      });
    },
    listSchedules(orgId) {
      return db
        .prepare('SELECT * FROM report_schedules WHERE orgId=? ORDER BY createdAt DESC')
        .all(orgId)
        .map((r) => ({ ...r, enabled: Boolean(r.enabled) }));
    },
    markScheduleRun(actor, orgId, id) {
      return transaction(() => {
        const row = db.prepare('SELECT * FROM report_schedules WHERE id=? AND orgId=?').get(id, orgId);
        if (!row) {
          const err = Error('Schedule not found.');
          err.userError = true;
          err.status = 404;
          throw err;
        }
        const now = new Date();
        db.prepare('UPDATE report_schedules SET lastRunAt=?, nextRunAt=? WHERE id=? AND orgId=?').run(
          now.toISOString(),
          nextScheduleTime(row.cadence, now),
          id,
          orgId,
        );
        event(actor, 'schedule.triggered ' + row.name, id);
        const updated = db.prepare('SELECT * FROM report_schedules WHERE id=?').get(id);
        return { ...updated, enabled: Boolean(updated.enabled) };
      });
    },
    deleteSchedule(actor, orgId, id) {
      return transaction(() => {
        const row = db.prepare('SELECT * FROM report_schedules WHERE id=? AND orgId=?').get(id, orgId);
        if (!row) {
          const err = Error('Schedule not found.');
          err.userError = true;
          err.status = 404;
          throw err;
        }
        db.prepare('DELETE FROM report_schedules WHERE id=? AND orgId=?').run(id, orgId);
        event(actor, 'schedule.deleted ' + row.name, id);
        return { deleted: true, id };
      });
    },
  };
}
