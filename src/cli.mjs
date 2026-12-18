#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { RelayError, requireValue } from './protocol.mjs';
import { maintenanceCli, upgradeHelp } from './upgrade-cli.mjs';
import { releaseVersion } from './release-info.mjs';
import { nativeAdministrationGroups, nativeCliCollections } from './native-cli-surface.mjs';
import { main as native, nativeHelp } from './native-cli.mjs';
import { adminHelp, defaultBackendState } from './native-admin-cli.mjs';
import { extractEnvContext, initTelemetry, recordOperationMetric, shutdownTelemetry, telemetryEnabled, withSpan } from './telemetry.mjs';

const cliLoadStart = performance.now();
// Arguments after an unrecognised command may be arbitrary input, not operation labels.
const roots = new Set([...nativeAdministrationGroups, 'native', 'tui', 'matrix', 'secrets', 'upgrade', 'release', 'help', '--help', '-h', '--version']);
const actions = new Set([...nativeAdministrationGroups, ...Object.keys(nativeCliCollections), 'inbox', 'board', 'work', 'command',
  'status', 'install', 'run', 'init', 'backup', 'compact', 'inventory', 'bootstrap', 'join', 'ensure', 'recover',
  'configure-interactive', 'upgrade', 'shortcut', 'uninstall', 'plan', 'apply', 'rollback']);

const matrixHelp = `  matrix init --homeserver-url URL --server-name SERVER --owner-mxid MXID [--state-dir DIR]
    [--appservice-bind HOST] [--appservice-port PORT] [--appservice-url URL] [--force]
  matrix status [--state-dir DIR | --matrix-config FILE]  [local configuration only, never prints tokens]`;

const secretsHelp = '  secrets status [--state-dir DIR]  [local configuration only, never reads token contents]';

export const help = `herdr-relay ${releaseVersion}
Native tasks, agent collaboration and node services for Herdr and OpenCode.

${upgradeHelp}
${nativeHelp}

${adminHelp}

${matrixHelp}
${secretsHelp}
  tui [--context OPERATOR_JSON] [--json]  [Tasks, Agents, Inbox, Grants and Schedule]
Use native task/agent/execution commands with the native prefix.
Service maintenance preserves existing identities, credentials, journals and work.`;

export async function main(args = process.argv.slice(2)) {
  if (telemetryEnabled()) await initTelemetry({ serviceName: 'herdr-relay-cli', serviceVersion: releaseVersion });
  const command = roots.has(args[0]) ? args[0] : args.length ? 'unknown' : 'help';
  const action = roots.has(args[0]) && actions.has(args[1]) ? args[1] : 'default';
  return withSpan('cli.command', { parentContext: extractEnvContext(), attributes: { 'cli.command': command, 'cli.action': action } },
    () => runCommand(args));
}

async function runCommand(args) {
  if (args.length === 1 && args[0] === '--version') { console.log(releaseVersion); return; }
  if (!args.length || args.length === 1 && ['--help', '-h', 'help'].includes(args[0])) { console.log(help); return; }
  if (await maintenanceCli(args)) return;
  if (args[0] === 'secrets') return secretsCommand(args.slice(1));
  if (args[0] === 'matrix') return matrixCommand(args.slice(1));
  if (args[0] === 'native') return native(args.slice(1));
  if (args[0] === 'tui') return native(['board', ...args.slice(1)]);
  if (nativeAdministrationGroups.includes(args[0])) return native(args);
  requireValue(false, 'unsupported_command', 'Unsupported command. Use herdr-relay --help for the native CLI. No operation was attempted.');
}

async function secretsCommand([action, ...args]) {
  requireValue(process.env.RELAY_CLI_READ_ONLY !== '1' && !process.env.RELAY_CLI_EXECUTION_ID,
    'secret_cli_forbidden', 'Secrets configuration requires a local operator', 403);
  if (!action || action === '--help' || args.includes('--help')) { console.log(secretsHelp); return; }
  requireValue(action === 'status', 'invalid_request', 'Use secrets status');
  let values;
  try { ({ values } = parseArgs({ args, options: { 'state-dir': { type: 'string' } } })); }
  catch { throw new RelayError('invalid_request', 'Invalid secrets status arguments'); }
  const stateDir = resolve(values['state-dir'] ?? defaultBackendState());
  const { loadSecretsConfig, redactSecretsConfig } = await import('./secrets-config.mjs');
  console.log(JSON.stringify(redactSecretsConfig(loadSecretsConfig(stateDir), join(stateDir, 'secrets.json')), null, 2));
}

async function matrixCommand(args) {
  if (!args.length || args.includes('--help')) { console.log(matrixHelp); return; }
  requireValue(process.env.RELAY_CLI_READ_ONLY !== '1' && !process.env.RELAY_CLI_EXECUTION_ID,
    'execution_cli_scope', 'Matrix configuration requires a local operator', 403);
  const [action, ...flags] = args;
  requireValue(['init', 'status'].includes(action), 'invalid_request', 'Use matrix init or matrix status');
  const allowed = action === 'init' ? ['state-dir', 'homeserver-url', 'server-name', 'owner-mxid', 'appservice-bind', 'appservice-port', 'appservice-url']
    : ['state-dir', 'matrix-config'];
  const { values } = parseArgs({ args: flags, options: { ...Object.fromEntries(allowed.map(key => [key, { type: 'string' }])),
    ...(action === 'init' ? { force: { type: 'boolean' } } : {}) } });
  const stateDir = values['state-dir'] ?? defaultBackendState();
  const { initMatrixConfig, loadMatrixConfig } = await import('./matrix-config.mjs');
  let status;
  if (action === 'init') {
    const port = values['appservice-port'];
    requireValue(port === undefined || /^[0-9]+$/.test(port), 'invalid_request', 'Invalid --appservice-port');
    status = initMatrixConfig({ stateDir, homeserverUrl: values['homeserver-url'], serverName: values['server-name'], ownerMxid: values['owner-mxid'],
      appserviceBind: values['appservice-bind'], appservicePort: port === undefined ? undefined : Number(port),
      appserviceUrl: values['appservice-url'], force: values.force });
  } else {
    requireValue(!values['state-dir'] || !values['matrix-config'], 'invalid_request', 'Choose --state-dir or --matrix-config');
    const configPath = resolve(values['matrix-config'] ?? join(stateDir, 'matrix.json'));
    const configured = existsSync(configPath);
    const config = configured ? loadMatrixConfig(configPath) : { enabled: false };
    status = { configPath, configured, enabled: config.enabled, ...(config.enabled ? { serverName: config.serverName, ownerMxid: config.ownerMxid,
      homeserverUrl: config.homeserverUrl, appserviceUrl: config.appserviceUrl, appserviceBind: config.appserviceBind, appservicePort: config.appservicePort,
      ...(config.vox?.enabled ? { vox: { enabled: true, baseUrl: config.vox.baseUrl, sttModel: config.vox.sttModel,
        sttLanguage: config.vox.sttLanguage, ttsFormat: config.vox.ttsFormat, echoTranscript: config.vox.echoTranscript,
        inboxVoice: config.vox.inboxVoice,
        cloudflareAccess: Boolean(config.vox.cloudflareAccess),
        style: { baseUrl: config.vox.style.baseUrl, model: config.vox.style.model, reasoningEffort: config.vox.style.reasoningEffort,
          cloudflareAccess: Boolean(config.vox.style.cloudflareAccess) } } } : {}) } : {}) };
  }
  console.log(JSON.stringify(status, null, 2));
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    if (telemetryEnabled()) {
      await initTelemetry({ serviceName: 'herdr-relay-cli', serviceVersion: releaseVersion });
      recordOperationMetric({ name: 'cli.startup', durationMs: performance.now() - cliLoadStart, status: 'ok' });
    }
    await main();
  }
  catch (error) {
    console.error(JSON.stringify({ code: error.code ?? 'cli_failed', message: error.message,
      ...(error instanceof RelayError && Number.isInteger(error.status) ? { status: error.status } : {}) }));
    process.exitCode = 1;
  }
  finally { await shutdownTelemetry(); }
}
