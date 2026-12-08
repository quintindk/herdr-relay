# Herdr Relay 0.5.1

8 December 2026

Syncs the Simpsons name pool for ephemeral agents with the pinned fleet roster.

## Changes

- Removed `lenny`, `barney` and `otto` from `SIMPSONS_POOL` because they are
  pinned per-machine scratch agents. Removed `hibbert` because it is pinned for
  Scriptorium.
- Restored `frink`, bringing the pool to 38 unique characters. Unit tests
  assert the pool size, uniqueness, `frink`'s inclusion and the exclusion of
  pinned names.

## Upgrade

Upgrade the backend, participating nodes and OpenCode plugins using the
[service upgrade procedure](https://github.com/quintindk/herdr-relay/blob/v0.5.1/docs/service-upgrades.md).
Activating the CLI alone does not update running services or plugins.

The protocol remains `relay/0.2`. SQLite schema versions remain backend `2` and
node `1`. No schema migration is required.
