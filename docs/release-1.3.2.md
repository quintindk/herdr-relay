# Herdr Relay 1.3.2

16 December 2026

Fixes overlong `schedule.ask` command keys that could wedge headless contract
activation, makes `invalid_key` outbox refusals cleanly recoverable, and removes
`frink` from the ephemeral Simpsons name pool.

## Changes

- **Bounded `schedule.ask` keys:** Scheduled questions now hash their command
  key as `schedule-question:<sha256>` (82 characters), preventing long
  occurrence IDs, run IDs, and caller keys from overflowing the backend's
  256-character limit.
- **Recoverable `invalid_key` refusals:** HTTP `400` `invalid_key` (on any
  action) and `schedule.ask` transactional validation errors now record as
  definitive refusals (`applied: false`, `effectsUncertain: false`).
  `definitivePublicationRefusal()` also recognises structurally invalid keys on
  legacy wedged `conflict`/`uncertain` outbox rows so headless contract
  activation unblocks and `herdr-relay native node recover publication` can
  abandon them.
- **Ephemeral name pool:** Removed `frink` from `SIMPSONS_POOL` after its
  promotion to a pinned role persona.

## Upgrade

Upgrade the backend and participating nodes using the
[service upgrade procedure](https://github.com/quintindk/herdr-relay/blob/v1.3.2/docs/service-upgrades.md).

The protocol remains `relay/0.2`. SQLite schema versions remain backend `2` and
node `1`. No schema migration is required.
