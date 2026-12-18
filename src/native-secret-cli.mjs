import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { constants } from 'node:os';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { nativeBackendClient } from './backend-client.mjs';
import { readPrivateJson } from './private-files.mjs';
import { assertSafeChildProcessDebug } from './secrets-config.mjs';
import { RelayError, requireValue } from './protocol.mjs';
import { isPlainObject, normaliseSecretsPolicy, secretFieldPattern } from './secrets-policy.mjs';
import { validateSecretFields, validateSecretTarget } from './secrets-provider.mjs';

export const secretHelp = `  secret list [--project NAME] [--refresh]
  secret put KEY [--project NAME] [--from-env [FIELD=]VAR]... [--file FILE] [--stdin [--field NAME]]
    [--prompt --field NAME] [--merge | --replace] [--note TEXT]
  secret delete KEY [--project NAME] --yes
  secret audit [--agent ID] [--key KEY] [--mode MODE] [--decision DECISION] [--limit N] [--cursor C]
  secret policy AGENT_ID [--projects A,B] [--inject A,B] [--read A,B] [--deny A,B] [--clear]
  secret exec --key KEY [--key KEY]... [--project NAME] [--fields A,B] [--no-totp] -- COMMAND [ARG]...
    All secret commands accept --context OWNER_JSON. Use --prompt, --stdin, --from-env or --file for secret values.`;

const flags = {
  list: ['project', 'refresh'], put: ['project', 'field', 'from-env', 'file', 'stdin', 'prompt', 'merge', 'replace', 'note'], delete: ['project', 'yes'],
  audit: ['agent', 'key', 'mode', 'decision', 'limit', 'cursor'], policy: ['projects', 'inject', 'read', 'deny', 'clear'],
  exec: ['key', 'project', 'fields', 'no-totp'],
};
const boolean = new Set(['refresh', 'stdin', 'prompt', 'merge', 'replace', 'yes', 'clear', 'no-totp']);
const invalid = (ok, message) => requireValue(ok, 'invalid_request', message);
const query = values => new URLSearchParams(Object.entries(values).filter(([, value]) => value !== undefined)).toString();
const inputError = () => new RelayError('invalid_request', 'Cannot read valid secret input', 400);

async function readInput(stream) {
  const chunks = [];
  let length = 0;
  try {
    for await (const chunk of stream) {
      const buffer = Buffer.from(chunk);
      length += buffer.length;
      if (length > 64 * 1024) throw inputError();
      chunks.push(buffer);
    }
  } catch { throw inputError(); }
  return Buffer.concat(chunks).toString('utf8');
}

function jsonFields(input) {
  let fields;
  try { fields = JSON.parse(input); } catch { throw inputError(); }
  invalid(isPlainObject(fields), 'Expected a JSON object of secret fields');
  return fields;
}

function hiddenPrompt() {
  invalid(process.stdin.isTTY && process.stderr.isTTY, 'A terminal is required for --prompt');
  return new Promise((resolve, reject) => {
    // readline writes cursor movement and echo only to this sink.
    const sink = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    const rl = createInterface({ input: process.stdin, output: sink, terminal: true, historySize: 0 });
    process.stderr.write('Secret value: ');
    rl.once('close', () => { process.stderr.write('\n'); reject(inputError()); });
    rl.once('SIGINT', () => rl.close());
    rl.once('line', line => { resolve(line); rl.close(); });
  });
}

async function fieldsFrom(values) {
  invalid(!(values.stdin && values.prompt) && !(values.merge && values.replace), 'Conflicting secret input or merge options');
  const fields = Object.create(null);
  const positionalFields = values.field ?? [];
  const add = (name, value) => {
    invalid(secretFieldPattern.test(name) && typeof value === 'string', 'Invalid secret field name or missing string value');
    fields[name] = value;
  };
  const addAll = object => { for (const [name, value] of Object.entries(object)) add(name, value); };
  if (values.file) addAll(jsonFields(await readInput(createReadStream(values.file))));
  for (const flag of values['from-env'] ?? []) {
    const parts = flag.split('=');
    invalid(parts.length <= 2 && parts.every(name => secretFieldPattern.test(name)), 'Invalid --from-env field or variable name');
    add(parts[0], process.env[parts[1] ?? parts[0]]);
  }
  invalid(positionalFields.length <= (values.stdin || values.prompt ? 1 : 0) && (!values.prompt || positionalFields.length === 1),
    'Use --field NAME with --stdin or --prompt');
  if (values.stdin) {
    const input = await readInput(process.stdin);
    if (positionalFields.length) add(positionalFields[0], input.replace(/\r?\n$/, ''));
    else addAll(jsonFields(input));
  }
  if (values.prompt) add(positionalFields[0], await hiddenPrompt());
  validateSecretFields(fields);
  return fields;
}

function scrub(text, fields) {
  // Match once against the original text so replacements cannot trigger later replacements.
  const replacements = new Map();
  for (const [name, value] of Object.entries(fields)) {
    if (!value) continue;
    let encoded;
    try { encoded = encodeURIComponent(value); } catch { /* Invalid Unicode has no URI form. */ }
    for (const form of [value, encoded, Buffer.from(value).toString('base64')]) {
      if (form && !replacements.has(form)) replacements.set(form, `[REDACTED:${name}]`);
    }
  }
  if (!replacements.size) return text;
  // Exec resolution is bounded, but a very large alternation may still exceed V8's regexp limit.
  // Fail closed rather than print the original output if scrubbing fails.
  try {
    const alternation = [...replacements.keys()].sort((a, b) => b.length - a.length)
      .map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    return text.replace(new RegExp(alternation, 'g'), match => replacements.get(match));
  } catch { return '[REDACTED:OUTPUT]\n'; }
}

async function executeWithSecrets(api, values, [command, ...args]) {
  invalid(command && values.key?.length > 0 && values.key.length <= 16, 'Use secret exec --key KEY -- COMMAND');
  const fields = Object.create(null);
  for (const key of new Set(values.key)) {
    validateSecretTarget(key, values.project);
    const result = await api('POST', '/v1/secrets/resolve', {
      key, project: values.project, fields: values.fields?.split(','), mode: 'inject_exec', reason: 'owner_cli', totp: !values['no-totp'],
    });
    invalid(isPlainObject(result?.fields), 'Invalid resolved secret environment');
    for (const [name, value] of Object.entries(result.fields)) {
      invalid(secretFieldPattern.test(name) && typeof value === 'string' && !value.includes('\0'), 'Invalid resolved secret environment');
      invalid(!Object.hasOwn(fields, name) || fields[name] === value, 'Conflicting resolved secret field names');
      fields[name] = value;
    }
  }
  const inherited = { ...process.env };
  delete inherited.BWS_ACCESS_TOKEN;
  const env = { ...inherited, ...fields };
  const outcome = await new Promise(resolve => {
    const child = execFile(command, args, { env, timeout: 120000, maxBuffer: 1024 * 1024, killSignal: 'SIGKILL' },
      (error, stdout, stderr) => resolve({ code: error?.code, signal: error?.signal, killed: error?.killed, stdout, stderr }));
    child.stdin?.end();
  });
  if (outcome.killed || outcome.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    throw new RelayError('worker_failed', 'Secret command exceeded the runtime or output limit');
  }
  if (typeof outcome.code === 'string') throw new RelayError('worker_failed', 'Could not start secret command');
  process.stdout.write(scrub(outcome.stdout, fields));
  process.stderr.write(scrub(outcome.stderr, fields));
  process.exitCode = outcome.code ?? (outcome.signal ? 128 + (constants.signals[outcome.signal] ?? 1) : 0);
}

export async function nativeSecretCli([action, ...args]) {
  requireValue(process.env.RELAY_CLI_READ_ONLY !== '1' && !process.env.RELAY_CLI_EXECUTION_ID,
    'secret_cli_forbidden', 'Secrets CLI requires a local operator', 403);
  const separator = action === 'exec' ? args.indexOf('--') : -1;
  const command = separator === -1 ? [] : args.splice(separator).slice(1);
  if (!action || action === '--help' || args.includes('--help')) { console.log(secretHelp); return; }
  invalid(Object.hasOwn(flags, action), 'Use native secret --help for available commands');
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: Object.fromEntries([...flags[action], 'context'].map(key => [key, {
      type: boolean.has(key) ? 'boolean' : 'string', multiple: ['field', 'from-env'].includes(key) || key === 'key' && action === 'exec',
    }])) });
  } catch { throw new RelayError('invalid_request', 'Invalid secret command arguments. See native secret --help'); }
  const { values, positionals } = parsed;
  if (action === 'put') invalid(!(values.field ?? []).some(field => field.includes('=')),
    'Plaintext --field assignments are not supported. Use --prompt, --stdin, --from-env or --file');
  const [id] = positionals;
  invalid(positionals.length === (['put', 'delete', 'policy'].includes(action) ? 1 : 0), 'Unexpected or missing secret command argument');
  if (action === 'delete') invalid(values.yes, 'Secret delete requires explicit --yes confirmation');
  if (action === 'exec') assertSafeChildProcessDebug();
  const contextPath = values.context ?? process.env.RELAY_NATIVE_CONTEXT;
  invalid(contextPath, 'Explicit --context or RELAY_NATIVE_CONTEXT is required');
  const context = readPrivateJson(contextPath);
  requireValue(!context.socketPath, 'secret_cli_forbidden', 'Secrets CLI requires an owner or node operator context', 403);
  try {
    const client = nativeBackendClient({ ...context, url: context.url ?? 'http://127.0.0.1:3210' });
    const api = async (...request) => {
      try { return await client(...request); }
      catch (error) {
        // Never print remote error prose or malformed response bodies in this CLI.
        const safe = ['unauthorised', 'forbidden', 'secrets_unavailable', 'secret_not_found', 'secret_ambiguous', 'secret_access_denied',
          'secrets_backend_forbidden', 'invalid_secret_format', 'not_found', 'stale_revision', 'invalid_request', 'maintenance', 'resource_busy'];
        const message = action === 'put' && !values.replace && error?.code === 'invalid_secret_format' ?
          'Existing secret has an invalid format. Use --replace to overwrite it' : 'Backend refused or failed the secret request';
        throw new RelayError(safe.includes(error?.code) ? error.code : 'secrets_unavailable', message,
          Number.isInteger(error?.status) ? error.status : 502);
      }
    };
    const base = '/v1/secrets';
    let result;
    if (action === 'list') result = await api('GET', `${base}?${query({ project: values.project, refresh: values.refresh ? '1' : undefined })}`);
    if (action === 'audit') result = await api('GET', `${base}/audit?${query({ agentId: values.agent, key: values.key, mode: values.mode,
      decision: values.decision, limit: values.limit, cursor: values.cursor })}`);
    if (action === 'put') {
      validateSecretTarget(id, values.project);
      result = await api('POST', base, { key: id, project: values.project, fields: await fieldsFrom(values), merge: !values.replace, note: values.note });
    }
    if (action === 'delete') {
      validateSecretTarget(id, values.project);
      result = await api('DELETE', `${base}/${encodeURIComponent(id)}?${query({ project: values.project })}`);
    }
    if (action === 'policy') {
      invalid(id && !['.', '..'].includes(id) && !id.includes('/'), 'Exact agent ID required');
      const updates = Object.fromEntries(['projects', 'inject', 'read', 'deny'].filter(key => values[key] !== undefined)
        .map(key => [key, values[key] === '' && key === 'projects' ? [] : values[key].split(',').map(value => value.trim())]));
      invalid(values.clear ? Object.keys(updates).length === 0 : Object.keys(updates).length > 0, 'Specify policy lists or --clear');
      const agent = await api('GET', `/v1/agents/${encodeURIComponent(id)}`);
      const secretsPolicy = values.clear ? null : normaliseSecretsPolicy({ ...agent.secretsPolicy, ...updates });
      result = await api('PUT', `${base}/policy/${encodeURIComponent(id)}`, { expectedRevision: agent.revision, secretsPolicy });
    }
    if (action === 'exec') return await executeWithSecrets(api, values, command);
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    if (error instanceof RelayError) throw error;
    throw new RelayError('secrets_unavailable', 'Secret command failed', 502);
  }
}
