# Herdr Relay 1.4.0

18 December 2026

Relay brokers Bitwarden Secrets Manager access from the backend. Agents can
use secrets in commands and browser forms without receiving their values.
The Relay Board and Web Console show metadata, audit history and agent policy.

## Changes

- **Backend broker:** Install `bws` and keep Bitwarden tokens on the backend
  only. Relay reads `secrets.json` with mode `0600`, generates RFC 6238
  time-based one-time passwords (TOTP) with `node:crypto` and derives permitted
  HTTPS origins from secret fields and configured aliases. The broker rejects
  malformed entries and validates writes before sending them to Bitwarden.
- **Policy and audit:** Access is denied by default. Per-agent policy limits
  projects and grants separate injection and plaintext access. Deny rules
  override both. Relay verifies enrolment and headless permissions on the
  backend, stores only audit metadata in `secrets-audit.sqlite` with mode
  `0600` and prevents caching on `/v1/secrets*`. Policy changes use a dedicated
  transactional route rather than the generic agent lifecycle command.
- **Terminal commands:** Use `herdr-relay native secret` from a joined machine
  to list, put, delete, exec, audit or set policy. Supply write values through
  `--prompt`, `--stdin`, `--from-env` or `--file`. `put` merges by default;
  use `--replace` to overwrite or `--yes` to confirm deletion. Use
  `herdr-relay secrets status` to check local broker configuration. The
  `relay_cli` bridge refuses secret commands.
- **Blind delivery:** `relay_secret_exec` injects fields through a private
  pipe into a verified Linux `systemd --user` cgroup v2 scope, scrubs captured
  output and reaps detached descendants before freeing the execution slot.
  `relay_secret_browser_fill` uses loopback Chrome DevTools Protocol (CDP) to
  fill a form in one call pinned to the audited HTTPS origin.
- **Agent tools:** Four OpenCode Model Context Protocol (MCP) tools list
  metadata, run commands, fill browser forms and retrieve plaintext when
  policy permits it. The tools forward cancellation, check the active
  receiver and restrict access during readiness probes and idle notices.
  Headless access requires policy and verified run permissions.
- **Relay Board and Web Console:** Use the seventh tab, `Secrets`, to see
  metadata, page through filtered audit records and edit agent policy one
  project per line. Audit events refresh the view without a request per event.
  The Web Console also serves `/agent/secrets` and shows a policy summary in
  agent details.

## Upgrade

Upgrade the backend, participating nodes and OpenCode plugins using the
[service upgrade procedure](https://github.com/quintindk/herdr-relay/blob/v1.4.0/docs/service-upgrades.md).
Activating the CLI alone does not update running services or plugins.

The protocol remains `relay/0.2`. SQLite schema versions remain backend `2` and
node `1`. No schema migration or new npm dependencies are required. Follow the
[secrets broker setup](secrets-broker.md) to enable Bitwarden access on the backend.
