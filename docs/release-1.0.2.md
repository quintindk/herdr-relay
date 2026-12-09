# Herdr Relay 1.0.2

9 December 2026

Matrix messages now support rich formatting, assistant replies use normal text
messages, and CI avoids duplicate work.

## Changes

- **Rich Matrix formatting (`org.matrix.custom.html`):** Render assistant
  replies (`message.delta`), commentary, notices and `#inbox` alerts from
  Markdown into Matrix v1.19 HTML. This supports headings, bold, italics,
  strikethrough, inline code, fenced code blocks, nested lists, blockquotes,
  safe links, horizontal rules and tables. Open code fences close automatically
  while replies stream. Relay escapes raw HTML, caps rendered HTML at 48,000
  bytes and falls back to plain text to stay within the 56,000-byte PDU limit.
- **`m.text` assistant replies and single-line tool notices:** Send assistant
  replies as `m.text` so Element and Element X display them at full contrast and
  trigger mobile direct-message notifications. Tool calls and results remain
  clipped, single-line `m.notice` messages without HTML. Their structured
  `dev.heddle.agent.v1` envelopes are unchanged.
- **Faster CI and release workflows:** Avoid duplicate push and pull-request
  runs on release branches. Run `test` and `package` in parallel on pull
  requests and `main`. Skip the duplicate `test` job during tag publication
  while retaining all three host package checks and release provenance gates.

## Upgrade

Upgrade the backend, participating nodes and OpenCode plugins using the
[service upgrade procedure](https://github.com/quintindk/herdr-relay/blob/v1.0.2/docs/service-upgrades.md).
Activating the CLI alone does not update running services or plugins.

The protocol remains `relay/0.2`. SQLite schema versions remain backend `2` and
node `1`. No schema migration is required.
