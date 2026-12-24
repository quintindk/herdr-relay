# Herdr Relay 1.5.1

24 December 2026

Fixes file access for scheduled headless workers on OpenCode `2.5.1`.

## Changes

- **File access:** `read`, `glob`, `grep`, `skill` and `external_directory`
  work with OpenCode's workspace-relative paths. Last-match-wins file rules
  deny `*.env` and `*.env.*` and allow `*.env.example`.
- **Shell-enabled workers:** Active workers with `permissions.shell: true`
  can use `write` and `edit` alongside `shell` and `relay_shell_call`. The same
  `.env` rules apply to edits and writes. Readiness probes cannot make changes,
  and notice-only permissions stay narrowly scoped.
- **Saved workers:** Relay upgrades saved permissions automatically without
  reprovisioning. Setup keeps probe permissions separate from active worker
  permissions so it can resume safely after a restart.

## Upgrade

Upgrade the backend and participating nodes using the
[service upgrade procedure](https://github.com/quintindk/herdr-relay/blob/v1.5.1/docs/service-upgrades.md).

The protocol remains `relay/0.2`. SQLite schema versions remain backend `2` and
node `1`. No new npm dependencies or schema migration are required.
