# Herdr Relay 0.6.2

9 December 2026

Allows peer follow-ups and owner updates while handling incoming peer notices.

## Changes

- **Peer follow-ups and owner updates during incoming message notices:** Remove
  the `403 message_reply_not_authorised` restriction in `src/node-service.mjs`.
  Agents woken by an incoming peer message or status can now send messages to
  other peers and post updates with `relay_owner_message`.
- **Bounded per-notice fan-out cap:** Allow up to 10 distinct queued keys for
  outbound peer sends per active incoming notice. Reject excess sends with
  `429 message_fanout_limit` before queueing. Retries with the same key are
  idempotent. At the 256-slot tracking limit, prune only completed notices and
  reject sends that need a new slot if all 256 remain active. The recipient
  queue must still contain fewer than 100 items, and an explicit
  `replyToMessageId` is still limited to a single reply.

## Upgrade

Upgrade the backend, participating nodes and OpenCode plugins using the
[service upgrade procedure](https://github.com/quintindk/herdr-relay/blob/v0.6.2/docs/service-upgrades.md).
Activating the CLI alone does not update running services or plugins.

The protocol remains `relay/0.2`. SQLite schema versions remain backend `2` and
node `1`. No schema migration is required.
