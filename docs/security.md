# Security

Relay connects one owner's agents across trusted machines. Treat each joined
machine and its OS account as part of the same fleet. Do not join someone else's
machine or expose the Relay backend to the public internet without access control.

## What Relay protects

- **Secrets stay private.** Keep credentials, tokens and keys out of tool output,
  logs, task attachments and git. Use Relay's private context files and the
  configured OpenCode connections rather than copying credentials between chats.
- **Confirm irreversible external actions.** Get the owner's explicit approval
  before sending to external recipients, force-pushing shared history or
  destroying production data. Internal tasks, peer updates and Inbox messages
  do not need that confirmation.
- **Keep work bounded.** Nodes have enrolment ceilings, peer queues have a size
  limit, and collaboration has round and depth limits. Investigate repeated
  failures before retrying instead of starting another loop.

## Fleet operations

- Join a machine with the owner's private bootstrap bundle. Keep the root
  credential on the backend host and use a joined operator for routine work.
- Trusted roots govern where Relay can provision agents. OpenCode and allowed
  shell tools run as the local OS user. Use a separate OS account if a job needs
  filesystem isolation.
- The owner or a joined operator can decide and revoke grants directly. Revoke
  a lost node's credentials and rotate any credentials it could access.
- Edit a headless job's skill on its node to update instructions. Review the
  shell and connector permissions separately from the contents of the skill.
- Use [recovery](maintenance-recovery.md) to investigate uncertain operations.
  Retrying a command with its original key avoids duplicate Relay mutations.
