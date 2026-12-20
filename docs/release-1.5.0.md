# Herdr Relay 1.5.0

20 December 2026

Send images, videos and files to agents in Matrix and receive attachments
in the same conversations. Media is on by default wherever Matrix is
configured. Adjust the optional `media` settings in `matrix.json` if needed.

## Changes

- **Matrix attachments:** Send files with captions in 1:1 agent direct
  messages or shared rooms, using an explicit mention or the default
  `smithers` route. Relay verifies file types from their bytes, reports
  encrypted or oversized attachments and cancels downloads on `/stop`.
- **OpenCode delivery:** OpenCode `2.5.1` receives files up to 20 MiB as native
  attachments. Path notes let scripts use the saved files and give agents
  access to larger files within the inbound limit. The node stages files
  privately with a 256 MiB quota and cleans up on shutdown or restart.
- **Sending files:** Use `relay_matrix_send_media` to send a file from the
  agent workspace or `/tmp/opencode`. Relay checks room membership before
  upload and again before sending. Disconnects, resets and binding
  replacements invalidate stale sends.
- **Generated media:** Relay forwards `generate_image` and `generate_video`
  outputs from Matrix turns, including direct calls, Code Mode calls and
  background completions. Other tool outputs and local turns are not forwarded.

## Upgrade

Upgrade the backend, participating nodes and OpenCode plugins using the
[service upgrade procedure](https://github.com/quintindk/herdr-relay/blob/v1.5.0/docs/service-upgrades.md).
Activating the CLI alone does not update running services or plugins.

The protocol remains `relay/0.2`. SQLite schema versions remain backend `2` and
node `1`. No schema migration or new npm dependencies are required. See the
[Matrix gateway guide](matrix-gateway.md) for configuration and limits.
