import { randomBytes, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join, resolve } from 'node:path';
import { requireValue } from './protocol.mjs';

const localpart = /^[a-z0-9._=-]+$/;
const bearerToken = value => typeof value === 'string' && value.length > 0 && !/[^\x21-\x7e]/.test(value);
const check = (ok, field) => requireValue(ok, 'invalid_matrix_config', `Invalid Matrix configuration: ${field}`);

function httpUrl(value, field) {
  let url;
  try { url = new URL(value); } catch { /* Never report URL contents. */ }
  check(typeof value === 'string' && url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
    !url.search && !url.hash, field);
  return url.href.replace(/\/$/, '');
}

export function loadMatrixConfig(pathOrObject) {
  let input = pathOrObject;
  if (typeof input === 'string') {
    try { input = JSON.parse(readFileSync(input, 'utf8')); }
    catch { check(false, 'cannot read a valid JSON file'); }
  }
  check(input && typeof input === 'object' && !Array.isArray(input), 'object required');
  check(typeof input.enabled === 'boolean', 'enabled');
  const { emitCommentary = false, emitUsage = false, emitTurnStop = false, threadPerSession = false } = input;
  check(typeof emitCommentary === 'boolean', 'emitCommentary');
  check(typeof emitUsage === 'boolean', 'emitUsage');
  check(typeof emitTurnStop === 'boolean', 'emitTurnStop');
  check(typeof threadPerSession === 'boolean', 'threadPerSession');
  if (!input.enabled) return { enabled: false };
  const { serverName, ownerMxid, asToken, hsToken, appserviceBind = '127.0.0.1', appservicePort = 8790,
    senderLocalpart = 'relay-gateway', inboxLocalpart = 'inbox', maxHops = 4 } = input;
  const server = typeof serverName === 'string' && /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([0-9]{1,5}))?$/i.exec(serverName);
  check(server && (!server[2] || (Number(server[2]) > 0 && Number(server[2]) <= 65535)) &&
    (!server[1].startsWith('[') || isIP(server[1].slice(1, -1)) === 6), 'serverName');
  const suffix = `:${serverName}`;
  const owner = typeof ownerMxid === 'string' && ownerMxid.startsWith('@') && ownerMxid.endsWith(suffix) &&
    ownerMxid.slice(1, -suffix.length);
  check(owner && localpart.test(owner), 'ownerMxid must be on serverName');
  check(bearerToken(asToken), 'asToken');
  check(bearerToken(hsToken), 'hsToken');
  check(typeof appserviceBind === 'string' && /^[a-z0-9.:-]+$/i.test(appserviceBind), 'appserviceBind');
  check(Number.isInteger(appservicePort) && appservicePort >= 0 && appservicePort <= 65535, 'appservicePort');
  check(typeof senderLocalpart === 'string' && localpart.test(senderLocalpart) && senderLocalpart !== owner, 'senderLocalpart');
  check(typeof inboxLocalpart === 'string' && localpart.test(inboxLocalpart) && inboxLocalpart !== owner && inboxLocalpart !== senderLocalpart, 'inboxLocalpart');
  check(Number.isSafeInteger(maxHops) && maxHops >= 0 && maxHops <= 4, 'maxHops must be between 0 and 4');
  const urlHost = isIP(appserviceBind) === 6 ? `[${appserviceBind}]` : appserviceBind;
  return { enabled: true, homeserverUrl: httpUrl(input.homeserverUrl, 'homeserverUrl'), serverName, ownerMxid,
    appserviceBind, appservicePort, appserviceUrl: httpUrl(input.appserviceUrl ?? `http://${urlHost}:${appservicePort}`, 'appserviceUrl'),
    asToken, hsToken, senderLocalpart, inboxLocalpart, maxHops, emitCommentary, emitUsage, emitTurnStop, threadPerSession };
}

export function renderRegistrationYaml(input) {
  const config = loadMatrixConfig(input);
  check(config.enabled, 'enabled registration required');
  const domain = config.serverName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const quote = JSON.stringify;
  return `id: "herdr-relay"
url: ${quote(config.appserviceUrl)}
as_token: ${quote(config.asToken)}
hs_token: ${quote(config.hsToken)}
sender_localpart: ${quote(config.senderLocalpart)}
rate_limited: false
namespaces:
  users:
    - exclusive: false
      regex: ${quote(`^@[a-z0-9._-]+:${domain}$`)}
  aliases:
    - exclusive: false
      regex: ${quote(`^#${config.inboxLocalpart.replace(/\./g, '\\.')}:${domain}$`)}
    - exclusive: true
      regex: ${quote(`^#relay-dm-[a-f0-9]{64}:${domain}$`)}
  rooms: []
`;
}

export function initMatrixConfig({ stateDir, homeserverUrl, serverName, ownerMxid, appserviceBind, appservicePort, appserviceUrl, force = false }) {
  check(typeof stateDir === 'string' && stateDir.length > 0, 'state directory required');
  const config = loadMatrixConfig({ enabled: true, homeserverUrl, serverName, ownerMxid, appserviceBind, appservicePort, appserviceUrl,
    asToken: randomBytes(32).toString('hex'), hsToken: randomBytes(32).toString('hex') });
  const directory = resolve(stateDir);
  const configPath = join(directory, 'matrix.json'), registrationPath = join(directory, 'matrix-registration.yaml');
  const files = [[registrationPath, renderRegistrationYaml(config)], [configPath, `${JSON.stringify(config, null, 2)}\n`]];
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const [path] of files) {
    const existing = lstatSync(path, { throwIfNoEntry: false });
    requireValue(!existing || force && existing.isFile(), 'matrix_config_exists',
      'Matrix configuration or registration already exists. Use --force to replace regular files and rotate both tokens');
  }
  const staged = [], created = [];
  try {
    for (const [path, value] of files) {
      const temp = `${path}.${randomUUID()}`;
      staged.push([temp, path]);
      writeFileSync(temp, value, { mode: 0o600, flag: 'wx', flush: true });
    }
    for (const [temp, path] of staged) {
      if (force) renameSync(temp, path);
      else { linkSync(temp, path); created.push(path); }
    }
  } catch (error) {
    for (const path of created) unlinkSync(path);
    if (error.code === 'EEXIST') requireValue(false, 'matrix_config_exists', 'Matrix configuration or registration already exists');
    throw error;
  } finally {
    for (const [temp] of staged) if (existsSync(temp)) unlinkSync(temp);
  }
  const fd = openSync(directory, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
  return { enabled: true, configPath, registrationPath, homeserverUrl: config.homeserverUrl, serverName, ownerMxid,
    appserviceUrl: config.appserviceUrl, registrationCommand: '!admin appservices register',
    guidance: 'In the Continuwuity admin room, send !admin appservices register followed by a fenced YAML block containing the registration file. Keep both files private.' };
}
