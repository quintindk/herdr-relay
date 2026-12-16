# Herdr Relay 1.2.0

16 December 2026

Relay reconnects to OpenCode after a restart without replaying prompts. Scheduled
headless workers can delegate and message other agents, and the Relay Board adds
keyboard paging across its lists, pickers and dialogues.

## Changes

- **Restart recovery:** Relay rediscovers the OpenCode loopback endpoint on
  startup, a refused connection or HTTP `401`. Concurrent callers share the
  probe. Relay rotates changed credentials atomically in a file with mode
  `0600`, reattaches to the same session with open work, and restarts its own
  headless runtimes without resending prompts. The OpenCode terminal interface
  reconnects on `server.connected`. Matrix appservice bind retries keep the
  backend application programming interface online when the address is not ready.
- **Schedules and messages:** Headless schedules can delegate without a task,
  wait for children, delay and review results. Each occurrence allows 16
  children at one level and 32 automatic waits. Child waits expire after 15
  minutes, with a retry for clock skew. Headless chats receive peer and owner
  messages without granting idle notices Model Context Protocol (MCP) or shell
  access. Workers can message the owner, spawn agents within trusted roots,
  use authorised `relay_cli` task and read operations, and attach task files.
- **Approvals and collaboration:** Owners and node operators can decide grants
  directly from a verified human turn, including via Matrix during a rolling
  upgrade. Parents can review children without a separate review grant. Edit a
  local headless `SKILL.md` directly or use a formal contract update, which also
  supports remote workers. Fresh interactive spawns no longer need preparation
  repair. Reuse an explicit spawn key to retry without creating another agent.
  Peer threads can stay open for replies, and tools generate optional keys.
- **Fleet housekeeping:** Relay periodically archives stale agents without
  deleting them and revokes automatic trusted-root grants when an agent is
  deleted. Matrix retains up to 400 recent inbox question routes. Task comments
  that share a timestamp sort in a stable order.
- **Relay Board:** Use `PgUp`/`PgDn`, `Ctrl+U`/`Ctrl+D`, `Home`/`End` and `g`/`G`
  in Tasks, Agents, Inbox, Schedule and Grants, as well as agent pickers and
  detail and dialogue windows. The shortcuts leave text entry alone.
- **Packages and upgrades:** Release checks target OpenCode `2.5.1` and verify
  package contents separately from live checks. Production dependency audits
  run in release checks rather than during local staging. New upgrades no longer
  defer plugin reload for a separate decision. Deferred `1.1.0` upgrades can
  still be resumed, and the scheduled delegation rollback checks remain in place.

## Upgrade

Upgrade the backend, participating nodes and OpenCode plugins using the
[service upgrade procedure](https://github.com/quintindk/herdr-relay/blob/v1.2.0/docs/service-upgrades.md).
Activating the CLI alone does not update running services or plugins.

The protocol remains `relay/0.2`. SQLite schema versions remain backend `2` and
node `1`. No schema migration is required.
