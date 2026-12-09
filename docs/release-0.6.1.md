# Herdr Relay 0.6.1

9 December 2026

Removes routine Matrix chat noise and streams 1:1 DM replies into the main
timeline by default.

## Changes

- **Cleaner Matrix rooms:** Suppress per-step `usage` (`in / out / $...`) and
  `message.stop` (`— end of turn —`) messages by default. Multi-agent `@mention`
  completion routing, the four-hop cap and gapless `dev.heddle.agent.v1` sequence
  numbers are unchanged. Set `emitUsage` or `emitTurnStop` in `matrix.json` to
  opt in to either message type independently.
- **Flat 1:1 Matrix DMs:** Stream replies, tool cards and approvals directly
  into the main DM timeline by default instead of opening a Matrix thread for
  each OpenCode session. Replies to the owner's explicit thread messages stay
  in that thread. After an `/attach` rebind, replies continue in the same DM
  timeline with the new `session_id`. Set `threadPerSession: true` in
  `matrix.json` to opt in to per-session threads for `heddle` TUI panes.

## Upgrade

Upgrade the backend, participating nodes and OpenCode plugins using the
[service upgrade procedure](https://github.com/quintindk/herdr-relay/blob/v0.6.1/docs/service-upgrades.md).
Activating the CLI alone does not update running services or plugins.

The protocol remains `relay/0.2`. SQLite schema versions remain backend `2` and
node `1`. No schema migration is required.
