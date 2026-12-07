# Herdr Relay 0.4.0

7 December 2026

Diagnose slow operations across Relay without recording task content. This
release also cuts database work for schedule publication, Native Board refreshes
and idle receiver polling.

## Observability

OpenTelemetry is off by default. When off, Relay does not load the SDK, collect
telemetry or start an exporter. When enabled, traces carry W3C `traceparent` and
`tracestate` across backend HTTP, `node.sock`, the CLI, Native Board and OpenCode
plugins. Rate, error and duration (RED) metrics, SQLite slow-query and N+1
diagnostics, and correlated structured logs help locate delays.

| Variable | Purpose |
| --- | --- |
| `RELAY_TELEMETRY=1` | Enable instrumentation explicitly. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Enable telemetry and send traces and metrics to an OTLP/HTTP collector. |
| `RELAY_TELEMETRY_FILE` | Enable telemetry and write traces, metrics and structured logs to a private local NDJSON file. |
| `RELAY_SLOW_QUERY_MS` | Set the slow-query threshold in milliseconds. The default is `10`. |

Relay exports only allowlisted diagnostic fields. It excludes credentials,
prompts, task and message content, request and response bodies, and SQL parameter
values. Use `node scripts/telemetry-report.mjs /private/relay-telemetry.ndjson` in
the release package or source checkout to summarise local telemetry.

## Performance and reliability

- Enrolment listing and receiver preparation use indexed open-work lookups and
  single-pass schedule queries instead of scanning work history per enrolment.
- Schedule publication looks up exact installation revisions without repeatedly
  scanning history. The first lookup of an unindexed legacy revision can still
  read `changes`.
- Occurrence and notification pages batch result-delivery reads instead of
  issuing one query per item.
- Incomplete native snapshots back off per work item or occurrence without
  blocking unrelated work or weakening admission and cancellation guarantees.
  Daemon tick phases handle failures independently, and agent heartbeat and
  advertisement checks use bounded concurrency and cached revisions.
- Unchanged receiver refreshes skip binding reloads. Changed refreshes batch
  settings reads and isolate binding-load failures. The node uses state indexes
  for active outbox and notice lookups.

Measured on an isolated benchmark fixture with 100,000 history rows:

| Operation | Result |
| --- | --- |
| `schedule.publish` | Median latency fell from 195.45 ms to 3.34 ms (−98.3%). |
| Occurrence and notification pages | 102 → 3 SQL queries per 100-item page. |
| Native Board refresh | 1,397 → 110 SQL queries per refresh. |
| Warm `refreshReceivers()` | 243 → 1 SQL query per unchanged refresh. |
| Heartbeat cycle for 30 agents | 9.65× faster at the median over a simulated 200 ms backend round trip. |

## Upgrade

Upgrade the backend, participating nodes and OpenCode plugins using the
[service upgrade procedure](https://github.com/quintindk/herdr-relay/blob/v0.4.0/docs/service-upgrades.md).
Activating the CLI alone does not update running services or plugins.

The protocol remains `relay/0.2`. SQLite schema versions remain backend `2` and
node `1`. The additive `schedule_revisions` table needs no startup scan of
backend history. Existing node journals build missing indexes once on first
startup, then reuse them. Neither addition requires deleting or rewriting history.

If an installation still has large pre-0.3.1 databases, review the
[offline compaction procedure](https://github.com/quintindk/herdr-relay/blob/v0.4.0/docs/maintenance-recovery.md#offline-database-compaction)
before taking upgrade snapshots. Compaction is not required for 0.4.0.
