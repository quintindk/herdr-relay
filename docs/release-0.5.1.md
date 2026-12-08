# Herdr Relay 0.5.1

8 December 2026

Fixes stalled deliveries and scheduled runs, simplifies headless management,
and frees names and capacity held by stale interactive agents.

## Changes

- **Simpsons name pool:** `SIMPSONS_POOL` has 38 unique characters. Removed
  pinned `lenny`, `barney`, `otto` and `skinner`, and restored `frink` and `hibbert`.
- **Notice delivery (REL-456):** An unconfirmed notice moves to `expired` once
  60 seconds have passed since Relay recorded its delivery intent, provided the
  receiving chat is idle and its inbox is empty. Relay does not resend it. Peer
  messages that expire are reported as blocked. Expired and conflicted notices
  no longer hold up later notices, work or run-result deliveries on that chat.
- **Headless management (REL-457):** Coordinators and operators can manage
  headless workers across the owner's joined nodes, including from a standalone
  operator CLI without `OPENCODE_SESSION_ID`. Results route consistently to
  cross-node requesters. One `agent.delete` command tears down the worker.
- **Stuck scheduled runs (REL-461):** Anchored reverse tail snapshots support
  OpenCode sessions over 10,000 messages. Bounded conflict and observation
  timeouts let occurrences settle, with reconciliation when cancellation wins
  the race. Deleting a headless worker cancels outstanding scheduled executions
  and their materialised tasks.
- **Interactive receiver recovery (REL-463):** OpenCode `projectID` drift no
  longer causes false `unknown` availability when `(sessionId, directory,
  createdAt)` is unchanged. Relay accepts omitted `interactive_ready` on live
  Herdr panes, resolves checkpoint `driverSocket` on managed nodes and reuses
  live same-session receivers on `instance: "ensure"` refresh.
- **Interactive presence and age-out:** Each joined node checks its own live
  Herdr sockets and reads OpenCode `time.updated`. An interactive agent confirmed
  outside the reporting node's live Herdr sockets shows as `Offline` after more
  than one inactive day. After seven days, Relay automatically deletes eligible
  non-pinned agents if node and agent presence are fresh. This frees display
  names and `maxAgents` slots without removing history. Historical `ready`
  preparations no longer block name reuse.

## Upgrade

Upgrade the backend, participating nodes and OpenCode plugins using the
[service upgrade procedure](https://github.com/quintindk/herdr-relay/blob/v0.5.1/docs/service-upgrades.md).
Activating the CLI alone does not update running services or plugins.

After upgrade, the node automatically rechecks previously stuck `observing`
notices. If delivery is still unconfirmed and the timeout and idle conditions
are met, the notice expires and the queue moves on without manual intervention.

The protocol remains `relay/0.2`. SQLite schema versions remain backend `2` and
node `1`. No schema migration is required.
