import { randomBytes, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join, resolve } from 'node:path';
import { cloudflareTransportFromFile } from './native-onboarding.mjs';
import { requireValue } from './protocol.mjs';

const localpart = /^[a-z0-9._=-]+$/;
const personaSlug = /^[a-z0-9._-]{1,64}$/;
const reservedKeys = new Set(['__proto__', 'constructor', 'prototype']);
const ttsFormats = new Set(['ogg', 'wav', 'mp3', 'flac']);
const bearerToken = value => typeof value === 'string' && value.length > 0 && !/[^\x21-\x7e]/.test(value);
const check = (ok, field) => requireValue(ok, 'invalid_matrix_config', `Invalid Matrix configuration: ${field}`);
const plainObject = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const safeInt = (value, min, max, field) => {
  check(Number.isSafeInteger(value) && value >= min && value <= max, field);
  return value;
};

function httpUrl(value, field) {
  let url;
  try { url = new URL(value); } catch { /* Never report URL contents. */ }
  check(typeof value === 'string' && url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
    !url.search && !url.hash, field);
  return url.href.replace(/\/$/, '');
}

function isSecureOrLoopback(urlString) {
  const url = new URL(urlString);
  return url.protocol === 'https:' ||
    url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname.toLowerCase());
}

function optionalText(value, fallback, field, { allowControl = false } = {}) {
  const resolved = value === undefined ? fallback : value;
  if (resolved === null) return null;
  check(typeof resolved === 'string' && resolved.trim().length > 0 && (allowControl || !/[\x00-\x1f\x7f]/.test(resolved)), field);
  return resolved.trim();
}

function resolveCloudflareAccess(section, prefix, inherited = null) {
  const hasInline = section.cloudflareAccess !== undefined;
  const hasFile = section.cloudflareAccessFile !== undefined;
  check(!(hasInline && hasFile), `${prefix}.cloudflareAccess and ${prefix}.cloudflareAccessFile cannot both be set`);
  if (!hasInline && !hasFile) return inherited ? { ...inherited } : null;
  if (hasFile) {
    check(typeof section.cloudflareAccessFile === 'string' && section.cloudflareAccessFile.trim().length > 0, `${prefix}.cloudflareAccessFile`);
    let loaded;
    try { loaded = cloudflareTransportFromFile(section.cloudflareAccessFile).cloudflareAccess; }
    catch { check(false, `${prefix}.cloudflareAccessFile`); }
    check(bearerToken(loaded.clientId) && bearerToken(loaded.clientSecret), `${prefix}.cloudflareAccessFile`);
    return { clientId: loaded.clientId, clientSecret: loaded.clientSecret };
  }
  if (section.cloudflareAccess === null) return null;
  check(plainObject(section.cloudflareAccess) && bearerToken(section.cloudflareAccess.clientId) &&
    bearerToken(section.cloudflareAccess.clientSecret), `${prefix}.cloudflareAccess`);
  return { clientId: section.cloudflareAccess.clientId, clientSecret: section.cloudflareAccess.clientSecret };
}

function parseVoxConfig(vox) {
  check(plainObject(vox), 'vox');
  check(typeof vox.enabled === 'boolean', 'vox.enabled');
  const { inboxVoice = true } = vox;
  check(typeof inboxVoice === 'boolean', 'vox.inboxVoice');
  if (!vox.enabled) return { enabled: false };
  const baseUrl = httpUrl(vox.baseUrl ?? 'http://127.0.0.1:8795', 'vox.baseUrl');
  const sttModel = optionalText(vox.sttModel, 'bark-3.0-pro', 'vox.sttModel');
  const sttLanguage = optionalText(vox.sttLanguage, 'en', 'vox.sttLanguage');
  const rawKeywords = vox.sttKeywords ?? [];
  check(Array.isArray(rawKeywords) && rawKeywords.length <= 64 &&
    rawKeywords.every(item => typeof item === 'string' && item.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(item)), 'vox.sttKeywords');
  const sttKeywords = rawKeywords.map(item => item.trim());
  const ttsFormat = vox.ttsFormat ?? 'ogg';
  check(typeof ttsFormat === 'string' && ttsFormats.has(ttsFormat), 'vox.ttsFormat');
  const maxInputBytes = safeInt(vox.maxInputBytes ?? 25 * 1024 * 1024, 1, 100 * 1024 * 1024, 'vox.maxInputBytes');
  const maxTtsChars = safeInt(vox.maxTtsChars ?? 4000, 100, 16_000, 'vox.maxTtsChars');
  const maxConcurrency = safeInt(vox.maxConcurrency ?? 2, 1, 4, 'vox.maxConcurrency');
  const connectTimeoutMs = safeInt(vox.connectTimeoutMs ?? 15_000, 500, 120_000, 'vox.connectTimeoutMs');
  const timeoutMs = safeInt(vox.timeoutMs ?? 300_000, 1000, 1_800_000, 'vox.timeoutMs');
  const echoTranscript = vox.echoTranscript ?? true;
  check(typeof echoTranscript === 'boolean', 'vox.echoTranscript');
  const cloudflareAccess = resolveCloudflareAccess(vox, 'vox', null);
  check(!cloudflareAccess || isSecureOrLoopback(baseUrl), 'vox.cloudflareAccess requires HTTPS or loopback vox.baseUrl');

  const rawStyle = vox.style ?? {};
  check(plainObject(rawStyle), 'vox.style');
  const styleBaseUrl = httpUrl(rawStyle.baseUrl ?? 'http://127.0.0.1:1234/v1', 'vox.style.baseUrl');
  const styleModel = optionalText(rawStyle.model, 'qwen4-35b-a3b-uncensored', 'vox.style.model');
  check(styleModel !== null, 'vox.style.model');
  const apiKey = rawStyle.apiKey === undefined || rawStyle.apiKey === null ? null : rawStyle.apiKey;
  check(apiKey === null || bearerToken(apiKey), 'vox.style.apiKey');
  check(!apiKey || isSecureOrLoopback(styleBaseUrl), 'vox.style.apiKey requires HTTPS or loopback vox.style.baseUrl');
  const styleTimeoutMs = safeInt(rawStyle.timeoutMs ?? 300_000, 1000, 1_800_000, 'vox.style.timeoutMs');
  const reasoningEffort = rawStyle.reasoningEffort === undefined ? 'medium' : rawStyle.reasoningEffort;
  check([null, 'none', 'low', 'medium', 'high'].includes(reasoningEffort), 'vox.style.reasoningEffort');
  const maxTokens = rawStyle.maxTokens ?? null;
  if (maxTokens !== null) safeInt(maxTokens, 1, 1_000_000, 'vox.style.maxTokens');
  const styleAccess = resolveCloudflareAccess(rawStyle, 'vox.style', cloudflareAccess);
  check(!styleAccess || isSecureOrLoopback(styleBaseUrl), 'vox.style.cloudflareAccess requires HTTPS or loopback vox.style.baseUrl');
  const defaultPrompt = optionalText(rawStyle.defaultPrompt, null, 'vox.style.defaultPrompt', { allowControl: true });
  const rawPersonas = rawStyle.personas ?? {};
  check(plainObject(rawPersonas), 'vox.style.personas');
  const personas = Object.fromEntries(Object.entries(rawPersonas).map(([slug, prompt]) => {
    check(personaSlug.test(slug) && !reservedKeys.has(slug) && typeof prompt === 'string' && prompt.trim().length > 0, 'vox.style.personas');
    return [slug, prompt.trim()];
  }));

  return {
    enabled: true, baseUrl, sttModel, sttLanguage, sttKeywords, ttsFormat, maxInputBytes, maxTtsChars,
    maxConcurrency, connectTimeoutMs, timeoutMs, echoTranscript, inboxVoice, cloudflareAccess,
    style: { baseUrl: styleBaseUrl, model: styleModel, apiKey, timeoutMs: styleTimeoutMs, reasoningEffort, maxTokens,
      cloudflareAccess: styleAccess, defaultPrompt, personas },
  };
}

function parseMediaConfig(media = {}) {
  check(plainObject(media), 'media');
  const { enabled = true, maxInboundBytes = 25 * 1024 * 1024, maxOutboundBytes = 25 * 1024 * 1024,
    stagingTtlMs = 15 * 60 * 1000 } = media;
  check(typeof enabled === 'boolean', 'media.enabled');
  return { enabled,
    maxInboundBytes: safeInt(maxInboundBytes, 1024, 100 * 1024 * 1024, 'media.maxInboundBytes'),
    maxOutboundBytes: safeInt(maxOutboundBytes, 1024, 100 * 1024 * 1024, 'media.maxOutboundBytes'),
    stagingTtlMs: safeInt(stagingTtlMs, 10_000, 3_600_000, 'media.stagingTtlMs') };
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
  const vox = input.vox === undefined ? undefined : parseVoxConfig(input.vox);
  return { enabled: true, homeserverUrl: httpUrl(input.homeserverUrl, 'homeserverUrl'), serverName, ownerMxid,
    appserviceBind, appservicePort, appserviceUrl: httpUrl(input.appserviceUrl ?? `http://${urlHost}:${appservicePort}`, 'appserviceUrl'),
    asToken, hsToken, senderLocalpart, inboxLocalpart, maxHops, emitCommentary, emitUsage, emitTurnStop, threadPerSession,
    media: parseMediaConfig(input.media), ...(vox !== undefined ? { vox } : {}) };
}

export function redactMatrixConfig(config) {
  if (!config.enabled) return { enabled: false };
  const { serverName, ownerMxid, homeserverUrl, appserviceUrl, appserviceBind, appservicePort, media } = config;
  return { enabled: true, serverName, ownerMxid, homeserverUrl, appserviceUrl, appserviceBind, appservicePort, media,
    ...(config.vox?.enabled ? { vox: { enabled: true, baseUrl: config.vox.baseUrl, sttModel: config.vox.sttModel,
      sttLanguage: config.vox.sttLanguage, ttsFormat: config.vox.ttsFormat, echoTranscript: config.vox.echoTranscript,
      inboxVoice: config.vox.inboxVoice, cloudflareAccess: Boolean(config.vox.cloudflareAccess),
      style: { baseUrl: config.vox.style.baseUrl, model: config.vox.style.model, reasoningEffort: config.vox.style.reasoningEffort,
        cloudflareAccess: Boolean(config.vox.style.cloudflareAccess) } } } : {}) };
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
