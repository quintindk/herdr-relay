# Herdr Relay 1.0.0

9 December 2026

The first full release adds a loopback web console for humans and browser agents,
and lets the owner message enrolled agents directly.

## Changes

- **Web console:** The backend serves the console on `127.0.0.1:4319` by
  default, separate from the native API ingress on port `3210`. The human
  single-page app (`/`) brings the TUI's task board, fleet, inbox, grants and
  schedules to the browser. The agent-first console (`/agent`) provides semantic
  HTML, labelled forms, stable links and receipts for browser agents.
- **Cloudflare Tunnel and Microsoft Entra ID:** The console validates hosts and
  origins against the configured hostnames, uses relative URLs and redirects,
  and keeps SSE connections alive. Cloudflare Access can pass
  `CF-Access-Authenticated-User-Email` for display only. The header grants no
  authority.
- **Direct owner messaging:** The root owner can send a message to an enrolled
  interactive agent with `message.send`. The node durably delivers the message
  to the enrolled chat. Snapshots, events and activity expose it only to
  participants. Agents can reply through the owner inbox.

## Upgrade

Upgrade the backend, participating nodes and OpenCode plugins using the
[service upgrade procedure](https://github.com/quintindk/herdr-relay/blob/v1.0.0/docs/service-upgrades.md).
Activating the CLI alone does not update running services or plugins.

For Cloudflare Tunnel, allow the Access-protected console hostname with
`--web-allowed-host HOST` or `RELAY_WEB_ALLOWED_HOSTS` and route it to port
`4319`, separately from the native API. See the
[web console guide](https://github.com/quintindk/herdr-relay/blob/v1.0.0/docs/web-console.md).

The protocol remains `relay/0.2`. SQLite schema versions remain backend `2` and
node `1`. No schema migration is required.
