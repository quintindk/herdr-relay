# Matrix gateway

Relay can expose selected OpenCode chats to one Matrix owner. Each opted-in agent gets an unencrypted private DM. A separate `#inbox` room carries owner alerts and questions.

## How it works

`OpenCode → Node → Backend → Matrix Bridge → Continuwuity`

- The node subscribes to the local OpenCode V2 event stream and sends transient batches to the backend over HTTP. The backend sends chat, approvals and stop requests down the node's SSE connection. The node submits prompts to the active OpenCode session in per-agent FIFO order. The OpenCode plugin does not relay the stream.
- The backend's in-memory bridge renders replies, tool results and approvals as `m.room.message` events carrying `dev.heddle.agent.v1`. A standard Matrix client can still read their text. Matrix is the transcript store. The gateway does not persist chat turns, deltas or tool frames. The Relay database stays at schema version `2` (`relay.sqlite` in tests, `backend.sqlite` when started by the CLI). Owner messages and questions remain durable Relay records.
- Agent reasoning (`commentary`), per-step usage and `— end of turn —` messages are hidden by default. To show them, set `emitCommentary`, `emitUsage` or `emitTurnStop`, respectively, to `true` in `matrix.json`. The `heddle` TUI may need `emitTurnStop` to mark turns complete.
- The backend saves only Matrix identity and routing data in `matrix-state.json` (mode `0600`): agent MXIDs, DM and thread IDs, room membership, Inbox question links and mute state. Group context is fetched from Matrix as needed.

## Set up Continuwuity

1. Set `allow_encryption = false` in Continuwuity. The gateway does not decrypt messages. Use private, unencrypted rooms and invite only the intended participants. Relay does not support end-to-end encryption, and the homeserver can read the transcript.
2. For a Docker-hosted homeserver talking to Relay on the same host, add this to the Continuwuity service in Compose:

   ```yaml
   extra_hosts: ["host.docker.internal:host-gateway"]
   ```

3. Generate the configuration on the Relay backend host. Use the backend's state directory, the homeserver URL reachable from Relay, and an appservice listener address reachable from the container. In this example `172.17.0.1` is the host-side address reached by `host.docker.internal`. Check yours before using it. Keep the listener on the private network.

   ```sh
   herdr-relay matrix init \
     --state-dir "$BACKEND_STATE_DIR" \
     --homeserver-url http://127.0.0.1:8008 \
     --server-name matrix.quintindk.co.za \
     --owner-mxid @quintin:matrix.quintindk.co.za \
     --appservice-bind 172.17.0.1 --appservice-port 8790 \
     --appservice-url http://host.docker.internal:8790
   herdr-relay matrix status --state-dir "$BACKEND_STATE_DIR"
   ```

   `matrix init` writes `matrix.json` and `matrix-registration.yaml` with mode `0600`. Both hold credentials. `matrix status` reports the local configuration without printing tokens or checking connectivity. Do not use `--force` for an existing registration unless rotating both tokens and updating Continuwuity together.
4. In the private Continuwuity admin room, send `!admin appservices register` followed in the same message by a fenced `yaml` block containing `matrix-registration.yaml`. Do not share its contents elsewhere. Start or restart the Relay backend so it loads `matrix.json`. The owner can then accept the `#inbox` invitation.

   To start the backend with a Matrix configuration outside its state directory, use:

   ```sh
   herdr-relay native backend run --state-dir "$BACKEND_STATE_DIR" --matrix-config /path/to/matrix.json
   ```

5. If a bootstrap user such as `@smithers:matrix.quintindk.co.za` already exists, plan the handover before enabling remote access under that slug. Back up first, retire the old login and its sessions, and verify the appservice can act as that MXID. Keep the owner MXID separate. If the existing identity cannot be handed over safely, opt in with an unused slug instead. Neither `matrix init` nor enrolment removes an old account or transfers its conversations.

## Opt in and switch chats

The OpenCode TUI has two Relay commands: `/enrol` creates a durable agent and `/attach` binds an existing one to the selected chat. Both offer Matrix remote access if it is not already enabled. An opted-in agent gets an `@<slug>:<server>` account, a private DM, a greeting and an invitation for the owner. Attaching a new OpenCode session keeps the same DM. Renaming the agent updates its display name, not its Matrix address or room.

In 1:1 DMs, replies, tool results and approvals stream into the main timeline by default. If you prompt the agent in a Matrix thread, it replies there. Set `"threadPerSession": true` in `matrix.json` to use one dedicated thread per OpenCode session for `heddle` instead.

Assistant replies use `m.text` and render Markdown as `org.matrix.custom.html` where needed, with a plain Markdown fallback. Tool calls and results stay concise, single-line `m.notice` cards.

```sh
herdr-relay native agent remote enable AGENT [--username SLUG]
herdr-relay native agent remote disable AGENT
```

Use an exact agent ID or a unique active name. For CLI enrolment, use `native agent enrol --remote` and optionally `--matrix-username SLUG`. Disabling remote access stops routing but does not erase Matrix history. See the [native CLI reference](native-cli.md#enrolment-and-receiving-chats).

## Inbox, shared rooms and approvals

- **`#inbox`:** Alerts and questions also render Markdown as Matrix HTML. `relay_owner_message` posts an alert. An owner-addressed blocking `relay_work_ask`, or a question escalated via `relay_agent_forward`, posts a question. Reply in its Matrix thread to answer the durable Relay question. Send `/mute` for subsequent alerts to use silent `m.notice`, or `/unmute` to restore `m.text`.
- **Shared rooms:** Invite at least two opted-in agents from the owner account and they auto-join. A plain owner message wakes only `@smithers` if present. `@mention` a room agent to wake it explicitly. The gateway fetches up to 20 recent room messages for context. Agent replies can mention other room agents for up to four agent-to-agent hops per owner turn. At the cap, a notice asks the owner to mention an agent to continue. `/stop` discards queued work and prevents further hops in the room. It does not abort a prompt already submitted to OpenCode.
- **Approvals:** React to a `dev.heddle.agent.v1` approval card with ✅ to allow once, ❌ to deny, or ♾️ to always allow. The gateway forwards the decision to OpenCode and edits the original card in place.
