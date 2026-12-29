# Roadmap

## Completed in v2.3.0
- Versioned SQLite migrations and PostgreSQL migration kit
- Multi-org/project tenancy, 5-role RBAC, and cross-org isolation tests
- OIDC discovery, PKCE helpers, Entra ID compatibility, JWKS rotation, sessions, and service identities
- Executive overview, trend charts, latency histograms, baseline comparisons, regression detection, printable HTML reports, and sanitized HAR waterfall
- Prometheus exporter, OTel-compatible traces, redacted JSON logs, server telemetry correlation, and Grafana/OTel config templates

## Future Milestones
- **Live PostgreSQL Runtime Adapter**: Native pooled PostgreSQL storage backend implementing the `store.js` interface alongside `db/postgres-schema.sql` for multi-host active-active HA.
- **Automated Scheduled Report Delivery**: Background cron worker + SMTP/webhook delivery for `report_schedules` records.
- **Browser SSO Redirect UX**: First-class browser sign-in button wired to a live corporate OIDC / Entra ID tenant once qualified.
- **Live Public-Domain Testing Assessment**: Requires a separate safety, legal, and authorisation architecture review before any change to `engine.js` boundaries (`CLAUDE.md §3`).
- **Domain Verification Management Expansions**: Deferred per workspace rule; revisit only if explicitly requested by the project owner.
