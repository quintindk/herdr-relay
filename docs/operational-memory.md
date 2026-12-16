# Operational memory

Relay stores cross-machine facts, preferences, decisions, people and task notes
in `memory.sqlite` beside the backend database. The sidecar uses SQLite FTS5
with BM25 ranking across keys, content and tags. Search uses keywords, not
embeddings. An entry holds at most 500 characters. Reusing the same scope and
key updates the entry in place.

| Scope | Agent access |
| --- | --- |
| `owner` | All enrolled agents. Entries are active unless explicitly proposed. |
| `agent:<id>` | The named agent only. |
| `domain:<name>` | Agents permitted by their `memoryDomains` setting. |
| `task:<id>` | Agents participating in that task or its parent or child. |

The owner can manage all scopes. `memoryDomains` accepts optional `allow` and
`deny` lists of domain names. A non-empty `allow` list restricts access to
those names, and `deny` always wins.

`memoryInject: 'pinned'` adds up to 20 active, pinned entries from `owner` and
the agent's own scope to its OpenCode turn. A one-line index of non-pinned keys
and tags from readable scopes counts towards the 2,000-character total.
Pinned interactive agents default to `pinned`. Headless and unpinned agents
default to `off` and can still search or list entries. Set these options on
`agent.lifecycle`. Active enrolled chats receive a short memory habit
instruction even when injection is off or boot context is unavailable.
Relay does not inject memory into headless readiness turns, and those probes
cannot change memory.

Keep one useful item per entry. Refer to long documents by path and to secrets
by vault pointer. The store rejects common secret patterns, but the guard does
not replace checking what you write. An entry expires as soon as its timestamp
is equal to or earlier than the current time (`expires_at <= now()`). Relay
prunes expired entries periodically and removes task entries when their task
is done or cancelled.

## Backup and restore

`herdr-relay native backend backup` backs up `backend.sqlite` only. Back up
the memory sidecar separately with SQLite's online backup command. Set
`STATE_DIR` to the backend state directory and `BACKUP` to a private backup
directory. Use a fresh backup path.

```sh
umask 077
sqlite3 "$STATE_DIR/memory.sqlite" ".backup '$BACKUP/memory.sqlite'"
```

Stop the backend before restoring. Run as the backend service user so the
restored file remains accessible to it, then restart the backend.

```sh
umask 077
sqlite3 "$STATE_DIR/memory.sqlite" ".restore '$BACKUP/memory.sqlite'"
chmod 0600 "$STATE_DIR/memory.sqlite"
```

## Tools and CLI

Enrolled OpenCode chats, including headless notice turns, use:

- `relay_memory_put` to create or update an entry.
- `relay_memory_search` to search by keyword with optional filters.
- `relay_memory_list` to browse, filter and page through entries.
- `relay_memory_delete` to remove one entry by ID or by scope and key.

With an owner or node operator context, run `herdr-relay native memory` with
`list`, `search`, `put`, `approve`, `pin` or `delete`. `approve` promotes an
entry from proposed to active. `pin ID --unpin` removes a pin. Run
`herdr-relay native memory --help` for arguments and context options.
