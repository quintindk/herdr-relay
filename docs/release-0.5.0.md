# Herdr Relay 0.5.0

7 December 2026

Realigns `herdr-relay` around a single-owner personal agent fleet model (`AGENTS.md`), removing legacy multi-tenant ceremony while retaining credential protection, explicit confirmation for irreversible external side effects, and bounded concurrency/recursion limits.

## Single-owner ergonomics

- **Concise tool prompts and wakeup notices:** Trimmed multi-paragraph compliance disclaimers from plugin tool descriptions, worker/agent instructions, and wakeup notices.
- **Herdr workspace rename sync:** `agent.rename` now syncs the attached Herdr workspace label (`workspace.rename`) once per `nameRevision` and fails non-fatally when Herdr is unavailable.
- **Unmuzzled headless workers:** Headless scheduled workers can delegate, message peers, inspect agents, and message the owner Inbox directly.
- **Durable push wakeups:** `runResultNotifications` defaults to `{ inbox: true, requester: true }` (with `requester: false` for reminders and requesterless schedules), queues durably across offline/busy/restart windows, and interactive dispatches automatically push completion, failure, and human-question wakeups back to `originConversation`.
- **Trusted-root auto-approval:** Interactive spawns inside a joined node's trusted `roots` auto-approve without per-folder Grants UI trips while preserving external-root refusal and `maxAgents` ceilings.
- **Single-call spawn + assign:** Added `relay_interactive_spawn` with server-generated IDs/keys, optional `ephemeral: true` (auto `<base>-<character>` Simpsons naming from a 41-character pool avoiding active names), optional `worktree: true` (`git worktree add`), and automatic `initialTask` dispatch on `ready`.
- **Agent lifecycle & auto-age-out:** Added `pinned`, `ephemeral`, `archivedAt`, `agent.lifecycle`, and `agent.age_out` (5-day ephemeral / 14-day idle defaults; pinned, scheduled, and active-work agents never age out). Archiving is non-destructive, frees capacity, hides from default `relay_agents` unless `includeArchived: true`, and supports reactivation or promotion.
- **Cross-machine owner operator scope:** Joined node operators belonging to the same owner can administer agents, renames, lifecycle, schedules, and grants across all joined nodes within each destination node's trusted roots.

## Upgrade

Upgrade the backend, participating nodes and OpenCode plugins using the
[service upgrade procedure](https://github.com/quintindk/herdr-relay/blob/v0.5.0/docs/service-upgrades.md).
Activating the CLI alone does not update running services or plugins.

The protocol remains `relay/0.2`. SQLite schema versions remain backend `2` and
node `1`. No schema migration is required.
