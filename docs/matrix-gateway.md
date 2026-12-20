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

In OpenCode, `/enrol` creates a durable agent and `/attach` binds an existing one to the selected chat. Both can offer Matrix remote access. On first enablement, the owner receives an invitation to a private DM with the agent's `@<slug>:<server>` account. Attaching a new OpenCode session keeps the same DM. Renaming the agent updates its display name, not its Matrix address or room.

| Surface | Matrix access control |
| --- | --- |
| OpenCode TUI | Run `/matrix` in the receiving chat to enable or disable access. The attachment sidebar shows `Matrix: @<slug>` when enabled. |
| Element | Leave the agent's 1:1 DM or send `/disconnect` as the owner to disable access. `/disconnect` posts a quiet confirmation. Use another surface to enable access again. |
| [Web Console](web-console.md#choose-a-surface) | Select an interactive agent and choose **Enable Matrix** or **Disable Matrix**. |
| Relay Board TUI | On **Agents**, select an active interactive agent and press `m` to toggle access. |
| [Native CLI](native-cli.md#enrolment-and-receiving-chats) | Run `native agent remote enable` or `disable` with the agent ID or a unique active name. |

Disabling access stops Matrix routing and streaming without deleting DM history. The virtual user leaves any shared rooms when disabled, archived or deleted. Re-enabling a disabled agent reuses the existing DM and re-invites the owner if needed. It does not rejoin shared rooms automatically. Invite the agent again to restore it to a shared room.

In 1:1 DMs, replies, tool results and approvals stream into the main timeline by default. If you prompt the agent in a Matrix thread, it replies there. Set `"threadPerSession": true` in `matrix.json` to use one dedicated thread per OpenCode session for `heddle` instead.

Assistant replies use `m.text` and render Markdown as `org.matrix.custom.html` where needed, with a plain Markdown fallback. Tool calls and results stay concise, single-line `m.notice` cards.

```sh
herdr-relay native agent remote enable AGENT [--username SLUG]
herdr-relay native agent remote disable AGENT
```

For CLI enrolment, use `native agent enrol --remote` and optionally `--matrix-username SLUG`.

## Inbox, shared rooms and approvals

- **`#inbox`:** Alerts and questions also render Markdown as Matrix HTML. `relay_owner_message` posts an alert. An owner-addressed blocking `relay_work_ask`, or a question escalated via `relay_agent_forward`, posts a question. Reply in its Matrix thread to answer the durable Relay question. Send `/mute` for subsequent alerts to use silent `m.notice` and stop outbound voice notes. Send `/unmute` to restore both.
- **Shared rooms:** Invite at least two opted-in agents from the owner account and they auto-join. A plain owner message wakes only `@smithers` if present. `@mention` a room agent to wake it explicitly. The gateway fetches up to 20 recent room messages for context. Agent replies can mention other room agents for up to four agent-to-agent hops per owner turn. At the cap, a notice asks the owner to mention an agent to continue. `/stop` discards queued work and prevents further hops in the room. It does not abort a prompt already submitted to OpenCode.
- **Approvals:** React to a `dev.heddle.agent.v1` approval card with ✅ to allow once, ❌ to deny, or ♾️ to always allow. The gateway forwards the decision to OpenCode and edits the original card in place.

## Images, videos and files

- Send Matrix `m.image`, `m.video` or `m.file` attachments with an optional caption in an agent DM or a shared room. The usual mention and `@smithers` routing applies. Relay passes files up to 20 MiB as native OpenCode attachments and includes a local path for each saved file. Larger files within the inbound limit are available by path only. Node copies are private under `/tmp/opencode/relay-matrix-media`, expire after one hour and can be evicted sooner at the 256 MiB node quota.
- Use `relay_matrix_send_media` to send a regular file from the enrolled workspace or `/tmp/opencode`. Pass `path` and optionally `caption`, `filename`, `roomId`, `threadRootId` or video `durationMs`. Without a destination override, the tool uses the room and thread of the confirmed Matrix step, or the agent's 1:1 DM if no step matches. The agent and owner must be joined to the destination. Readiness probes and idle notices cannot send media.
- `generate_image` and `generate_video` outputs are forwarded automatically when OpenCode links the step to a Matrix prompt, either by prompt ID or by an unambiguous inbox delivery immediately before the step. Ambiguous deliveries, other tools and local turns do not auto-forward. Stream resets clear the route, and a failed upload does not interrupt text replies.

No configuration is required. The optional `matrix.json` `media` object supports `enabled` (default `true`), `maxInboundBytes` and `maxOutboundBytes` (both default `26214400`, or 25 MiB), and `stagingTtlMs` (backend staging, default `900000`, or 15 minutes). Node uploads are capped at 25 MiB even if the backend limit is higher.

Nodes upload bytes first, then recheck the receiving conversation before asking the backend to post the message. An abandoned upload ticket expires after two minutes without posting anything to the room.

## Voice notes

Voice notes require a strict 1:1 room with the owner and the Relay Matrix account for that room. Shared rooms ignore `m.audio`. A third-party invite or join cancels in-flight voice work.

### Agent DMs

- Normal Markdown `m.text` streaming is always preserved. An outbound MSC3245 voice note (`m.audio`) is sent only when the triggering prompt was itself a voice note. Text prompts remain text-only.
- With `threadPerSession: false` (the default), sending a voice note inside an explicit Matrix thread keeps the transcript notice, streamed text reply and voice note reply in that thread. With `threadPerSession: true`, the transcript notice stays in the incoming thread while the streamed text reply and voice note reply route to the canonical OpenCode session thread.
- By default (`echoTranscript: true`), the gateway posts a quiet `🎙️ <transcript>` `m.notice` before dispatching the prompt. Long transcripts are clipped to fit the prompt and Matrix event limits. The echo marks truncation with `… [truncated]`. Transcribed speech is always dispatched as a normal prompt and never triggers `/stop` or `/disconnect`.

### Relay Inbox

- With `vox.enabled: true`, `#inbox` adds an MSC3245 voice note to alerts, execution failures and questions. Relay uses the sending agent's Matrix username if set. For agents without one, Relay uses the agent's name if it matches a voice persona. Otherwise it uses the `default` voice and the built-in British English style, unless you configure a different default style. The text stays available if audio fails.
- Answer an open question with a voice note in its thread, or reply directly to its text or voice note. Relay ignores audio unrelated to a question. By default, Relay echoes the transcript and saves it as the answer, clipping both to the same 4,000-character limit.
- `/mute` cancels in-flight outbound voice notes and suppresses new ones until `/unmute`. You can still answer open questions by voice while muted. Set `vox.inboxVoice` to `false` to disable Inbox voice in both directions without changing agent DM voice.

### Configuration

Add an optional `vox` block to `matrix.json`. All fields except `vox.enabled` have PowerPlant localhost defaults (`http://127.0.0.1:8795` for `vox`, and `http://127.0.0.1:1234/v1` with `qwen4-35b-a3b-uncensored` for `vox.style`):

```json
{
  "vox": {
    "enabled": true,
    "baseUrl": "http://127.0.0.1:8795",
    "sttModel": "bark-3.0-pro",
    "sttLanguage": "en",
    "sttKeywords": ["Herdr", "Continuwuity"],
    "ttsFormat": "ogg",
    "maxInputBytes": 26214400,
    "maxTtsChars": 4000,
    "maxConcurrency": 2,
    "connectTimeoutMs": 15000,
    "timeoutMs": 300000,
    "echoTranscript": true,
    "inboxVoice": true,
    "style": {
      "baseUrl": "http://127.0.0.1:1234/v1",
      "model": "qwen4-35b-a3b-uncensored",
      "timeoutMs": 300000,
      "reasoningEffort": "medium",
      "maxTokens": null
    }
  }
}
```

When Relay reaches `vox` and LM Studio over HTTPS behind Cloudflare Access, point `cloudflareAccessFile` at a `0600` env file containing `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` (or provide inline `cloudflareAccess: { clientId, clientSecret }`). `vox.style` inherits `vox`'s Cloudflare Access credentials automatically unless overridden or set to `null`:

```json
{
  "vox": {
    "enabled": true,
    "baseUrl": "https://voice.quintindk.co.za",
    "cloudflareAccessFile": "/path/to/cf-access.env",
    "style": {
      "baseUrl": "https://lms.quintindk.co.za/v1",
      "model": "qwen4-35b-a3b-uncensored",
      "personas": {
        "milhouse": "Speak like a calm, direct infrastructure engineer giving a concise handover."
      }
    }
  }
}
```

Cloudflare Access credentials and `vox.style.apiKey` require HTTPS or loopback URLs and are redacted from `herdr-relay matrix status`.

| Key | Default | Purpose |
| --- | --- | --- |
| `vox.baseUrl` | `http://127.0.0.1:8795` | `vox` OpenAI-compatible STT/TTS endpoint. |
| `vox.sttModel` / `vox.sttLanguage` | `bark-3.0-pro` / `en` | STT model and language passed to `/v1/audio/transcriptions` (`null` omits the field). |
| `vox.sttKeywords` | `[]` | Up to 64 domain hints sent as JSON to STT. |
| `vox.ttsFormat` | `ogg` | Output format (`ogg`, `wav`, `mp3`, `flac`) sent to `/v1/audio/speech`. |
| `vox.maxInputBytes` | `26214400` (25 MiB) | Hard ceiling on inbound Matrix media size (checked on header and stream). |
| `vox.maxTtsChars` | `4000` | Maximum spoken characters passed to TTS (100–16000). |
| `vox.maxConcurrency` | `2` | Maximum concurrent TTS syntheses (1–4). |
| `vox.connectTimeoutMs` / `vox.timeoutMs` | `15000` / `300000` | Separate TCP connect (500–120000 ms) and post-connect read (1000–1800000 ms) budgets for cold worker starts. |
| `vox.echoTranscript` | `true` | Post a quiet `🎙️` `m.notice` with the transcript before dispatching a prompt or answering a question. |
| `vox.inboxVoice` | `true` | Send Inbox alerts and questions as voice notes and accept voice replies to questions. |
| `vox.cloudflareAccess` / `vox.cloudflareAccessFile` | `null` | Cloudflare Access service-token credentials (inherited by `vox.style`). |
| `vox.style.baseUrl` / `vox.style.model` | `http://127.0.0.1:1234/v1` / `qwen4-35b-a3b-uncensored` | OpenAI-compatible chat completions endpoint used to rewrite replies for speech. |
| `vox.style.apiKey` | `null` | Optional bearer token for the style endpoint (HTTPS or loopback only). |
| `vox.style.timeoutMs` | `300000` | Style rewrite timeout (1000–1800000 ms) before falling back to deterministic cleaning. |
| `vox.style.reasoningEffort` | `"medium"` | Reasoning effort sent to the style model: `"none"`, `"low"`, `"medium"`, or `"high"`. Use `null` to omit `reasoning_effort`. |
| `vox.style.maxTokens` | `null` | Optional output token cap (1–1000000). `null` omits `max_tokens` and leaves the limit to the style server. |
| `vox.style.defaultPrompt` / `vox.style.personas` | built-in | Custom fallback style prompt and per-slug persona overrides. |

### Personas, synthesis and fallbacks

- **Character personas:** Built-in style prompts ship for `lisa`, `skinner`, `barney`, `smithers`, `otto`, `lenny`, `homer`, `frink`, `carl`, `bob` and `bart`. Override any slug or add custom slugs under `vox.style.personas`; unmatched slugs use `vox.style.defaultPrompt` or the built-in British English default.
- **Voice defaults:** TTS requests pass a speaker slug and omit `model` and `emotion` so `vox` resolves each speaker's engine, cloning clip, speed and emotion from `voices.yaml`.
- **ZONOS3-Mini speech cleaning:** Before TTS, spoken text is deterministically stripped of `<think>` reasoning blocks, fenced code blocks, Markdown formatting, raw URLs, stage directions (`*sighs*`, `[burp]`, `(clears throat)`, `<laugh/>`), emoji and Unicode Private Use Area codepoints, then clipped cleanly to `maxTtsChars`.
- **Fallback rules:**
  - Offline nodes short-circuit before media download or STT and post the standard offline reply.
  - Encrypted attachments, oversized clips, STT failures or empty transcripts post a brief `m.notice` asking for text and do not dispatch.
  - Style LLM failures or timeouts fall back to deterministic speech cleaning and still synthesise the voice note.
  - TTS or Matrix media upload failures degrade silently, keeping the delivered `m.text` reply intact without error spam.
  - `/stop`, `/disconnect`, disabling, archiving, deleting or rebinding an agent aborts in-flight transcription and outbound voice replies cleanly.
