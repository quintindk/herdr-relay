# Herdr Relay 1.3.1

16 December 2026

Adds four built-in Matrix voice personas for `vox.style` speech summaries.

## Changes

- **Matrix voice personas:** Added built-in spoken style prompts for `homer`
  (Homer Simpson), `frink` (Professor John Frink), `carl` (Carl Carlson), and
  `bob` (Sideshow Bob), bringing the built-in roster to ten characters
  alongside `lisa`, `skinner`, `barney`, `smithers`, `otto`, and `lenny`.

## Upgrade

Upgrade the backend service using the
[service upgrade procedure](https://github.com/quintindk/herdr-relay/blob/v1.3.1/docs/service-upgrades.md).
Node services and OpenCode plugins do not need to be restarted for voice
persona changes.

The protocol remains `relay/0.2`. SQLite schema versions remain backend `2` and
node `1`. No schema migration is required.
