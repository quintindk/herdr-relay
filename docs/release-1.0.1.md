# Herdr Relay 1.0.1

9 December 2026

Completed OpenCode `!` shell commands no longer leave idle chats waiting for
another user prompt before Relay can admit work.

## Changes

- **Idle inbox admission:** Relay ignores queued shell output only when it
  matches a terminal `!` shell entry in the chat. This also applies to workspace
  relocation. Busy chats, queued user prompts, running shells and unmatched
  output still block admission.
- **Prompt observation:** OpenCode can flush that output into the transcript
  just before an execution, message, notice or scheduled-run prompt. Relay
  retains the verified shell ID at admission so observation can recognise it
  even if the matching shell entry is on an older transcript page. New shell
  commands and unmatched output still conflict. This exception does not apply
  to output flushed after Relay's prompt.

## Upgrade

Upgrade the backend, participating nodes and OpenCode plugins using the
[service upgrade procedure](https://github.com/quintindk/herdr-relay/blob/v1.0.1/docs/service-upgrades.md).
Activating the CLI alone does not update running services or plugins.

The protocol remains `relay/0.2`. SQLite schema versions remain backend `2` and
node `1`. No schema migration is required.
