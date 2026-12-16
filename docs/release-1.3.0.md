# Herdr Relay 1.3.0

16 December 2026

Relay stores operational memory across machines. Agents can save and search
facts, decisions and task notes. The Relay Board and Web Console let the owner
review, pin and remove entries.

## Changes

- **Operational memory:** Relay keeps entries in `memory.sqlite` beside the
  backend database. The sidecar uses mode `0600`, write-ahead logging and schema
  `1`. Full-text search uses SQLite FTS5 with BM25 ranking. Entries hold up to
  500 characters. Reusing a scope and key updates the entry in place. Relay
  expires entries at their expiry time and prunes task memory when tasks close.
- **Scope and secrets:** Memory has owner, agent, domain and task scopes. Agents
  use per-agent `memoryDomains` allow and deny lists for domain access. Task
  memory is limited to participants and creators, including `1.2.0` headless
  creators identified by an unambiguous `task.create` event. Relay rejects
  common secrets at more than one layer without echoing their values. Use a
  vault pointer such as `bw:item/...` instead.
- **Agent tools:** Four Model Context Protocol (MCP) tools let interactive and
  headless agents list, search, write and delete entries, including during idle
  notices. Pinned interactive agents receive pinned context by default. Headless
  and ephemeral agents default to `off`. Boot context is limited to 20 items
  and 2,000 characters, including a one-line index of non-pinned entries. Turns
  continue if context is unavailable. Readiness probes cannot write memory.
- **Relay Board and Web Console:** Use the sixth Relay Board tab to filter by
  status, pin and scope, search with `/`, and load more results with `m`. Use
  `a` to approve, `p` to pin and `x` to delete after confirmation. The Web Console
  supports live search, filters, inline edits with a character counter and
  server-rendered forms. Live refresh keeps the loaded range and selection.
- **Memory interfaces:** The backend advertises `features.operationalMemory`
  and serves `/v1/memories*`. Node endpoints limit agent access to the active
  receiver and invalidate cached boot context on changes. Use
  `herdr-relay native memory` to list, search, put, approve, pin or delete entries.
- **Headless grants:** Subagent and background wake-ups from a local human turn
  or a positively marked Matrix owner turn can grant and revoke headless access.
  Matrix peer hops, unmarked Matrix turns and Relay notices remain blocked.
  `relay_cli` still requires a verified operator context for operator commands.

## Upgrade

Upgrade the backend, participating nodes and OpenCode plugins using the
[service upgrade procedure](https://github.com/quintindk/herdr-relay/blob/v1.3.0/docs/service-upgrades.md).
Activating the CLI alone does not update running services or plugins.

The protocol remains `relay/0.2`. SQLite schema versions remain backend `2` and
node `1`. No schema migration is required. Back up `memory.sqlite` separately
alongside `backend.sqlite` using the [operational memory backup and restore procedure](https://github.com/quintindk/herdr-relay/blob/v1.3.0/docs/operational-memory.md).
