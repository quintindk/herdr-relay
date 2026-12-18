import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { debuglog } from 'node:util';
import { RelayError, requireValue } from './protocol.mjs';
import { secretHostname } from './secrets-origins.mjs';

const check = (ok, field) => requireValue(ok, 'invalid_secrets_config', `Invalid secrets configuration: ${field}`);
const text = value => typeof value === 'string' && value.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(value);

const childProcessDebug = debuglog('child_process');
export function assertSafeChildProcessDebug() {
  // Node snapshots NODE_DEBUG at startup. Also reject patterns inherited by a new Node child.
  const category = 'child_process';
  const enabled = (process.env.NODE_DEBUG ?? '').toLowerCase().split(',').some(pattern => {
    const parts = pattern.split('*');
    if (parts.length === 1) return pattern === category;
    const first = parts.shift(), last = parts.pop();
    if (!category.startsWith(first) || !category.endsWith(last)) return false;
    let offset = first.length;
    for (const part of parts) {
      if (!part) continue;
      const next = category.indexOf(part, offset);
      if (next === -1) return false;
      offset = next + part.length;
    }
    return offset <= category.length - last.length;
  });
  requireValue(!childProcessDebug.enabled && !enabled, 'child_process_debug_forbidden',
    'Disable child_process diagnostics before handling secrets', 503);
}

function privateFile(path, { optional = false, read = false, maxBytes = 16384, field }) {
  let fd;
  try {
    // Open first and check the same descriptor we read. Non-blocking avoids hanging on FIFOs.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    check(false, field);
  }
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && (stat.mode & 0o077) === 0 && stat.size <= maxBytes, field);
    if (!read) return;
    const bytes = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    check(length <= maxBytes, field);
    return bytes.toString('utf8', 0, length);
  } catch {
    check(false, field);
  } finally { closeSync(fd); }
}

export function loadSecretsConfig(stateDirectory) {
  const content = privateFile(join(stateDirectory, 'secrets.json'), { optional: true, read: true, field: 'private secrets.json required' });
  if (content === null) return null;
  let input;
  try { input = JSON.parse(content); } catch { check(false, 'valid JSON required'); }
  const keys = ['enabled', 'bwsBinary', 'tokenFile', 'writeTokenFile', 'defaultProject', 'metadataTtlMs', 'originAliases'];
  check(input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).every(key => keys.includes(key)), 'configuration fields');
  const { enabled, bwsBinary = 'bws', tokenFile, writeTokenFile, defaultProject, metadataTtlMs = 30000 } = input;
  check(typeof enabled === 'boolean', 'enabled');
  check(text(bwsBinary), 'bwsBinary');
  check(defaultProject === undefined || text(defaultProject) && defaultProject.length <= 128, 'defaultProject');
  check(Number.isSafeInteger(metadataTtlMs) && metadataTtlMs >= 1000 && metadataTtlMs <= 300000, 'metadataTtlMs');
  const config = { enabled, bwsBinary: bwsBinary.includes('/') ? resolve(stateDirectory, bwsBinary) : bwsBinary, defaultProject, metadataTtlMs };
  if (input.originAliases !== undefined) {
    const aliases = input.originAliases;
    check(aliases && typeof aliases === 'object' && !Array.isArray(aliases) && Object.keys(aliases).length <= 128, 'originAliases');
    const normal = new Map();
    for (const [source, targets] of Object.entries(aliases)) {
      const host = secretHostname(source);
      check(host && !normal.has(host) && Array.isArray(targets) && targets.length > 0 && targets.length <= 32 && targets.every(secretHostname), 'originAliases');
      normal.set(host, [...new Set(targets.map(secretHostname))]);
    }
    config.originAliases = Object.fromEntries(normal);
  }
  for (const [field, path] of Object.entries({ tokenFile, writeTokenFile })) {
    if (path === undefined && (field !== 'tokenFile' || !enabled)) continue;
    check(text(path), field);
    config[field] = resolve(stateDirectory, path);
    privateFile(config[field], { field });
  }
  return config;
}

export function redactSecretsConfig(config, configPath) {
  return { configPath, configured: config != null, enabled: config?.enabled ?? false, bwsBinary: config?.bwsBinary ?? 'bws',
    tokenFile: config?.tokenFile ?? null, writeTokenFile: config?.writeTokenFile ?? null, defaultProject: config?.defaultProject ?? null,
    metadataTtlMs: config?.metadataTtlMs ?? 30000 };
}

export function readSecretsToken(filePath) {
  const field = 'private token file with one BWS_ACCESS_TOKEN required';
  const content = privateFile(filePath, { read: true, field }).trim();
  if (/[\r\n]/.test(content)) throw new RelayError('invalid_secrets_config', `Invalid secrets configuration: ${field}`);
  let token = content.replace(/^(?:export[ \t]+)?BWS_ACCESS_TOKEN[ \t]*=[ \t]*/, '');
  if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) token = token.slice(1, -1);
  check(/^[\x21-\x7e]+$/.test(token), field);
  return token;
}
