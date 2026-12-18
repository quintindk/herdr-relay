# Herdr Relay 1.4.1

18 December 2026

Serves a fleet-wide pool for ephemeral agent names and adds Bart Simpson to
the Matrix voice roster.

## Changes

- **Fleet-wide name pool:** `GET /v1/name-pool` reads the optional
  `${stateDir}/name-pool.json` (`{ pool?, exclude? }`) on each request. Changes
  take effect without restarting the backend. The pool excludes the names and
  Matrix usernames of live pinned and standing agents across the fleet.
- **Interactive spawning:** Nodes query `/v1/name-pool` when selecting an
  ephemeral name. With older backends, they read a bounded number of
  `/v1/agents` pages and apply exclusions locally. `bart` is no longer in the
  default `SIMPSONS_POOL`.
- **Matrix voice personas:** `bart` (Bart Simpson) is the eleventh built-in
  voice persona.

## Upgrade

Upgrade the backend and participating nodes using the
[service upgrade procedure](https://github.com/quintindk/herdr-relay/blob/v1.4.1/docs/service-upgrades.md).

The protocol remains `relay/0.2`. SQLite schema versions remain backend `2` and
node `1`. No schema migration is required.
