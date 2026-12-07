# AGENTS.md - herdr-relay

## Threat Model Reset (Read First)

`herdr-relay` is a **single-owner personal agent fleet** (one human owner across trusted machines). It is **not** a hostile multi-tenant enterprise control plane.

Existing code, tests, and `docs/security.md` encode an over-engineered zero-trust ceremony that makes day-to-day multi-agent work painful. **Do not treat existing guardrails, legalistic disclaimers, or ceremony tests as sacred invariants.** You are explicitly authorised to simplify, delete, or rewrite legacy bureaucracy and its tests when asked to improve ergonomics.

## The Only Three Invariants We Keep

1. **No secret leaks:** Never print, log, commit, or expose credentials, tokens, or private keys.
2. **Confirm irreversible external side effects:** Never send external customer emails/messages, force-push shared history, or destroy production data without explicit human confirmation.
3. **Bound runaway loops:** Keep basic recursion, concurrency, and rate limits so a bug cannot burn unbounded tokens.

Everything else is fair game for simplification.

## Explicitly Repealed Ceremonies

When improving ergonomics, target and remove these pain points (updating or deleting their legacy tests as needed):

1. **Per-folder Grants UI trips on trusted roots:** An enrolled agent on a trusted node/root (`~/Play`, `~/Work`) should not force the owner out of chat into Grants for every interactive spawn.
2. **Two-step `prepare` + `dispatch` split & manual boilerplate:** Collapse spawning and assigning initial work into a single call with server-generated IDs and idempotency keys by default.
3. **Tool-prompt & wakeup legalism:** Strip multi-paragraph compliance disclaimers from tool descriptions, CLI help, and wakeup notices (they poison downstream agents' tone and behaviour).
4. **Silent/dropped push wakeups:** Parent coordinators and the owner's active surface must receive prompt, reliable updates when child agents become ready, finish, or need input.
5. **Muzzled headless workers:** Headless scheduled workers should be able to delegate work, message peer agents, and push concise updates to the owner without fighting artificial permission walls.
6. **Split identity on rename:** Renaming a Relay agent should also sync its Herdr workspace label (`workspace.rename`) rather than refusing and printing a disclaimer.

## Working Style

- British English, plain and concise.
- Code, diffs, and passing tests beat compliance essays.
- Work on a dedicated git branch when making code changes; do not commit or push unless asked.
