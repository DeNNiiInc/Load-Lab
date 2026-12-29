# Architecture Decision Records (ADRs)

## ADR-001: Preserve Zero-Framework ESM & Minimal Dependency Footprint
- **Decision**: Keep pure Node.js 24+ ESM (`node:sqlite`, `node:http`, `node:crypto`, `node:perf_hooks`) with `jose` as the sole runtime dependency.
- **Rationale**: Zero supply-chain bloat, instant clean install (`npm ci --ignore-scripts`), deterministic CI on Node 24 and Node 26, and full compatibility with existing verification harnesses.

## ADR-002: Ignore Website/Domain Verification Expansion
- **Decision**: Defer all `CLAUDE.md §9` outstanding domain verification improvements and `DOMAIN-VERIFICATION.md` expansion. Preserve existing v2.2.0 `domains.js` and `#registry` intact.
- **Rationale**: Explicit workspace rule set by the project owner.

## ADR-003: Keep Workload Engine Strictly Loopback-Bounded
- **Decision**: Never modify `engine.js` to send traffic to public hosts or remove `X-Load-Lab: allow` opt-in enforcement.
- **Rationale**: Explicit safety boundary in both `CLAUDE.md §3` and workspace rules.

## ADR-004: Multi-Tenancy in SQLite + PostgreSQL Migration Path
- **Decision**: Add versioned transactional SQLite migrations (`migrations.js`) introducing `organizations`, `projects`, `memberships`, `report_meta`, `sessions`, `telemetry_imports`, and `report_schedules` with strict `orgId` enforcement in `tenancy.js` and `store.js`. Ship a relational `db/postgres-schema.sql` (including RLS templates) and an idempotent SQLite-to-PostgreSQL exporter (`db/migrate-sqlite-to-pg.mjs`).
- **Rationale**: Delivers immediate working multi-org/project isolation on single-host SQLite with zero external infra dependency, plus a concrete, tested migration path for multi-host enterprise PostgreSQL deployments.

## ADR-005: Standards-Based OIDC / Microsoft Entra ID Without Custom Crypto
- **Decision**: Use `jose` and Node `node:crypto` for PKCE (`S256`), JWKS key rotation with caching/cooldown, OIDC discovery (injectable `fetchImpl` for isolated testing), Entra ID `tid` and `groups`/`roles` mapping, server-side revocable sessions, and hashed service identities.
- **Rationale**: Meets enterprise identity requirements while preserving offline testability and backward compatibility with v2.2.0 static policy files.

## ADR-006: Zero-CDN Enterprise SaaS UI Redesign
- **Decision**: Extend the existing vanilla HTML/CSS/JS dashboard with Overview, Compare, Monitoring, and Admin views, plus Distribution tab, Resource Waterfall, and printable HTML/PDF executive reports using inline SVG and CSS tokens.
- **Rationale**: Preserves zero external requests (verified by Playwright), keeps all existing E2E selectors intact, avoids build-step complexity, and maintains light/dark WCAG AA contrast and `320px` mobile responsiveness.
