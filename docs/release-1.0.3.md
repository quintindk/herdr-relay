# Herdr Relay 1.0.3

10 December 2026

Matrix hides agent thinking and reasoning messages by default.

## Changes

- **Filter thinking/reasoning tokens from Matrix by default:** Suppress
  `commentary` (`session.reasoning.*`) messages in `MatrixAgentBridge` without
  consuming `dev.heddle.agent.v1` sequence numbers, claiming routes or losing
  agent metadata on the first visible frame. Set `"emitCommentary": true` in
  `matrix.json` to restore reasoning output.

## Upgrade

Upgrade the backend, participating nodes and OpenCode plugins using the
[service upgrade procedure](https://github.com/quintindk/herdr-relay/blob/v1.0.3/docs/service-upgrades.md).
Activating the CLI alone does not update running services or plugins.

The protocol remains `relay/0.2`. SQLite schema versions remain backend `2` and
node `1`. No schema migration is required.
