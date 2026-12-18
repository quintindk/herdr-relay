import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { assertSafeChildProcessDebug, readSecretsToken } from './secrets-config.mjs';
import { isPlainObject, secretFieldPattern, secretKeyPattern, secretProjectName } from './secrets-policy.mjs';
import { generateTotp } from './secrets-totp.mjs';
import { RelayError, requireValue } from './protocol.mjs';
import { secretHostname } from './secrets-origins.mjs';

const exec = promisify(execFile);
const totpField = name => name === 'TOTP' || name.endsWith('_TOTP');
const backendError = () => new RelayError('secrets_unavailable', 'Bitwarden secret operation failed', 502);
const notFound = () => new RelayError('secret_not_found', 'Secret or project not found', 404);
const ambiguous = () => new RelayError('secret_ambiguous', 'Secret or project is ambiguous. Use a project ID', 409);
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const idValid = value => typeof value === 'string' && idPattern.test(value);
const fieldValid = value => typeof value === 'string' && secretFieldPattern.test(value);

function parseSecretFields(raw) {
  const validFormat = 'Structured JSON secret must be a flat object of scalar values';
  requireValue(typeof raw === 'string', 'invalid_secret_format', validFormat);
  const trimmed = raw.trim();
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch {
    requireValue(!trimmed.startsWith('{') && !trimmed.startsWith('['),
      'invalid_secret_format', 'Malformed JSON secret cannot be parsed safely');
    return { VALUE: raw };
  }
  requireValue(parsed !== null && !Array.isArray(parsed), 'invalid_secret_format', validFormat);
  if (!isPlainObject(parsed)) return { VALUE: raw };
  requireValue(Object.entries(parsed).every(([name, value]) => fieldValid(name) && ['string', 'number', 'boolean'].includes(typeof value)),
    'invalid_secret_format', validFormat);
  return Object.fromEntries(Object.entries(parsed).map(([field, value]) => [field, String(value)]));
}

function details(fields, aliases) {
  const names = Object.keys(fields).sort();
  const origins = new Set();
  for (const field of names) {
    if (field === 'ALLOWED_ORIGINS' || field.endsWith('_ALLOWED_ORIGINS')) {
      const hosts = fields[field].split(',').map(host => secretHostname(host.trim()));
      requireValue(hosts.length <= 128 && hosts.every(Boolean), 'invalid_secret_format', 'Allowed secret origins must be comma-separated hostnames');
      for (const host of hosts) origins.add(host);
    } else if ((field === 'URL' || field.endsWith('_URL')) && /^https:\/\//i.test(fields[field])) {
      try {
        const host = secretHostname(new URL(fields[field]).hostname);
        if (host) origins.add(host);
      } catch { /* Ignore malformed URLs. */ }
    }
  }
  // Explicit rules apply once to declared origins. Aliases do not trigger further aliases.
  for (const origin of [...origins]) {
    if (aliases && Object.hasOwn(aliases, origin)) for (const alias of aliases[origin]) {
      const host = secretHostname(alias);
      if (host) origins.add(host);
    }
  }
  return { fields: names, allowedOrigins: [...origins].sort(), totpFields: names.filter(totpField) };
}

export function validateSecretTarget(key, project) {
  requireValue(typeof key === 'string' && secretKeyPattern.test(key) && !['.', '..'].includes(key) &&
    (project === undefined || secretProjectName(project)), 'invalid_request', 'Valid secret key and optional project required');
}

export function selectSecret(items, { key, project }) {
  validateSecretTarget(key, project);
  let matches = items.filter(item => item.key === key);
  if (project !== undefined) {
    const byId = matches.filter(item => item.projectId === project);
    matches = byId.length ? byId : matches.filter(item => item.projectName === project);
  }
  if (matches.length === 0) throw notFound();
  if (matches.length > 1) throw ambiguous();
  return matches[0];
}

export function validateSecretFields(fields) {
  requireValue(isPlainObject(fields) && Object.keys(fields).length >= 1 && Object.keys(fields).length <= 64 &&
    Object.entries(fields).every(([name, value]) => fieldValid(name) && typeof value === 'string') &&
    Buffer.byteLength(JSON.stringify(fields)) <= 32768, 'invalid_request', 'Expected 1–64 string fields with valid names and at most 32768 bytes of JSON');
}

export function createSecretsProvider(config, { runBws = (args, { token, signal }) => exec(config.bwsBinary ?? 'bws', args, {
  env: { ...process.env, BWS_ACCESS_TOKEN: token }, maxBuffer: 4 * 1024 * 1024, timeout: 15000, killSignal: 'SIGKILL', signal,
}), now = Date.now } = {}) {
  const readToken = config.tokenFile, writeToken = config.writeTokenFile ?? readToken;
  let cache, pending, generation = 0, writing = false;

  async function bws(args, { write = false, parse = true } = {}) {
    assertSafeChildProcessDebug();
    const token = readSecretsToken(write ? writeToken : readToken);
    let output;
    try { output = await runBws(args, { token, signal: AbortSignal.timeout(15000) }); }
    catch (error) {
      // execFile errors carry argv (including write values), stdout and stderr.
      // Classify permission failures only. Never preserve the original error or its cause.
      if ([error?.status, error?.statusCode, error?.code].some(value => value === 403 || value === '403') ||
          typeof error?.stderr === 'string' && /\b403\b|\bforbidden\b/i.test(error.stderr))
        throw new RelayError('secrets_backend_forbidden', 'Bitwarden token lacks permission for this secret operation', 403);
      throw backendError();
    }
    if (!parse) return;
    try {
      const stdout = output?.stdout ?? output;
      if (typeof stdout === 'string' || Buffer.isBuffer(stdout)) return JSON.parse(String(stdout));
      // The injected runner can return parsed JSON for tests.
      if (Array.isArray(stdout) || isPlainObject(stdout)) return stdout;
    } catch { /* Do not reflect JSON decoder errors or upstream output. */ }
    throw backendError();
  }

  async function projects(write = false) {
    const rows = await bws(['project', 'list'], { write });
    if (!Array.isArray(rows) || !rows.every(row => idValid(row?.id) && secretProjectName(row.name))) throw backendError();
    return rows.map(({ id, name }) => ({ id, name }));
  }

  async function listRows({ write = false, projectId } = {}) {
    const rows = await bws(['secret', 'list', ...(projectId ? [projectId] : [])], { write });
    if (!Array.isArray(rows)) throw backendError();
    return rows;
  }

  function secretIdentity(row, names) {
    if (!idValid(row?.id) || typeof row.key !== 'string' || !row.key ||
        !(row.projectId == null || idValid(row.projectId))) throw backendError();
    return { id: row.id, key: row.key, projectId: row.projectId ?? null,
      projectName: names.get(row.projectId) ?? null, hasNote: typeof row.note === 'string' && row.note.length > 0 };
  }

  async function listIdentities(projects, options) {
    const names = new Map(projects.map(({ id, name }) => [id, name]));
    return (await listRows(options)).map(row => secretIdentity(row, names));
  }

  async function metadata(projects) {
    const names = new Map(projects.map(({ id, name }) => [id, name]));
    return (await listRows()).map(row => {
      const identity = secretIdentity(row, names);
      try { return { ...identity, ...details(parseSecretFields(row.value), config.originAliases), invalidFormat: false }; }
      catch (error) {
        if (error.code !== 'invalid_secret_format') throw error;
        return { ...identity, fields: [], allowedOrigins: [], totpFields: [], invalidFormat: true };
      }
    });
  }

  async function getMetadata(refresh = false) {
    assertSafeChildProcessDebug();
    if (!refresh && cache && now() < cache.expires) return cache;
    if (pending?.generation === generation) return pending.promise;
    const epoch = generation;
    const promise = (async () => {
      const projectRows = await projects();
      const items = await metadata(projectRows);
      const result = { projects: projectRows, items, expires: now() + (config.metadataTtlMs ?? 30000) };
      if (epoch === generation) cache = result;
      return result;
    })();
    pending = { generation: epoch, promise };
    try { return await promise; } finally { if (pending?.promise === promise) pending = undefined; }
  }

  async function current(item, write = false) {
    const row = await bws(['secret', 'get', item.id], { write });
    // Fail closed on a concurrent rename or project move, before exposing a value.
    if (row?.id !== item.id || row.key !== item.key || (row.projectId ?? null) !== item.projectId)
      throw backendError();
    return parseSecretFields(row.value);
  }

  async function mutate(fn) {
    requireValue(!writing, 'resource_busy', 'Another secret write is in progress', 409);
    writing = true;
    try { return await fn(); }
    finally { writing = false; generation++; cache = undefined; }
  }

  return {
    defaultProject: config.defaultProject,
    async listMetadata({ refresh = false } = {}) { return structuredClone((await getMetadata(refresh)).items); },
    async resolve({ key, project, fields, totp = true, includeRawTotp = false, expectedId }) {
      validateSecretTarget(key, project);
      requireValue(fields === undefined || Array.isArray(fields) && fields.length >= 1 && fields.length <= 64 &&
        fields.every(field => typeof field === 'string' && field.length > 0 && field.length <= 128),
      'invalid_request', 'Invalid secret field selection');
      requireValue(typeof totp === 'boolean' && typeof includeRawTotp === 'boolean', 'invalid_request', 'Invalid TOTP options');
      const identities = cache && now() < cache.expires ? cache.items : await listIdentities(await projects());
      const item = selectSecret(identities, { key, project });
      if (expectedId !== undefined && expectedId !== item.id) throw notFound();
      const values = await current(item);
      const selected = fields ?? Object.keys(values);
      const generatedFrom = name => totp && name.endsWith('_CODE') && totpField(name.slice(0, -5)) && Object.hasOwn(values, name.slice(0, -5));
      requireValue(selected.every(name => Object.hasOwn(values, name) || generatedFrom(name)), 'invalid_request', 'A requested secret field does not exist');
      const pairs = [], codes = new Map();
      const nowMs = now();
      for (const name of new Set(selected)) {
        const generated = generatedFrom(name), seedField = generated ? name.slice(0, -5) : name;
        if (!generated && (!totpField(name) || includeRawTotp && fields !== undefined)) pairs.push([name, values[name]]);
        if (totp && totpField(seedField) && !codes.has(seedField)) {
          const { code, expiresInSeconds, period } = generateTotp(values[seedField], { nowMs });
          codes.set(seedField, { code, expiresInSeconds, period });
        }
      }
      const { id, projectId, projectName } = item;
      return { id, key, projectId, projectName, fields: Object.fromEntries([...pairs, ...[...codes].map(([name, value]) => [`${name}_CODE`, value.code])]),
        allowedOrigins: details(values, config.originAliases).allowedOrigins, totp: Object.fromEntries(codes) };
    },
    async put({ key, project = config.defaultProject, fields, merge = true, note }) {
      validateSecretTarget(key, project);
      validateSecretFields(fields);
      requireValue(project !== undefined && typeof merge === 'boolean' && (note === undefined ||
        typeof note === 'string' && !note.includes('\0') && Buffer.byteLength(note) <= 8192), 'invalid_request', 'Invalid target project, merge flag or note');
      return mutate(async () => {
        const projectRows = await projects(true);
        const byId = projectRows.find(item => item.id === project);
        const matches = byId ? [byId] : projectRows.filter(item => item.name === project);
        if (matches.length === 0) throw notFound();
        if (matches.length > 1) throw ambiguous();
        const [{ id: projectId, name: projectName }] = matches;
        const entries = (await listIdentities(projectRows, { write: true, projectId })).filter(row => row.projectId === projectId && row.key === key);
        if (entries.length > 1) throw ambiguous();
        const [item] = entries;
        let merged = fields;
        if (item && merge) {
          try { merged = { ...await current(item, true), ...fields }; }
          catch (error) {
            if (error.code !== 'invalid_secret_format') throw error;
            throw new RelayError('invalid_secret_format', 'Existing secret has an invalid format. Use --replace to overwrite it', 400);
          }
        }
        validateSecretFields(merged);
        const meta = details(merged);
        const value = JSON.stringify(merged);
        const noteArgs = note === undefined ? [] : note.startsWith('-') || note === '' ? [`--note=${note}`] : ['--note', note];
        // End option parsing for create so even keys beginning with a hyphen are data.
        const hasLeadingOption = key.startsWith('-');
        const args = item ? ['secret', 'edit', '--value', value, ...noteArgs, item.id] :
          hasLeadingOption ? ['secret', 'create', ...noteArgs, '--', key, value, projectId] :
            ['secret', 'create', key, value, projectId, ...noteArgs];
        const result = await bws(args, { write: true });
        if (!idValid(result?.id) || item && result.id !== item.id) throw backendError();
        return { id: result.id, key, projectId, projectName, ...meta, action: item ? 'updated' : 'created' };
      });
    },
    async delete({ key, project }) {
      validateSecretTarget(key, project);
      return mutate(async () => {
        const projectRows = await projects(true);
        const { id, projectId, projectName } = selectSecret(await listIdentities(projectRows, { write: true }), { key, project });
        await bws(['secret', 'delete', id], { write: true, parse: false });
        return { deleted: true, id, key, projectId, projectName };
      });
    },
  };
}
