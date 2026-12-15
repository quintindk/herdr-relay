# Herdr Relay 1.1.0

15 December 2026

Send voice notes to agents in Matrix direct chats and receive spoken summaries
alongside the full written replies. Relay Inbox also reads alerts aloud and
accepts spoken answers to owner questions.

## Changes

- **Matrix voice notes:** In a one-to-one direct message (DM), Relay uses the
  OpenAI-compatible `vox` speech endpoints to transcribe inbound `m.audio` and
  echoes the transcript in a quiet `🎙️` notice by default. Normal Markdown
  replies still stream as `m.text`. Relay adds an MSC3245 Ogg/Opus voice note
  only when the prompt was a voice note.
- **Relay Inbox voice notes:** With `vox` enabled, `#inbox` adds styled MSC3245
  voice notes to alerts, owner messages, execution failures and owner questions.
  `vox.inboxVoice` defaults to `true`. Relay uses the sending agent's voice and
  persona where mapped. Unmapped senders, including headless workers, and
  system failures use `default`, the British briefing persona with the
  `UK_George` voice when mapped in `vox`.
- **Answer Inbox questions:** Reply by text or voice to either the question's
  text message or its voice note. Relay transcribes voice replies and saves the
  transcript as the answer to the durable Relay question. `/mute` suppresses
  outbound Inbox voice notes and cancels in-flight synthesis without
  interrupting voice answers.
- **Spoken summaries:** `vox.style` uses a local or Cloudflare Access-protected
  OpenAI-compatible language model. It defaults to `qwen4-35b-a3b-uncensored`
  with `reasoning_effort: "medium"` and no Relay `max_tokens` cap. Relay includes
  personas for `lisa`, `skinner`, `barney`, `smithers`, `otto` and `lenny`, with
  per-slug overrides. If the style request fails, Relay applies the same
  deterministic ZONOS3 speech cleaning to the written reply.
- **Room and lifecycle controls:** Voice notes require strict one-to-one
  membership in `#inbox` and agent DMs. Shared rooms do not support voice
  notes. `/stop`, `/disconnect`, disablement, archival, deletion and rebinding
  abort in-flight agent voice work.
- **Voice limits and status:** The bridge and style stages each accept up to
  256,000 input characters. The speech synthesis limit defaults to 4,000
  characters and can be raised to 16,000. Voice read and style timeouts default
  to 300 seconds and can be raised to 1,800 seconds. `herdr-relay matrix status`
  shows redacted `vox` settings, including `vox.style.reasoningEffort`.

## Upgrade

Upgrade the backend, participating nodes and OpenCode plugins using the
[service upgrade procedure](https://github.com/quintindk/herdr-relay/blob/v1.1.0/docs/service-upgrades.md).
Activating the CLI alone does not update running services or plugins.

The protocol remains `relay/0.2`. SQLite schema versions remain backend `2` and
node `1`. No schema migration is required.
