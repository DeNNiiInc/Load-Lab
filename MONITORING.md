# Monitoring & Observability Guide

## Probes

| Endpoint | Auth | Behaviour |
| --- | --- | --- |
| `GET /health` | None (loopback + Host check) | `200 { status: "ok", version }` or `503` if SQLite write failed |
| `GET /ready` | None (loopback + Host check) | `200 { status: "ready", storageHealthy, schemaVersion }` or `503` during shutdown/degraded storage |

## Metrics & Prometheus

- `GET /api/metrics` (operator/admin): Returns uptime, denied credential count, storage health, run state, report/domain counts, audit count, schema version, and `runtime` (RSS/heap memory, CPU usage, event-loop delay mean/P99/max, API request counts and latency P95).
- `GET /api/metrics/prometheus` (operator/admin): Exports Prometheus `0.0.4` text format (`loadlab_uptime_seconds`, `loadlab_storage_healthy`, `loadlab_denied_credentials_total`, `loadlab_reports_total`, `loadlab_domains_total`, `loadlab_http_requests_total`, `loadlab_http_errors_total`, `loadlab_process_rss_bytes`, `loadlab_process_heap_used_bytes`, `loadlab_event_loop_delay_p99_ms`, `loadlab_http_latency_p95_ms`).

## Ready-to-Use Monitoring Configs (`monitoring/`)

- [monitoring/prometheus.yml](monitoring/prometheus.yml) — Scrape job config using a token file
- [monitoring/alert-rules.yml](monitoring/alert-rules.yml) — Alerts for degraded storage, event-loop stalls, denied credentials, and HTTP 5xx spikes
- [monitoring/grafana-dashboard.json](monitoring/grafana-dashboard.json) — Importable Grafana dashboard
- [monitoring/otel-collector.yaml](monitoring/otel-collector.yaml) — OpenTelemetry Collector pipeline

## Trace Spans & Structured Logging

- `GET /api/telemetry/traces?limit=50` (operator/admin): Returns up to 200 recent OTel-compatible request spans (`traceId`, `spanId`, `name`, `durationMs`, `status`, `attributes`).
- Structured JSON logs redact Bearer tokens, 64-char hex keys, and sensitive keys before emission.
- Set `LAB_AUDIT_LOG_FILE` to append signed/structured audit NDJSON lines to a protected file for SIEM ingestion.

## Authorised Server-Side Telemetry Correlation

Operators can import CPU, memory, event-loop delay, DB latency, and error-rate time series (JSON or CSV) via the **Monitoring** dashboard tab or `POST /api/telemetry` (up to 256 KiB). Load Lab stores sanitized samples scoped to the organisation and correlates peak utilisation against linked test runs.
