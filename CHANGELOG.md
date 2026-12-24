# Changelog

## 1.5.1 — 24 December 2026

- Fix `Permission denied: read` and `Permission denied: external_directory`
  for scheduled headless workers on OpenCode `2.5.1`. Relay's legacy absolute-path
  contract `read` rules did not match workspace-relative `FileAccess` paths.
  Enable `read`, `glob`, `grep`, `skill` and `external_directory`. For file reads,
  last-match-wins rules deny `*.env` and `*.env.*` and allow `*.env.example`.
- Allow `write` and `edit` alongside `shell` and `relay_shell_call` for active
  workers with `permissions.shell: true`. Apply the same `.env` rules to writes
  and edits, keep readiness probes non-effectful and retain narrowly scoped
  `noticeOnly` permissions.
- Upgrade saved `node.json` headless `sessionPermissions` automatically and
  idempotently in `withHeadlessWorkerTools()`, respecting last-match-wins `shell`
  rules without reprovisioning. Keep readiness-probe permissions separate from
  persisted active binding permissions in `src/node-headless-setup.mjs`, with
  crash-safe resumption on restart.
- Keep protocol `relay/0.2` and SQLite schema versions (backend `2`, node `1`)
  unchanged. No new npm dependencies or schema migration are required.

## 1.5.0 — 20 December 2026

- Send and receive Matrix `m.image`, `m.video` and `m.file` attachments in
  1:1 agent direct messages and shared rooms. In shared rooms, mention an
  agent explicitly or use the default `smithers` route. Media is enabled
  whenever Matrix is configured, with optional `media` overrides in `matrix.json`.
- Verify MIME types by file signature. Never classify unrecognised, HTML or
  SVG bytes as images or videos. Parse PNG, JPEG, GIF and WebP dimensions
  without dependencies, with strict `IHDR` validation and a 2³¹−1 dimension
  limit. Support MSC2530 captions, notices for end-to-end encrypted and
  oversized attachments, and download cancellation via `/stop`.
  `MatrixMediaStore` uses reference counts and expiry to manage private
  staging (`0700` directories, `0600` files), scoped to `(nodeId, agentId)`.
  Downloads use authenticated `GET /v1/matrix/media/:id`.
- Stage inbound files on the node under `/tmp/opencode/relay-matrix-media`
  with `0700` directories, `0600` files and a 256 MiB aggregate quota that
  reserves space for concurrent downloads. Clean up on orderly shutdown
  and sweep after a crash. OpenCode `2.5.1` receives attachments up to 20 MiB
  via native `session.prompt({ files })`. Saved-path notes support larger
  media and script workflows.
- Add the explicit `relay_matrix_send_media` MCP tool. It calls
  `POST /agent/matrix-send-media`, then uploads and commits through
  `POST /v1/matrix/media/send?phase=upload|commit`. Enforce `O_NOFOLLOW` and
  containment in the workspace or `/tmp/opencode`. Without a destination
  override, use the exact confirmed step or matching `tool-calls` continuation,
  falling back to the agent's direct message when neither matches. Invalidate
  the active route on disconnect or reset. Verify live room membership through
  `getJoinedMembers` before upload and commit. Require canonical
  `headlessRunAuthority` for headless sends, and block readiness probes and
  idle notices. Neither local-first nor backend-first binding replacement
  can send a message on the stale route.
- Automatically forward OpenCode `2.5.1` `generate_image` and `generate_video`
  outputs from direct calls, nested `metadata.toolCalls` in Code Mode
  `execute` and background completions. Correlate background
  `session.synthetic` notices and validate the exact full-line paths and
  output count. Do not forward other tools or local turns.
- Keep protocol `relay/0.2` and SQLite schema versions (backend `2`, node `1`)
  unchanged. No new npm dependencies or schema migration are required.

## 1.4.1 — 18 December 2026

- Serve the ephemeral agent name pool from `GET /v1/name-pool`. The backend
  reads the optional `${stateDir}/name-pool.json` (`{ pool?, exclude? }`) on
  each request without a restart and excludes the names and Matrix usernames
  of live pinned and standing agents across the fleet.
- Query `/v1/name-pool` when spawning interactive agents on a node. With older
  backends, read a bounded number of `/v1/agents` pages and apply exclusions
  locally. Remove `bart` from the default `SIMPSONS_POOL`.
- Add `bart` (Bart Simpson) as the eleventh built-in Matrix voice persona.
- Keep protocol `relay/0.2` and SQLite schema versions (backend `2`, node `1`)
  unchanged. No schema migration is required.

## 1.4.0 — 18 December 2026

- Centralise Bitwarden Secrets Manager (`bws`) on the Relay backend. Keep
  configuration in `secrets.json` with mode `0600`; remote nodes need neither
  the binary nor Bitwarden tokens. Generate RFC 6238 time-based one-time
  passwords (TOTP) with `node:crypto` and no added dependencies. Derive HTTPS
  `allowedOrigins` from `*_URL`, `*_ALLOWED_ORIGINS` and `originAliases`.
  Reject malformed JSON containers, isolate secret identities and validate
  changes before writing. Fail closed if `NODE_DEBUG` enables `child_process`.
- Deny access by default through per-agent `secretsPolicy` (`projects`,
  `inject`, `read`, `deny`). Record only metadata in `secrets-audit.sqlite`
  with mode `0600`, allowlisted reason codes and canonical `https://host[:port]`
  origins. Serve `/v1/secrets*` with `Cache-Control: no-store`. Check for a
  standing enrolment or a verified ready headless setup, and verify headless
  runs, grants and shell permissions against backend state. Make policy changes
  transactional through `PUT /v1/secrets/policy/:agentId`. Block policy
  mutations through generic `agent.lifecycle` across rolling upgrades and
  rollbacks.
- Let owners and operators run `herdr-relay native secret
  list|put|delete|exec|audit|policy` from any joined machine and use
  `herdr-relay secrets status` to inspect local broker configuration. Keep
  write values out of shell history with `--prompt`, `--stdin`, `--from-env`
  or `--file`. Merge by default (`--merge`), replace with `--replace` and
  require `--yes` for deletion. Block secret commands in `relay_cli` with
  `403 secret_cli_forbidden`.
- Deliver secrets on the node without returning values to the agent. For
  `relay_secret_exec`, probe Linux `systemd --user` cgroup v2 containment,
  launch with `--expand-environment=no` and an isolated `helperEnv`, and
  deliver fields through private file descriptor 3. Reject reserved
  environment names, reap detached descendants before reusing a slot and scrub
  multiple representations of values from standard output and error. For
  `relay_secret_browser_fill`, use Node 24 and loopback Chrome DevTools Protocol
  (CDP) without added dependencies. Allow exact HTTPS hosts and strict
  subdomains, pin the fill to the audited origin and fill atomically in one
  `Runtime.callFunctionOn` turn.
- Add four read-only OpenCode Model Context Protocol (MCP) tools for Bitwarden:
  `relay_secret_list`, `relay_secret_exec`, `relay_secret_browser_fill` and
  `relay_secret_get`. Forward cancellation signals, fence calls to the active
  receiver, restrict readiness probes and idle notices, and gate headless
  permissions by policy. See `docs/secrets-broker.md` and
  `skills/herdr-relay/SKILL.md`.
- Add `Secrets` as the seventh tab in the Web Console, including the
  server-rendered `/agent/secrets` route, and the Relay Board terminal interface
  (`src/secrets-panel.mjs`). Show configured secret metadata without values and
  paginate audit logs filtered on the backend. Coalesce `secret.audit`
  server-sent events into refreshes. Preserve projects verbatim in
  one-project-per-line `secretsPolicy` editors and summarise policy in
  `AgentDetail`.
- Keep protocol `relay/0.2` and SQLite schema versions (backend `2`, node `1`)
  unchanged. No new npm dependencies or schema migration are required.

## 1.3.2 — 16 December 2026

- Hash `schedule.ask` command keys as `schedule-question:<sha256>` so long
  occurrence IDs, run IDs, and caller keys never exceed the backend's
  256-character key limit.
- Classify HTTP `400` `invalid_key` (any action) and `schedule.ask`
  transactional validation errors as definitive refusals (`applied: false`,
  `effectsUncertain: false`) rather than uncertain outbox conflicts, and allow
  `definitivePublicationRefusal()` to unblock and abandon legacy wedged
  overlong-key outbox rows.
- Remove `frink` from `SIMPSONS_POOL` following its promotion to a pinned role
  persona.
- Keep protocol `relay/0.2` and SQLite schema versions (backend `2`, node `1`)
  unchanged. No schema migration is required.

## 1.3.1 — 16 December 2026

- Add built-in Matrix voice personas for `homer` (Homer Simpson), `frink`
  (Professor John Frink), `carl` (Carl Carlson), and `bob` (Sideshow Bob)
  alongside the existing six character prompts.
- Keep protocol `relay/0.2` and SQLite schema versions (backend `2`, node `1`)
  unchanged. No schema migration is required.

## 1.3.0 — 16 December 2026

- Store cross-machine operational memory in `stateDir/memory.sqlite`, a SQLite
  sidecar with mode `0600`, write-ahead logging and schema `1`. Search with FTS5
  and BM25 ranking. Store one item of up to 500 characters per entry and update
  it in place with `UNIQUE(scope, key)`. Expire entries at `expires_at <= now()`
  and prune task entries on closure. Leave `backend.sqlite` and `node.sqlite`
  unchanged.
- Separate memory into `owner`, `agent:<agentId>`, `domain:<name>` and
  `task:<taskId>` scopes. Apply per-agent `memoryDomains` allow and deny lists.
  Restrict task memory to participating and creating agents, including `1.2.0`
  headless creators identified by unambiguous `task.create` events.
- Reject PEM private keys, GitHub, Stripe, OpenAI, Anthropic, AWS and Matrix
  tokens, explicit `Bearer <token>` values and passwords in URI userinfo with
  or without a username. Reject at more than one layer without echoing the
  value. Allow vault pointers such as `bw:item/...`.
- Add backend `/v1/memories*` routes and advertise
  `features.operationalMemory: true`. Fence node `/agent/memory-*` endpoints to
  the active receiver, refuse
  writes from readiness probes and invalidate cached boot context on changes.
  Add `herdr-relay native memory list|search|put|approve|pin|delete`.
- Expose four `relay_memory_*` Model Context Protocol (MCP) tools to interactive
  and headless workers, including active runs and idle notices. Default
  `memoryInject` to `pinned` for pinned interactive agents and `off` for headless
  and ephemeral agents. Limit pinned boot context to 20 items and 2,000
  characters, including a one-line index of non-pinned entries. Continue without
  injected context if it is unavailable and give agents a three-line habit
  instruction.
- Add `Memory` as the sixth Relay Board tab. Filter by status, pin and wildcard
  scope on the backend, search live with `/`, and load more results with `m`.
  Use `a` to approve, `p` to pin and `x` to delete after confirmation. Open a
  detail dialogue, use the `1.2.0` paging keys and keep errors in the Memory tab.
- Add Web Console `/api/memories*` endpoints, a `Memory` tab and server-rendered
  `/agent/memory` forms. Search and filter live, create and edit inline with a
  character counter, and approve, pin or delete entries. Server-sent refreshes
  preserve the loaded range and selection across page boundaries. Failed queries
  clear stale results.
- Allow `relay_headless_grant` and `relay_headless_revoke` on subagent and
  background wake-up continuations from a local human turn or a positively
  marked Matrix owner turn. Keep Matrix peer hops, unmarked Matrix turns and
  Relay notices blocked, and retain strict `relay_cli` operator checks.
- Keep protocol `relay/0.2` and SQLite schema versions (backend `2`, node `1`)
  unchanged. No schema migration is required. Document SQLite-safe online
  backup and restore for `memory.sqlite` alongside `backend.sqlite`.

## 1.2.0 — 16 December 2026

- Rediscover OpenCode's loopback endpoint on startup, `ECONNREFUSED` or HTTP
  `401`. Share concurrent probes and rotate changed credentials atomically in
  a file with mode `0600`. Reattach to the same session with open work, restart
  Relay-owned headless runtimes without replaying prompts, and reconnect the
  OpenCode terminal interface on `server.connected`.
- Retry Matrix appservice binds that return `EADDRNOTAVAIL` without taking the
  backend API offline.
- Run `archiveStaleAgents` periodically to archive stale agents without deleting
  them. Revoke `autoTrustedRoot` grants on `agent.delete`, keep up to 400 recent
  `MatrixState.inboxQuestions`, and order task comments deterministically when
  they share a millisecond timestamp.
- Let scheduled headless workers delegate without a task, with a limit of 16
  children, one level of delegation and 32 automatic waits per occurrence.
  Child waits time out after 15 minutes, with a retry for clock skew. Enable
  `wait-children`, `delay` and `relay_review_child` for these workers.
- Deliver peer and owner messages to headless chats. An idle notice hook keeps
  Model Context Protocol (MCP) and shell access disabled. Enable direct
  `relay_owner_message`, `relay_interactive_spawn` within trusted roots,
  `relay_cli` task and read operations, and `task.attach`.
- Let the owner and node operators decide grants directly. Require a verified
  current human turn, including positive Matrix owner-origin evidence across
  rolling upgrades. Allow direct headless `SKILL.md` edits alongside formal and
  cross-node contract updates, and let parents review children without a
  `review_grant`.
- Start fresh interactive spawns without `preparation_repair_required` and
  make `/agent/interactive-spawn` retries idempotent when they reuse an explicit
  key. Support multi-turn peer threads with `replyPolicy: 'open'`, generate tool
  keys where optional, and show the `relay_interactive_context` hint only where
  relevant. Rewrite the Relay skills and `docs/security.md` for a single-owner
  fleet.
- Use OpenCode `2.5.1` for the software development kits, `doctor`, continuous
  integration and release verification. The production dependency audit found
  no vulnerabilities. Remove the `0.2.x` download fixtures and validate package
  contents independently of live checks.
- Stop running live `npm audit` in `stageRelease` and stop creating new
  `pluginReloadDeferred` stalls. Keep support for resuming deferred `1.1.0`
  upgrades and retain the `scheduledDelegation: 1` rollback safeguards.
- Add `PgUp`/`PgDn`, `Ctrl+U`/`Ctrl+D`, `Home`/`End` and `g`/`G` in the Relay
  Board terminal interface. Navigate Tasks, Agents, Inbox, Schedule, Grants,
  line-aware agent pickers and detail and dialogue windows without intercepting
  text input.
- Keep protocol `relay/0.2` and SQLite schema versions (backend `2`, node `1`)
  unchanged. No schema migration is required.

## 1.1.0 — 15 December 2026

- Add Matrix voice notes in one-to-one direct messages (DMs) through the
  OpenAI-compatible `vox` speech-to-text and text-to-speech endpoints.
  Transcribe inbound `m.audio` with a quiet `🎙️` transcript echo by default.
  Keep normal Markdown `m.text` streaming and send an MSC3245 Ogg/Opus voice
  note only when the prompt was a voice note.
- Add styled MSC3245 voice notes to Relay Inbox (`#inbox`) alerts, owner
  messages, execution failures and owner questions when `vox` is enabled
  (`vox.inboxVoice` defaults to `true`). Use the sending agent's voice and
  persona where mapped. Unmapped senders, including headless workers, and
  system failures use `default`, the British briefing persona with the
  `UK_George` voice when mapped in `vox`.
- Answer a durable Relay question by replying to its text or voice note.
  Relay transcribes voice replies and saves the transcript as the answer.
  `/mute` suppresses outbound Inbox voice notes and cancels in-flight synthesis
  without interrupting voice answers.
- Summarise written replies in character with `vox.style`, using a local or
  Cloudflare Access-protected OpenAI-compatible language model. Default to
  `qwen4-35b-a3b-uncensored` with `reasoning_effort: "medium"` and no Relay
  `max_tokens` cap. Include built-in personas for `lisa`, `skinner`, `barney`,
  `smithers`, `otto` and `lenny`, with per-slug overrides. Clean spoken text
  deterministically for ZONOS3 and use the same cleaning on the written reply
  if the style request fails.
- Require strict one-to-one membership for voice notes in `#inbox` and agent
  DMs. Shared rooms do not support voice notes. Abort in-flight agent voice
  work on `/stop`, `/disconnect`, disablement, archival, deletion or rebinding.
- Allow up to 256,000 input characters at both the bridge and style stages.
  Limit speech synthesis to 4,000 characters by default, configurable up to
  16,000. Default the voice read and style timeouts to 300 seconds, configurable
  up to 1,800 seconds.
- Include redacted `vox` settings and `vox.style.reasoningEffort` in
  `herdr-relay matrix status`.
- Keep protocol `relay/0.2` and SQLite schema versions (backend `2`, node `1`)
  unchanged. No schema migration is required.

## 1.0.4 — 10 December 2026

- Disable Matrix access and stop node streaming when the owner leaves an
  agent's direct chat in Element or sends `/disconnect`. Retry shared-room exits
  after disablement, archival or deletion without removing direct chat history.
  Re-enabling Matrix access re-invites the owner to the existing chat, even
  after a restart.
- Add `/matrix` to toggle access for the attached OpenCode agent. The attachment
  sidebar shows `Matrix: @<slug>` or `Matrix: off` when Matrix is configured.
- Add Matrix controls to both Web Console views through
  `POST /api/agents/:id/remote`, and add an `m` toggle to the Relay Board Agents
  tab. Matrix toggles look up exact `.` and `..` agent IDs in the Board, CLI and
  Web API.
- Keep protocol `relay/0.2` and SQLite schema versions (backend `2`, node `1`)
  unchanged. No schema migration is required.

## 1.0.3 — 10 December 2026

- Hide thinking and reasoning messages in Matrix by default. Hidden commentary
  does not consume `dev.heddle.agent.v1` sequence numbers or claim routes.
  The first visible message retains its agent metadata. Set `"emitCommentary":
  true` in `matrix.json` to restore reasoning output.
- Keep protocol `relay/0.2` and SQLite schema versions (backend `2`, node `1`)
  unchanged. No schema migration is required.

## 1.0.2 — 9 December 2026

- Render Matrix replies, commentary, notices and `#inbox` alerts as safe HTML
  when they contain Markdown formatting. Retain plain-text fallback.
- Send assistant replies as `m.text` for full contrast and mobile direct-message
  notifications in Element and Element X. Keep tool calls and results as short
  single-line notices with their structured event data intact.
- Run tests and package verification in parallel on pull requests and `main`.
  Avoid duplicate branch and tag runs while retaining three-host package
  verification and release provenance checks.
- Keep protocol `relay/0.2` and SQLite schema versions (backend `2`, node `1`)
  unchanged. No schema migration is required.

## 1.0.1 — 9 December 2026

- Stop completed OpenCode `!` shell output from blocking Relay in idle chats
  when it matches a terminal shell entry. Busy chats, queued user prompts,
  running shells and unmatched output still block admission.
- Let Relay observe executions, messages, notices and scheduled runs when
  OpenCode flushes that output before the prompt, even if the observation no
  longer includes the verified shell entry. Concurrent input still conflicts.
- Keep protocol `relay/0.2` and SQLite schema versions (backend `2`, node `1`)
  unchanged. No schema migration is required.

## 1.0.0 — 9 December 2026

- Ship the first full release with a backend-hosted web console on
  `127.0.0.1:4319` by default, separate from the native API ingress on port
  `3210`. The human single-page app (`/`) has five views: Tasks, Agents, Inbox,
  Grants and Schedule. The agent-first console (`/agent`) serves semantic HTML
  for browser agents.
- Support Cloudflare Tunnel with Microsoft Entra ID. Allow the console hostname
  with `--web-allowed-host` or `RELAY_WEB_ALLOWED_HOSTS`. The console validates
  request hosts and origins, uses relative URLs and redirects, and keeps SSE
  connections alive. An optional `CF-Access-Authenticated-User-Email` header is
  displayed without granting authority.
- Let the root owner message enrolled interactive agents directly with
  `message.send`. Delivery is durable at the node, and snapshots, events and
  activity restrict message visibility to participants.
- Keep protocol `relay/0.2` and SQLite schema versions (backend `2`, node `1`)
  unchanged. No schema migration is required.

## 0.6.2 — 9 December 2026

- Allow agents woken by an incoming peer message or status to send follow-ups
  to other peers and post updates to the owner's inbox.
- Cap outbound peer sends at 10 distinct queued keys per active incoming
  notice. Reject excess sends before queueing and count same-key retries only
  once. At the 256-notice tracking limit, remove only completed notices and
  reject sends that need a new slot if all 256 remain active. Recipient queues
  must still contain fewer than 100 items, and explicit replies are still
  limited to one per message.
- Keep protocol `relay/0.2` and SQLite schema versions (backend `2`, node `1`)
  unchanged. No schema migration is required.

## 0.6.1 — 9 December 2026

- Hide per-step `usage` and `message.stop` messages in Matrix by default. Keep
  multi-agent `@mention` completion routing, the four-hop cap and gapless
  `dev.heddle.agent.v1` sequence numbers. Opt in to either message type with
  `emitUsage` or `emitTurnStop` in `matrix.json`.
- Stream replies, tool cards and approvals directly into the main 1:1 DM
  timeline by default. Replies to explicit threads stay in those threads.
  `/attach` rebinds keep streaming into the same DM with the new `session_id`.
  Set `threadPerSession: true` in `matrix.json` to restore per-session threads
  for `heddle` TUI panes.
- Keep protocol `relay/0.2` and SQLite schema versions (backend `2`, node `1`)
  unchanged. No schema migration is required.

## 0.6.0 — 9 December 2026

- Add a native Matrix Appservice gateway for opted-in agents. The pure Node.js
  implementation uses Matrix Client-Server v3 and Appservice v1 without a Matrix
  SDK, writes configuration, registration and minimal routing state with mode
  `0600`, and stores no chat turns or stream events. Use `herdr-relay matrix
  init|status` and `herdr-relay native backend run --matrix-config`.
- Stream OpenCode V2 events from the node through the backend to Matrix over
  `POST`/`GET /v1/nodes/:nodeId/stream` without storing events. Queue incoming
  chat per agent in arrival order across rebinds, use a monotonic `streamEpoch`,
  wait for OpenCode to acknowledge `permission.reply`, and safely truncate
  oversized tool output. The stream is inert when Matrix is disabled.
- Bridge `dev.heddle.agent.v1` losslessly against all 14 upstream `heddle`
  fixtures with a 56 KB UTF-8 wire budget. Use ✅, ❌ and ♾️ for approvals.
  `#inbox` carries `relay_owner_message` alerts and blocking or forwarded
  questions with threaded answers and `/mute` or `/unmute` for alerts.
- Route shared-room messages by `@mention`, default to `@smithers` only and
  include up to 20 recent messages for context. Cap agent-to-agent routing at
  four hops per owner turn. `/stop` clears queued work and prevents further hops.
- Keep only `/enrol` and `/attach` in the OpenCode TUI, removing all six legacy
  `/relay-*` commands and the legacy proposal and inbox modules. Both commands
  offer Matrix opt-in. The CLI supports `native agent enrol --remote` and
  `native agent remote enable|disable`.
- Keep protocol `relay/0.2` and SQLite schema versions (backend `2`, node `1`)
  unchanged. No schema migration is required.

## 0.5.1 — 8 December 2026

- Sync `SIMPSONS_POOL` with the pinned fleet roster. Remove pinned `lenny`,
  `barney`, `otto` and `skinner`, and restore `frink` and `hibbert`. The pool
  contains 38 unique characters.
- Fix notice head-of-line blocking (REL-456). An unconfirmed notice moves to
  `expired` after 60 seconds if the receiving chat is idle and its inbox is
  empty, without resending. Expired and conflicted notices no longer block work.
- Allow single-owner headless management from coordinators and operators across
  joined nodes, including the standalone operator CLI without
  `OPENCODE_SESSION_ID`. Route results consistently to cross-node requesters and
  tear down headless workers with one `agent.delete` command (REL-457).
- Recover stuck scheduled headless occurrences with anchored reverse tail
  snapshots for OpenCode sessions over 10,000 messages, bounded conflict and
  observation timeouts, and cancellation-race reconciliation. Deleting a
  headless worker cancels outstanding scheduled executions and their
  materialised tasks (REL-461).
- Tolerate OpenCode `projectID` drift when `(sessionId, directory, createdAt)` is
  unchanged, preventing false `unknown` availability. Accept omitted
  `interactive_ready` on live Herdr panes, resolve checkpoint `driverSocket` on
  managed nodes and reuse live same-session receivers on `instance: "ensure"`
  refresh (REL-463).
- Each joined node checks its own live Herdr sockets and uses OpenCode
  `time.updated` to mark an interactive agent confirmed outside the reporting
  node's live Herdr sockets `Offline` after more than one inactive day. After
  seven days, Relay automatically deletes eligible non-pinned agents, freeing
  names and `maxAgents` slots and allowing reuse despite historical `ready`
  preparations.
- Remove the `run_result_information_only` lock from `Relay run result` wakeups.
  When a scheduled worker finishes, single-owner coordinators can create, edit
  and comment on tasks via `relay_cli`, message peers and post to the owner Inbox
  via `relay_owner_message`. Malformed run-result metadata cannot pass as human
  input. Permission, question and message notices remain read-only in the CLI
  bridge, and interactive reconciliation `apply` remains human-only.
- Retry transiently blocked interactive, headless (`headless-op`) and static
  `config.bindings` loads and deferred backend registrations every 5 seconds on
  healthy ticks, including HTTP `408`/`429` and transient network or server
  failures. Nodes no longer stay at `bindings: 0` after a boot-order race.
  Permanent configuration mismatches record terminal `runtime-health` and stop
  retrying. Retirement removes the active binding and its `worker-index.json`
  entry and frees only its `nativeEndpoint`.
- Keep protocol `relay/0.2` and SQLite schema versions (backend `2`, node `1`)
  unchanged.

## 0.5.0 — 7 December 2026

- Realign `herdr-relay` around the single-owner personal agent fleet threat model
  (`AGENTS.md`), keeping credential safety, confirmation of irreversible external
  side effects, and bounded concurrency/recursion limits.
- Trim verbose compliance disclaimers from plugin tool descriptions, worker/agent
  instructions, and wakeup notices.
- Sync `agent.rename` to the attached Herdr workspace label (`workspace.rename`)
  automatically on the owning node.
- Unmuzzle headless workers to allow delegation, peer messaging, agent discovery,
  and owner Inbox updates.
- Default `runResultNotifications` to `{ inbox: true, requester: true }`, persist
  run-result deliveries durably across offline/busy/restart windows, and add
  automatic `originConversation` wakeups on interactive execution completion,
  failure, and human-addressed questions.
- Auto-approve interactive requests within a joined node's trusted `roots` without
  per-folder Grants UI trips while keeping `maxAgents` and external-root guards.
- Add single-call `relay_interactive_spawn` with server-generated IDs/keys,
  Simpsons ephemeral worker naming, `git worktree` support, and automatic initial
  task dispatch on `ready`.
- Add agent `pinned`/`ephemeral` lifecycle controls, non-destructive auto-age-out
  (5d ephemeral / 14d idle defaults), and `includeArchived` filtering.
- Allow joined node operators belonging to the same owner to administer agents,
  schedules, and grants across all joined nodes within each target node's trusted
  roots.

## 0.4.1 — 7 December 2026

- Bootstrap fresh nodes from `GET /v1/snapshot` instead of replaying `changes`
  from `seq=0`. Use the snapshot to fast-forward lagging nodes when five event
  pages have been read and more remain. Reconciliation settles materialised
  published occurrences idempotently, preserves repair permission notices and
  refreshes cached closed questions.
- Handle HTTP `410 agent_deleted` during interactive attachment, re-enrolment
  and provisioning. Reject only the exact refused attachment receipt and record
  any local tombstone atomically, using backend deletion evidence. Preserve HTTP
  status across the CLI error boundary so `5xx` responses retain pending intent
  and a verified `410 agent_deleted` clears the matching TUI enrolment outbox
  entry.
- Keep protocol `relay/0.2` and SQLite schema versions (backend `2`, node `1`)
  unchanged.

## 0.4.0 — 7 December 2026

- Add opt-in OpenTelemetry traces, rate/error/duration (RED) metrics, SQLite
  slow-query and N+1 diagnostics, and correlated structured logs. Propagate W3C
  `traceparent` and `tracestate` across backend HTTP, `node.sock`, the CLI,
  Native Board and OpenCode plugins. Export over OTLP/HTTP or report on private
  local NDJSON with `scripts/telemetry-report.mjs`. When disabled, Relay does not
  load the OpenTelemetry SDK or collect telemetry.
- Replace repeated full `work` table scans in enrolment listing and receiver
  preparation with indexed open-work lookups and single-pass schedule queries.
- Use an additive `schedule_revisions` lookup table for `scheduleRevision()`
  instead of repeatedly scanning `changes`. Backfill exact legacy revisions on
  demand, not at startup. Backend schema remains at 2.
- Batch `run_result_delivery` queries on `/v1/occurrences` and
  `/v1/notifications` collection pages.
- Isolate `native_snapshot_incomplete` per work item or occurrence with bounded
  backoff while preserving exclusive backend admission and cancellation
  guarantees. Isolate daemon tick phases, sanitise daemon stderr error codes and
  remote startup refusals, and run agent heartbeat and advertisement checks
  with bounded concurrency and cached revisions.
- Skip unchanged `refreshReceivers()` passes using SQLite `PRAGMA data_version`
  and local write epochs. Isolate per-binding load failures, batch receiver
  `settings` lookups, and index `outbox` and `notices` state for active-row
  lookups. Node schema remains at 1.

## 0.3.2 — 25 November 2026

- Check OpenCode chat availability without fetching transcripts. The node tick
  and worker status reads skip settled execution history without deleting it.

## 0.3.1 — 24 November 2026

- Track node and agent presence in memory. Unchanged heartbeats and idle polls
  write nothing to SQLite. Nodes still accept older backends' presence events
  without retaining them in the inbox.
- Suppress unchanged sidebar status and render events. Keep opt-in TUI evidence
  in two private files of at most 2 MiB each after rotation, repairing torn tails.
- Compact backend and node databases offline. Preview before applying, remove
  only proven legacy presence history and preserve event cursor continuity.
  Protocol and database schemas are unchanged.

## 0.3.0 — 24 November 2026

- Share files across nodes on native Relay tasks. The CLI streams uploads and
  verified downloads, the node socket proxies assigned worker transfers, and
  Task Detail lists active attachments with download hints.
- Keep worker file operations inside the anchored workspace and assigned task.
  Enrolled read-only callers see metadata only. Human owner or operator detach
  retains audit history and collects unreferenced blobs after commit.
- Store bytes in a private content-addressed blob directory beside SQLite.
  Protocol and database schemas are unchanged.
- Press **c** in Inbox details to copy the full message without marking it read.
  Relay supports native clipboards and OSC 52 for compatible SSH and Herdr terminals.

## 0.2.13 — 19 November 2026

- Accept structured native OpenCode `agent-switched` events and built-in
  `opencode.plan` `<system-reminder>` synthetics in verified interactive chats
  without pausing the active assignment. Recover existing `agent-switched`
  conflicts in place without prompt replay, and support explicit
  `relay_interactive_reconcile` preview and apply on legacy invocations.

## 0.2.12 — 18 November 2026

- Stop carrying connection-bound Responses item IDs into later managed headless
  runs. Keep visible history, the current run's tool context and the saved native
  transcript. A provider rejection still settles the original run without replay.
- Report a safe, specific diagnostic when a provider rejects an item from another
  connection, without publishing its raw error body.

## 0.2.11 — 18 November 2026

- Always use the active OpenCode connection for a headless job's approved provider
  and model. Account, credential and authentication-client changes need no opt-in,
  original coordinator, manual rebind, grant rewrite or schedule recreation.
- Accept provider/model-only grants. Existing integration and connection references
  remain readable as historical metadata, not authentication pins. Follow healthy
  credential and environment connections without resolving or copying secrets.
- Let the owning node recover authentication-only setup blocks when access returns.
  Preserve worker/session identities, paused schedules, revocation, permissions and
  existing work. Never retry failed business effects or unrelated readiness failures.
- Remove the manual connection-rebind tool, CLI commands and node/backend handlers.
  Update the managed skill and operational guides to use automatic authentication.

## 0.2.10 — 15 November 2026

- Add `relay_owner_message` and the scoped `native work owner-message` CLI for
  plain, persistent human Inbox messages. Bind the sender and implicit owner,
  retain full text/history and reconcile original keys without creating a task,
  question, notification, reply chain or recipient model turn.
- Support direct message read acknowledgement and exact active headless-run scope,
  with installed CLI/plugin/TUI and real-model checks on all supported hosts.
- Use fresh local IPC connections so a node restart cannot reuse a closed pooled
  socket. Uncertain writes still require explicit original-key reconciliation.
- Replace service-upgrade backup full-index integrity scans with WAL-safe SQLite
  snapshots and streaming SHA-256 copy verification. Validate each source once
  before stopping services, rather than rescanning whole databases during every
  identity/health/status check. Keep schema, identity and compatibility checks fresh.
- Report upgrade validation, snapshot, copy and checksum progress on stderr and
  in saved operation status. Reuse checksum-verified backups, refuse changed or
  partial copies and retain pre-0.2.10 backup recovery without repeating index scans.
- Limit Inbox list message-body previews to five wrapped terminal lines, with
  truncation dots. Keep full message text in scrollable details and search.
- Add Inbox **m** to mark the selected informational result or reminder read
  without opening details or requiring confirmation. Keep questions, reviews,
  publications and permission decisions outside this shortcut.
- Preserve the selected message across refresh/reorder and asynchronous read
  acknowledgements. Reconcile uncertain reads with their original durable keys,
  and validate the acknowledgement identity and revision before hiding an item.
- Require real source and installed-package keyboard checks for the Inbox preview,
  full details and direct read path before publication.

## 0.2.9 — 13 November 2026

- Preserve freshly published online result notices when a node registers its first
  notification consumer. A known consumer replacement still drops pending notices.
- Validate requester presence against backend time with monotonic elapsed time,
  rather than dropping valid online notices because the receiving node's clock differs.
- Record requester-delivery outcomes without creating a durable send queue or
  replaying old results. Distinguish queued acceptance, observed messages, correlated
  native completion, explicit drops and uncertain effects.
- Observe the original native message after a lost reply or node restart without
  resending it. Keep Inbox results and the scheduled worker's identity unchanged.
- Expose delivery diagnostics in occurrence/result inspection and Inbox detail.

## 0.2.8 — 11 November 2026

- Show local 24-hour time as `HH:mm` in OpenCode's Home and session status bars.
  Update on minute boundaries without replacing built-in status indicators.
- Add human Schedule controls to create cron jobs for existing interactive agents
  or human reminders, preview upcoming times, pause/resume and delete schedules.
  Keep cancelled triggers and run history, with node acknowledgement required.
- Delete eligible inactive agents from Agents after a revisioned preview and
  confirmation. Protect recorded work, permissions and schedule dependencies.
  Retain identity/history, fence node receivers and prevent automatic resurrection.
- Preserve original operation keys and receipts for lost lifecycle acknowledgements.
  Fence downgrades that cannot interpret retained deleted-agent identities.

## 0.2.7 — 10 November 2026

- Carry collaboration permission, selected peers, round limit and deadline through
  the normal task handover. Add a same-form peer selector rather than another
  grant/approval workflow. The coordinator automatically waits after handing off.
- Resume coordinators with terminal peer failures. Settle a delegated native turn
  without a submission as an explicit failure, preserve failed attempts in final
  reports, and stop inheriting final human review onto ordinary internal checks.
- Scope worker instructions to their actual execution/tool boundaries. Keep the
  everyday skills concise and move specialised/historical operational detail into
  on-demand references. Honour explicit worker-context read-only CLI queries from
  a current human chat without demanding an execution.
- Add opt-in real-model collaboration acceptance using the existing authenticated
  service, private workspaces and two actual tool-using model sessions. Keep that
  evidence distinct from scripted provider/transport fixtures.

- Exclude definitively refused attachment bindings from node loading without
  deleting their command, error or identity history. Preserve confirmed historical
  bindings and uncertain attachment reconciliation.
- Add previewed, repeat-safe `node recover attachment` retirement for an
  unreferenced refused binding. Verify backend ownership, retain an integrity-checked
  backup and audit, and leave the current receiver unchanged.
- Isolate terminal attachment and landing-session retries by node configuration
  and workspace. Migrate legacy intent only in its original workspace, preserve
  immutable keys, show the saved target, and inspect scoped outboxes during upgrades.

## 0.2.6 — 09 November 2026

Bug fixes for native input provenance and headless cron preflight.

- Keep native incomplete-stream and output-limit continuations in their existing
  owned turn. Correlate the fixed OpenCode control with its adjacent completed
  assistant failure/finish instead of blocking it as foreign input. Preserve the
  original invocation, CLI source and run without granting new human authority.
- Expose read-only headless scope inspection to shell/MCP-only grants. Report
  empty native task/artifact capabilities without blocking separately approved
  shell/MCP work or requiring another grant or contract revision.
- Acknowledge native interactive model selections through a subsequent human
  message without replacing the assignment or replaying its prompt. Verify the
  model chain/current selection, retain control provenance and fence stale outcomes.
  Existing model-switch conflicts use the exact current-human recovery preview.
  Scheduled/headless jobs, peer inputs and profile/workspace changes remain fenced.
- Recheck receiver generation when applying input recovery. Isolate a changed
  project identity to its owning invocation instead of aborting other agent work.
- Preserve the latest human CLI source when an owned shell/subagent completion
  arrives across a follow-up. Correlate successful native tool receipts, not IDs
  mentioned in tool input. Peer/identity boundaries remain separate authority.
- Bound transient RC4 baseline asset-download retries in the upgrade CI fixture.
  Report HTTP status and attempt, discard partial responses and retain strict
  HTTPS, size, checksum and candidate production-audit checks.

## 0.2.5 — 07 November 2026

- Match every requested interactive permission requirement before reusing a grant.
  Report selected grant/revision and mismatches. An insufficient standing grant
  no longer swallows a corrected ceiling or dispatch request.
- Reserve node enrolment capacity transactionally before directory or native
  effects. Competing preparations and ordinary enrolment cannot steal a reserved
  slot. Full capacity is an explicit wait, not a terminal provisioning failure.
- Request a linked, previewed, human-approved repair of a blocked preparation.
  Preserve its agent, conversation, verified resources, tasks, operation keys and
  failure history. Reconcile uncertain effects before permitting another attempt.
- Make Grants searchable by the requested agent and originating request. Add
  `v` for confirmed revocation and `p` for repair. Keep selection stable across
  refreshes and fence stale dialog responses. Distinguish refused decisions from
  missing acknowledgements.
- Clarify that `maxAgents` is a node-wide ceiling. Approve once authorises one
  saved preparation. Cancelling an already-blocked request returns an explicit
  no-op rather than suggesting that its history must be deleted.
- Require installed-package recovery checks on all three supported OpenCode
  hosts and real Herdr keyboard repair/approval/revocation evidence.
- Fence a switch to pre-admission code while new preparations, held reservations
  or repair approvals still require the interactive protocol. Preserve settled
  history and unrelated active work without introducing a database migration.

## 0.2.4 — 03 November 2026

- Hand local release setup to the fingerprint-verified candidate's own Node
  process instead of continuing to run the caller's older setup modules.
  Retain the installation lock through skills, Herdr registration, shortcut
  installation and running-session configuration reloads.
- Report the caller and setup executor versions. Missing or unsupported handover
  protocols fail before activation. Failed, malformed or lost setup responses
  retain activation evidence but never report successful completion.
- Preserve custom configuration paths, disabled plugins, shortcut conflicts and
  idempotent retries without restarting services or chats. Document a verified
  candidate-first bootstrap for already-published pre-handover installers.

## 0.2.3 — 02 November 2026

- Rename agents from the Agents list or detail with `n`, preview and explicit
  confirmation. Preserve the agent ID, receiver, work, permissions and schedules.
  Use a separate name revision so heartbeat updates do not invalidate edits.
  Retain uncertain renames in Inbox and synchronise local enrolment labels from
  confirmed backend projections without restarting the receiving chat.
- Complete local Herdr panel setup during `release install`: relink the verified
  release, install the native `prefix+t` binding and reload running Herdr sessions.
  Preserve disabled plugins, unrelated keys and existing panel processes. Skip
  missing Herdr or explicit `--no-herdr`; support `--herdr-config` for a custom file.
- Report incomplete skill/Herdr setup with a non-zero exit while retaining CLI
  activation evidence. Keep installation locked through local setup so concurrent
  release installs cannot leave the panel linked to a different release.
- Distinguish a changed OpenCode project ID from wider conversation identity
  mismatches. Interactive preparation errors retain their code and explain the
  human-confirmed `/relay-attach` recovery, existing-worktree reuse and original-key
  retry. Never refresh identity pins or retry provisioning automatically.
- Remove the unused OpenCode plugin SDK wrappers from production. Use the same
  pinned public RPC schema helpers directly and retain the SDK for development
  contract tests. Clean installations no longer pull in its unused provider and
  npm-tooling dependencies, including the vulnerable glob/minimatch chain.
  Keep the fresh zero-vulnerability production audit enforced.
- Add exact OpenCode 2.2.5 installed-package CI checks alongside 2.1.0 and 2.1.2.
  Require all three hosts in release evidence and keep `doctor` certification in
  sync without upgrading the pinned SDK contracts or any running service.

## 0.2.2 — 29 October 2026

- Add explicit, previewed relocation for an enrolled root chat moved to another
  workspace. Preserve its agent, session, model, permissions and schedule definitions.
  Use the chat's current native directory in TUI attachment and prevent duplicate
  enrolment after a move.
- Keep Tasks list rows and group headings on one line, truncating overflow with
  `...`. Task details and the other terminal panes retain their wrapping.
- Add previewed, revision-checked recovery for a stale headless model sign-in.
  Preserve the existing worker, session, scope, approved instructions and schedule.
  Require fresh readiness and admit only subsequent cron ticks, without replaying
  failed business work or clearing uncertain effects.
- Distinguish a changed connection identity from unavailable authentication or a
  missing model.

## 0.2.1 — 28 October 2026

First stable release of the native product:

- Human-owned tasks with immutable references and scoped source aliases.
- Durable agent identities, explicit dispatch, questions, steering and human handback.
- Task-independent agent messaging and reviewed results.
- Human-approved provisioning, headless automation and instruction updates.
- Node-owned schedules with persistent Inbox and online requester notifications.
- Native Herdr/OpenCode terminal integration and compatible service maintenance.

Protocol remains `relay/0.2`, backend schema `2`, node journal schema `1`.
No live reset, database restore, credential rotation or re-enrolment is required.

Minimum supported upgrade source: **0.2.1-rc4**. Older development releases and
cross-schema migrations are unsupported.
