# Herdr Relay 0.6.0

9 December 2026

Adds opt-in Matrix access to OpenCode chats without storing transcripts in
Relay, and reduces the Relay TUI commands to `/enrol` and `/attach`.

## Changes

- **Native Matrix Appservice gateway:** Use `herdr-relay matrix init|status`
  to generate or inspect local configuration and `herdr-relay native backend run
  --matrix-config` to select an explicit configuration file. The gateway uses
  Matrix Client-Server v3 and Appservice v1 in Node.js, with no external Matrix
  SDK. The configuration, registration and minimal routing state use mode `0600`.
  Matrix holds the transcript. Relay stores no chat turns or stream events.
- **Zero-storage OpenCode V2 stream:** OpenCode events flow from the node through
  the backend to Matrix over `POST`/`GET /v1/nodes/:nodeId/stream`. Incoming chat
  queues per agent in arrival order across rebinds, `streamEpoch` increases
  monotonically, and `permission.reply` waits for OpenCode's acknowledgement.
  Oversized tool output is safely truncated. The stream is inert when Matrix is
  disabled.
- **Lossless `dev.heddle.agent.v1` bridge:** Matches all 14 upstream `heddle`
  fixtures within a 56 KB UTF-8 wire budget. React with ✅ to allow once, ❌ to
  deny or ♾️ to always allow. `#inbox` receives `relay_owner_message` alerts and
  blocking or forwarded questions, which the owner can answer in a thread.
  `/mute` and `/unmute` control alert notifications. Shared rooms route by
  `@mention` and default to `@smithers` only. They use up to 20 recent messages
  as context and allow four agent-to-agent hops per owner turn. `/stop` drops
  queued work and prevents further hops without cancelling a submitted prompt.
- **Opt-in Matrix access and TUI cleanup:** `/enrol` and `/attach` are the only
  Relay slash commands in OpenCode, and both offer Matrix opt-in. All six legacy
  `/relay-*` commands and the legacy proposal and inbox modules are gone. The CLI
  supports `herdr-relay native agent enrol --remote` and
  `herdr-relay native agent remote enable|disable`.

## Upgrade

Upgrade the backend, participating nodes and OpenCode plugins using the
[service upgrade procedure](https://github.com/quintindk/herdr-relay/blob/v0.6.0/docs/service-upgrades.md).
Activating the CLI alone does not update running services or plugins.

To enable Matrix, follow the [Matrix gateway setup](matrix-gateway.md) and opt in
the agents you want to expose. Existing agents remain local unless opted in.

The protocol remains `relay/0.2`. SQLite schema versions remain backend `2` and
node `1`. No schema migration is required.
