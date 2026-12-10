# Herdr Relay integration for OpenCode

This package provides Relay's OpenCode server and terminal integrations. Its
production package name is `@herdr/relay-opencode`.

| File | Responsibility |
|---|---|
| `server.mjs` | Native task, messaging, execution and granted capability tools |
| `relay-tui.tsx` | Source terminal entrypoint, compiled before packaging |
| `tui.mjs` | Generated production ESM entrypoint |
| `tui-setup.mjs` | Testable terminal setup, commands and lifecycle cleanup |
| `attachment-sidebar.tsx` | Reactive selected-chat attachment status renderer |
| `status-clock.mjs` | Local-time clock and bottom status-bar contributions |
| `rpc.mjs` | Runtime RPC, including scoped attachment status |
| `cli-bridge.mjs` | Human interactive access to the installed native CLI |
| `headless-grant-tools.mjs` | Own-node coordinator grant creation/revocation without an owner context |
| `native.mjs` | Exact identity, paginated snapshots, single-send and observation |
| `owned-runtime.mjs` | Isolated test/owned-runtime launch and verified stop |
| `enrolment-commands.mjs` | Human enrolment/attachment, Matrix opt-in and chat continuity |
| `test/` | Permission, identity and lifecycle regressions |

The plugin IDs are `herdr.relay.server` and `herdr.relay.tui`. The three Relay slash commands are:

- `/enrol` creates a durable agent and attaches it to this chat.
- `/attach` makes this chat the receiver for an existing agent.
- `/matrix` enables or disables Matrix access for the agent attached to this chat. The sidebar shows `Matrix: @<slug>` when enabled.

Enrolment and attachment can also offer Matrix access. See the
[Matrix gateway guide](../../docs/matrix-gateway.md) for setup and the other controls.
Human questions can also be answered in Matrix `#inbox`. Reviews use the Relay board's Inbox.

The Home and session bottom status bars show the terminal host's local time as
**HH:mm**, in 24-hour format without seconds. The clock updates on minute
boundaries, uses the current theme and needs no Relay enrolment or backend access.
Its timer is disposed with the rendered clock on navigation, plugin reload or disable.

`relay_cli_help` exposes the installed native CLI reference. `relay_cli` calls that
same executable for tasks, execution requests, schedules, node administration,
skills and maintenance. Human interactive task hand-offs need no active parent
execution. See [full CLI bridge coverage](../../docs/node-cli-bridge.md). The bridge
does not change CLI authority or expose backend-root credentials to a node.

## Rendering and packaging

The production entrypoint statically imports precompiled Solid ESM. OpenTUI skips
its Solid JSX transform under `node_modules`, so shipping raw TSX works from a
checkout but fails after installation. `npm run build:tui` builds the entrypoint
and sidebar. `npm run check` rejects stale generated files, and `npm pack` rebuilds.

OpenTUI peers are declared for the host-provided renderer. Server-only Node.js
consumers do not require a second OpenTUI/native renderer installation. A plain
Node.js import of `tui-setup.mjs` is a logic/import check, not evidence that the actual
terminal renderer can load or react. Installed production-package TUI checks are
required before release, separately from checkout tests.

Before changing plugin IDs, upgrade preflight rejects pending, uncertain or
unrecognised durable TUI outbox state across all local OpenCode channels. Settle
that state through the installed plugin first. Empty earlier outboxes are retained
unchanged for rollback rather than deleted or automatically replayed.

## Verification

```sh
npm ci --prefix packages/opencode-relay
npm run test:v2
npm run smoke:v2
npm --prefix packages/opencode-relay run smoke:receivers -- --tui
```

Fixtures create their own HOME/XDG directories, deterministic model and authenticated
loopback service. They never copy a human credential store or modify the active
service. Release verification tests real OpenCode 2.1.0, 2.1.2 and 2.2.5 as separate
hosts. PTY tests require Python 3 and Unix terminal support.

## Authority boundaries

- RPC routing labels, user-role messages and provider output do not grant human
  authority. Human decisions bind exact source, target, revision and proposal.
- Confirmed uncertain commands reconcile their original durable key; they are not
  recreated after a disconnect or plugin reload.
- Worker tools require their exact session/binding/run. A directory or display-name
  match is not execution authority.
- Native model permissions and revocable headless grants are independent of MCP
  provider authentication. No backend owner context is passed to a worker.
- Readiness/fixture success is not proof of a real tenant business workflow or
  physical Surface qualification.

Historical verification records remain in tagged Git history. Current verification
is described in [development](../../docs/development.md) and [releasing](../../docs/releasing.md).
