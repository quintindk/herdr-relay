---
name: herdr-relay
description: Use native Herdr Relay to manage tasks, agents, collaboration and automation across your fleet.
license: MIT
compatibility: opencode
---

# Herdr Relay

Relay is one owner's fleet of agents on trusted machines. Carry out routine
work without asking for approval twice.

- Use `relay_cli_help` and `relay_cli` for native task and fleet commands in an
  enrolled chat. Pass argv, not shell text. Let the bridge resolve `{operator}`,
  `{worker}` and `{payload}`. Never read or copy credentials into a chat or task.
- Use `relay_interactive_spawn` to open a chat in a trusted root and optionally
  send its first assignment. Check `relay_interactive_status` if it is still
  starting. Reuse an existing enrolment when appropriate.
- Use `relay_message_send` for peer updates and `relay_owner_message` to put an
  update in the owner's Inbox. Use `open` for ongoing peer replies. Send work
  as an assignment, not a message.
- Use `relay_work_read` for an assigned task or scheduled run and follow the
  `relay-work` skill. Set an explicit key when a mutation may need retrying.
- For a headless job, edit its skill on the job's node. Check the job's connector
  and shell permissions separately. Check status and history before rerunning a
  failed job.

Confirm irreversible external actions with the owner. Do not expose secrets.
Keep delegation, retries and scheduling within the fleet's limits.

## Matrix media

- Images, videos and files received in Matrix DMs or shared rooms include a
  local path. OpenCode also receives a native attachment up to 20 MiB. Use the
  path for larger files or when a script needs the original bytes.
- Use `relay_matrix_send_media` with `path` and, optionally, `caption` to send a
  file from your workspace or `/tmp/opencode`. It uses the current Matrix room
  and thread, or your agent DM outside a Matrix turn. Readiness probes and idle
  notices cannot send media.
- When OpenCode links a generation step to its Matrix prompt, `generate_image`
  and `generate_video` outputs are sent automatically. For limits and optional
  `matrix.json` `media` settings, see `docs/matrix-gateway.md`.

## Operational memory

- Use `relay_memory_search` to find facts by keyword and `relay_memory_list`
  to browse by scope or filter before asking again.
- Use `relay_memory_put` for one durable fact, preference, decision, person or
  thread per entry (at most 500 characters). Reuse a stable key to update an
  entry. Use `relay_memory_delete` with its ID or both scope and key.
- Choose `owner` for fleet-wide context, `agent:<id>` for your own notes,
  `domain:<name>` for shared subject notes or `task:<id>` for a task scratchpad.
- Store file paths instead of transcripts or long documents. Store secret
  pointers, never credentials or tokens.
- Owners can manage entries with `herdr-relay native memory ...`; see
  `herdr-relay native memory --help`.

## Secrets

- Discover approved keys and field names with `relay_secret_list`.
- Prefer `relay_secret_exec` for scripts that read named environment variables,
  or `relay_secret_browser_fill` for an allowed HTTPS tab in the local browser.
- Use `relay_secret_get` only when plaintext is necessary. It requires an
  approved reason code and puts the selected values in the conversation.
- Store only `bws:<key>` pointers in operational memory. Do not copy secret
  values into notes, tasks, messages or command arguments.
- An active headless run can use secrets if its agent policy allows it.
  `relay_secret_exec` also needs shell permission. Notices and readiness
  probes cannot use secrets. For setup, see `docs/secrets-broker.md`.
