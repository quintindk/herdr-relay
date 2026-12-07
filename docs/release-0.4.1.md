# Herdr Relay 0.4.1

7 December 2026

Fresh nodes start from a backend snapshot, and nodes with a large backlog can
catch up without replaying all missed events. Interactive enrolment also
recovers cleanly when the backend confirms an agent was deleted.

## Node catch-up

- Use `GET /v1/snapshot` on fresh nodes instead of replaying `changes` from
  `seq=0`. Lagging nodes switch to a snapshot after five event pages if more
  pages remain.
- Snapshot reconciliation settles materialised published occurrences
  idempotently, preserves repair permission notices and refreshes cached closed
  questions.

## Interactive enrolment recovery

- During interactive attachment, re-enrolment and provisioning, mark the local
  agent record deleted only when the backend confirms deletion. Record the
  tombstone and refuse the exact attachment receipt in the same transaction.
- The CLI preserves HTTP status in its error response. A verified
  `410 agent_deleted` clears the matching TUI enrolment outbox entry. A `5xx`
  response leaves pending intent intact for reconciliation.

## Upgrade

Upgrade the backend, participating nodes and OpenCode plugins using the
[service upgrade procedure](https://github.com/quintindk/herdr-relay/blob/v0.4.1/docs/service-upgrades.md).
Activating the CLI alone does not update running services or plugins.

The protocol remains `relay/0.2`. SQLite schema versions remain backend `2` and
node `1`. No schema migration is required.

If an installation still has large pre-0.3.1 databases, review the
[offline compaction procedure](https://github.com/quintindk/herdr-relay/blob/v0.4.1/docs/maintenance-recovery.md#offline-database-compaction)
before taking upgrade snapshots. Compaction is not required for 0.4.1.
