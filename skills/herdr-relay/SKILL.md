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
