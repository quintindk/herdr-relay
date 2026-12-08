# Herdr Relay 0.5.1

8 December 2026

Syncs the Simpsons name pool with the pinned fleet roster and fixes notice
head-of-line blocking.

## Changes

- Removed `lenny`, `barney` and `otto` from `SIMPSONS_POOL` because they are
  pinned per-machine scratch agents. Removed `hibbert` because it is pinned for
  Scriptorium.
- Restored `frink`, bringing the pool to 38 unique characters. Unit tests
  assert the pool size, uniqueness, `frink`'s inclusion and the exclusion of
  pinned names.
- An unconfirmed notice expires once 60 seconds have passed since its native
  delivery intent was recorded, provided the receiving chat is idle and its
  inbox is empty. Relay does not resend it. Peer messages that expire are
  reported as blocked. Expired and conflicted notices no longer hold up later
  notices, executions, scheduled runs or run-result deliveries on the same chat.

## Upgrade

Upgrade the backend, participating nodes and OpenCode plugins using the
[service upgrade procedure](https://github.com/quintindk/herdr-relay/blob/v0.5.1/docs/service-upgrades.md).
Activating the CLI alone does not update running services or plugins.

After upgrade, the node automatically rechecks previously stuck `observing`
notices. If delivery is still unconfirmed and the timeout and idle conditions
are met, the notice expires and the queue moves on without manual intervention.

The protocol remains `relay/0.2`. SQLite schema versions remain backend `2` and
node `1`. No schema migration is required.
