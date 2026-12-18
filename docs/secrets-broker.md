# Secrets broker

## Backend setup

Install the Bitwarden Secrets Manager command-line tool (`bws`) on the backend
host (`powerplant`). Other Relay nodes do not need `bws` or a Bitwarden token.

Save `secrets.json` in the backend state directory with mode `0600`:

```json
{
  "enabled": true,
  "bwsBinary": "/usr/local/bin/bws",
  "tokenFile": "bws-read.token",
  "writeTokenFile": "bws-write.token",
  "defaultProject": "herdr-relay-personal",
  "metadataTtlMs": 30000,
  "originAliases": { "www.woolworths.co.za": ["accounts.woolworths.co.za"] }
}
```

Use private (`0600`) files containing one token each. Relative file paths are
relative to the backend state directory. `writeTokenFile` is optional: if
omitted, writes use the read token and fail if it lacks write permission. Run
`herdr-relay secrets status --state-dir DIR` on the backend to inspect local
configuration without reading token contents. Restart the backend after changes.

Store each login as a flat JSON object with named fields, such as `GODADDY_URL`,
`GODADDY_USERNAME`, `GODADDY_PASSWORD` and `GODADDY_TOTP`. HTTPS `*_URL` fields
declare permitted browser hosts and their strict subdomains. Relay does not
infer sibling hosts from `www.`. To permit a sibling, add another HTTPS URL
field, a comma-separated `ALLOWED_ORIGINS` or `*_ALLOWED_ORIGINS` field with
bare hostnames, or an explicit `originAliases` rule in `secrets.json`.
Relay generates time-based one-time password
codes from `*_TOTP` seeds and delivers them as `*_TOTP_CODE`. Agent tools cannot
retrieve the raw seed. A plain string entry is available as `VALUE`.

## Owner terminal commands

Run these with an owner context (`RELAY_NATIVE_CONTEXT` or `--context`):

```sh
herdr-relay native secret list --project herdr-relay-personal
herdr-relay native secret put godaddy --prompt --field GODADDY_PASSWORD
herdr-relay native secret exec --key godaddy --fields GODADDY_PASSWORD -- node ./login.mjs
herdr-relay native secret audit --agent frink --limit 25
herdr-relay native secret policy frink --projects herdr-relay-personal --inject godaddy
herdr-relay native secret delete obsolete-key --yes
```

`put` merges by default. Use `--replace` for a complete replacement and use
`--prompt`, `--stdin`, `--from-env` or `--file` to supply values without putting
them in shell history. `bws` 2.1.0 accepts create/edit values only as a child
process argument, which is why writes belong on the trusted single-owner
backend host. Relay does not invoke a shell or put the Bitwarden token in the
argument list. Agent tools cannot write to Bitwarden or change secret policy.

Policy denies access by default. `--inject` and `--read` grant separate rights,
`--deny` overrides both, and `--clear` removes access. Use the terminal policy
command or the Web Console. The backend rejects policy changes sent through
generic agent lifecycle commands, including from older CLI bridges. Audit
records contain access and policy decision metadata, not values.

## Agent workflows

- **Standalone Playwright on `frink`:** call `relay_secret_exec` with
  `secrets: [{ "key": "godaddy" }]` and
  `command: ["node", "./login.mjs"]`. Read named fields from `process.env`
  inside the script. Keep the working directory inside the enrolled workspace
  and do not print or persist credentials. The command inherits a fixed list
  of runtime variables plus the chosen secret fields. Reserved names such as
  `PATH`, `NODE_OPTIONS`, `LD_*` and `DBUS_*` cannot be injected. A private pipe
  delivers fields inside the scope, not through the systemd launcher's environment.
  Known representations are redacted from captured output. Redaction cannot cover arbitrary transformations or
  files written by the script. `relay_secret_exec` requires Linux cgroup v2
  containment via `systemd --user`, active on `powerplant`, `sector7g` and
  `monorail`. Without it, Relay returns `503` before fetching secrets. The
  execution slot stays occupied if Relay cannot confirm scope cleanup.
- **Playwright Model Context Protocol (MCP):** start a trusted local Chromium
  instance with its Chrome DevTools Protocol listener on loopback. Configure
  Playwright MCP with `--cdp-endpoint http://127.0.0.1:9222`. Use Playwright to
  navigate and inspect the form, then call `relay_secret_browser_fill` with
  `key`, `field` and `selector`, for example `godaddy`, `GODADDY_TOTP_CODE` and
  `input[autocomplete="one-time-code"]`. The default endpoint is the same
  loopback address and port. Relay binds the fill to the audited HTTPS origin (including any non-default port)
  and the live document. Set `submit: true` only to submit the focused field's
  form or send Enter events. Do not expose the debugging
  port to the network.
- **Plaintext:** prefer blind exec or fill. Use `relay_secret_get` only if
  plaintext is necessary and policy allows it, with a reason such as
  `verification`. The selected values enter the conversation. Store only
  `bws:<key>` pointers in operational memory.
