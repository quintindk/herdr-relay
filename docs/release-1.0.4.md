# Herdr Relay 1.0.4

10 December 2026

Manage an agent's Matrix access from Element, OpenCode, the Web Console or the
Relay Board.

## Changes

- **Matrix disconnect, shared-room cleanup and re-invite:** Leaving an agent's
  direct chat in Element or sending `/disconnect` disables Matrix access
  (`agent.remote` with `enabled: false`) and stops node streaming. Disabling,
  archiving or deleting an agent makes it leave shared multi-agent rooms.
  Pending exits survive restarts (`pendingLeaves`), and direct chat history is
  preserved. Re-enabling access re-invites the owner to the existing chat, even
  after a restart, without creating a duplicate room.
- **OpenCode `/matrix` command and sidebar status:** Use `/matrix` alongside
  `/enrol` and `/attach` to toggle Matrix access for the attached agent. When
  Matrix is configured, the attachment sidebar shows the synced state as
  `Matrix: @<slug>` or `Matrix: off`.
- **Web Console and Relay Board TUI toggles:** The human SPA and agent HTML
  console use `POST /api/agents/:id/remote` for their Enable and Disable Matrix
  controls. Press `m` on the Relay Board Agents tab to toggle access for the
  selected agent. Matrix toggles support exact `.` and `..` agent IDs in the
  Board, CLI and Web API.

## Upgrade

Upgrade the backend, participating nodes and OpenCode plugins using the
[service upgrade procedure](https://github.com/quintindk/herdr-relay/blob/v1.0.4/docs/service-upgrades.md).
Activating the CLI alone does not update running services or plugins.

The protocol remains `relay/0.2`. SQLite schema versions remain backend `2` and
node `1`. No schema migration is required.
