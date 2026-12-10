# Relay web console

The backend serves the console on `127.0.0.1:4319` by default when started with the CLI. The native API remains on `127.0.0.1:3210`. Neither port needs to listen on a LAN interface.

```sh
herdr-relay native backend run \
  --state-dir "$HOME/.local/state/herdr-relay-backend" \
  --port 3210 --web-port 4319
```

- Use `--web-port PORT` to change the console port, or `--no-web` to disable it without disabling the native API.
- For the managed backend service, pass the same options to `herdr-relay backend install`.
- Use repeatable `--web-allowed-host HOST` flags or the comma-separated `RELAY_WEB_ALLOWED_HOSTS` environment variable for additional hostnames. Enter hostnames only, without schemes, ports or paths. Loopback hosts are allowed by default.

## Choose a surface

| Path | Use |
| --- | --- |
| `/` | Human console with a live task tree, fleet, inbox, grants and schedules. The inspector shows the selected record and its actions. Press `/` to search, `j`/`k` to move, `Enter` to focus the inspector, and `1`–`5` to change views. |
| `/agent` | Server-rendered console for browser agents. Use labelled native forms, stable links, `View JSON` or the embedded `relay-state` block. Writes return a receipt after redirecting. `Refresh view` reloads the snapshot. No live updates move rows whilst an agent is acting on them. |

In `/`, select an interactive agent on the **Agents** tab and use **Enable Matrix** or **Disable Matrix** in the inspector. The same controls are available in the `/agent/agents` directory and agent details. The console shows `Matrix: @<slug>` when remote access is enabled, and `Matrix: off` when the gateway is available but access is disabled. If the gateway is unavailable, you can still disable an agent that has remote access enabled. See the [Matrix gateway guide](matrix-gateway.md#opt-in-and-switch-chats) for the other controls and DM re-invites.

The console acts with owner authority, not individual Entra roles. The Cloudflare Access email is display metadata only. Restrict access to the owner and trusted operator surfaces. Do not expose the console listener directly or use a public Access bypass policy. Do not paste credentials into task descriptions, grants, comments or messages.

## Cloudflare Tunnel with Microsoft Entra ID

Create two self-hosted Access applications before routing traffic. Keep the existing **Service Auth** policy with the node's service token on `relay-api.example.com`. Use an **Allow** policy on `relay-ui.example.com`, require the Microsoft Entra ID identity provider and limit access to the owner's identity. Protect the entire hostname, including `/api/*`, `/api/events` and `/assets/*`.

Start the backend with the console hostname explicitly allowed:

```sh
herdr-relay native backend run \
  --state-dir "$HOME/.local/state/herdr-relay-backend" \
  --port 3210 --web-port 4319 \
  --web-allowed-host relay-ui.example.com
```

For a locally managed named tunnel, merge this into the `cloudflared` config. Keep your existing tunnel ID and credentials file. Do not rewrite the console origin request's Host unless the proxy preserves the allowlisted browser hostname in `X-Forwarded-Host`.

```yaml
ingress:
  - hostname: relay-api.example.com
    service: http://127.0.0.1:3210
  - hostname: relay-ui.example.com
    service: http://127.0.0.1:4319
  - service: http_status:404
```

Validate the ingress with `cloudflared tunnel ingress validate`. From a signed-out browser, verify that opening the console hostname requires Access sign-in. After signing in, open both surfaces and verify the live indicator on `/`. Test native API access separately using the [ingress check](installation-and-onboarding.md#3-establish-authenticated-ingress-for-remote-nodes).

## Verify locally

Run `npm run check` for syntax, module references and Markdown links. For the optional browser check, supply an existing Playwright install with Chromium available. No Playwright dependency is shipped with Relay:

```sh
RELAY_PLAYWRIGHT_MODULE=/absolute/path/to/node_modules/playwright node test/web-console-browser.mjs
```

It uses an in-memory backend and writes both verification screenshots to `/tmp/opencode/` by default.
