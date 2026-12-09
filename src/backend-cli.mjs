#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { BackendStore } from './backend-store.mjs';
import { startBackend } from './backend-service.mjs';
import { RelayError, requireValue } from './protocol.mjs';
import { configuredWebHosts } from './web-hosts.mjs';
import { serviceLock } from './service-lock.mjs';
import { releaseVersion } from './release-info.mjs';
import { initTelemetry, shutdownTelemetry, telemetryEnabled } from './telemetry.mjs';
import { readPrivateConfig } from './private-files.mjs';
import { safeErrorCode } from './telemetry-policy.mjs';

try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    'state-dir': { type: 'string' }, config: { type: 'string' }, port: { type: 'string' }, user: { type: 'string' }, 'matrix-config': { type: 'string' },
    'web-port': { type: 'string' }, 'web-allowed-host': { type: 'string', multiple: true }, 'no-web': { type: 'boolean' },
  } });
  if (telemetryEnabled()) await initTelemetry({ serviceName: 'herdr-relay-backend', serviceVersion: releaseVersion });
  requireValue(['init', 'serve'].includes(positionals[0]) && values['state-dir'], 'invalid_request',
    'Usage: node src/backend-cli.mjs init|serve --state-dir DIR [--config FILE] [--port PORT] [--web-port PORT | --no-web] [--web-allowed-host HOST ...] [--user ID] [--matrix-config FILE]');
  const directory = resolve(values['state-dir']);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const database = join(directory, 'backend.sqlite');
  const userId = values.user ?? 'owner';
  if (positionals[0] === 'init') {
    requireValue(values['matrix-config'] === undefined, 'invalid_request', '--matrix-config is only supported when serving the backend');
    requireValue(values['web-port'] === undefined && !values['no-web'] && !values['web-allowed-host'], 'invalid_request', 'Web console options are only supported when serving the backend');
    const path = join(directory, 'owner.json');
    requireValue(!existsSync(path), 'already_bootstrapped', 'Owner context already exists');
    const store = new BackendStore(database, { userId });
    try {
      const credential = store.bootstrap();
      writeFileSync(path, `${JSON.stringify({ protocol: 'relay/0.2', userId, token: credential.token })}\n`, { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ state: 'initialised', database, ownerContext: path }));
    } finally { store.close(); await shutdownTelemetry(); }
  } else {
    const config = values.config ? readPrivateConfig(resolve(values.config)) : {};
    requireValue(Object.keys(config).every(key => key === 'ingressKeys') &&
      (config.ingressKeys === undefined || Array.isArray(config.ingressKeys) && config.ingressKeys.length > 0 &&
      config.ingressKeys.every(key => typeof key === 'string' && key.length >= 16)), 'invalid_config', 'Only ingressKeys are supported');
    const port = Number(values.port ?? 3210);
    requireValue(Number.isInteger(port) && port >= 0 && port <= 65535, 'invalid_config', 'Invalid port');
    const webPort = values['no-web'] ? null : Number(values['web-port'] ?? 4319);
    requireValue(webPort === null || Number.isInteger(webPort) && webPort >= 0 && webPort <= 65535, 'invalid_config', 'Invalid web port');
    const webAllowedHosts = webPort === null ? [] : configuredWebHosts(values['web-allowed-host']);
    const unlock = serviceLock(directory);
    let backend;
    try { backend = await startBackend({ database, userId, port, webPort, webAllowedHosts, ingressKeys: config.ingressKeys, maintenanceFile: join(directory, 'maintenance.json'),
      matrixConfig: values['matrix-config'] }); }
    catch (error) { unlock(); throw error; }
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      void backend.close().finally(unlock).finally(() => shutdownTelemetry()).then(() => { process.exitCode = 0; });
    };
    process.once('SIGTERM', stop); process.once('SIGINT', stop);
    console.log(JSON.stringify({ state: 'listening', origin: backend.origin, protocol: 'relay/0.2', ...(backend.webOrigin && { webOrigin: backend.webOrigin }) }));
  }
} catch (error) {
  console.error(JSON.stringify({ code: safeErrorCode(error?.code) ?? 'backend_failed',
    message: error instanceof RelayError ? error.message : 'Backend failed to start' }));
  process.exitCode = 1;
  await shutdownTelemetry();
}
