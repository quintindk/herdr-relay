import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { globSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const sourceDirectory = fileURLToPath(new URL('../', import.meta.url));
const development = /(?:^|\/)(?:tests?|__tests__|fixtures|node_modules|__pycache__)(?:\/|$)|(?:^|\/)(?:smoke[^/]*|[^/]*\.(?:test|spec)(?:\.[^/]*)?)(?:\/|$)/;
const privatePath = /(?:^|\/)(?:\.env(?:\.[^/]*)?|owner\.json|\.npmrc|\.firecrawl|\.git|\.worktrees|\.relay-workspace-owner|paperclip-final(?:-plan)?\.json)(?:\/|$)/;
const retired = /^(?:evaluation\/|services\/litellm\/|\.litellm\/|docs\/(?:archive\/|evidence\/|model-gateway\.md$))|(?:^|\/)(?:paperclip[^/]*|adapter|service|provider-selection|provider-journal)\.mjs$/;
const retiredEntrypoints = /^(?:src\/(?:remote(?:-adapter)?|task-identity-migration|native-board-cli|upgrade-native-decisions|(?:node-)?headless-connection)|packages\/opencode-relay\/(?:human-inbox(?:-notifications)?|human-proposals|operator-tools|decision|run-result-notice)|scripts\/(?:benchmark-baseline|migrate-task-references|(?:upgrade-baseline|historical-upgrade)-fixture|verify-(?:upgrade|installer-handover)))\.mjs$/;
const checkoutOnly = new Set(['packages/opencode-relay/pty-client.py', 'packages/opencode-relay/README.md']);
const excluded = path => checkoutOnly.has(path) || [development, privatePath, retired, retiredEntrypoints].some(pattern => pattern.test(path));

function referencedRuntimeScripts(cwd, runtimeFiles) {
  // Python 3.11+ is already required for Herdr setup and package verification.
  const herdrCommands = JSON.parse(execFileSync('python3', ['-c', `
import json, sys, tomllib
manifest = tomllib.loads(sys.stdin.read())
print(json.dumps([arg for section in ('actions', 'panes') for item in manifest.get(section, [])
    for arg in item.get('command', []) if isinstance(arg, str) and arg.startswith('scripts/')]))
`], { encoding: 'utf8', input: readFileSync(join(cwd, 'herdr-plugin.toml'), 'utf8') }));
  const moduleReferences = runtimeFiles.filter(path => path.startsWith('src/') && path.endsWith('.mjs')).flatMap(path =>
    readFileSync(join(cwd, path), 'utf8').match(/\bscripts\/(?:[\w.-]+\/)*[\w.-]+\.[a-z0-9]+\b/g) ?? []);
  // This operator command is distributed for manual use, not launched by Relay.
  return new Set([...herdrCommands, ...moduleReferences, 'scripts/telemetry-report.mjs']);
}

export function validatePackageFiles(files, { cwd = sourceDirectory } = {}) {
  const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
  const shipped = new Set(files.map(file => file.path));
  for (const path of shipped) assert.ok(!excluded(path), `Unexpected private, retired or development file: ${path}`);

  // Neither the runtime trees nor their referenced scripts depend on npm's allowlist.
  const runtimePaths = globSync(['src/**/*', 'packages/opencode-relay/**/*.{mjs,js,tsx,ts}',
    'packages/opencode-relay/package*.json', 'skills/*/SKILL.md'],
  { cwd, exclude: ['**/node_modules/**', '**/test/**'] });
  const runtimeFiles = runtimePaths.filter(path => !excluded(path) && statSync(join(cwd, path)).isFile());
  const required = [...runtimeFiles, ...referencedRuntimeScripts(cwd, runtimeFiles),
    'herdr-plugin.toml', 'CHANGELOG.md', `docs/release-${manifest.version}.md`];
  for (const path of required) assert.ok(shipped.has(path), `Missing runtime or release file: ${path}`);
  return shipped;
}
