import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { constants } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { RelayError, requireValue } from './protocol.mjs';
import { SECRET_REASON_CODES } from './secrets-audit.mjs';
import { assertInjectableSecretField, isPlainObject, secretFieldPattern, secretProjectName } from './secrets-policy.mjs';
import { selectSecret, validateSecretTarget } from './secrets-provider.mjs';
import { cdpBrowserFill, findCdpTarget, originMatchesAllowed, validateLoopbackCdpUrl } from './secrets-cdp.mjs';
import { createSecretScrubber } from './secrets-scrub.mjs';
import { assertSafeChildProcessDebug } from './secrets-config.mjs';
import { execMarker, killExecGroup, prepareSecretExecContainment, secretExecRunnerCommand } from './secret-exec-containment.mjs';

export const secretRoutes = new Set(['/agent/secret-list', '/agent/secret-get', '/agent/secret-exec', '/agent/secret-browser-fill']);
export const workerSecretReasons = SECRET_REASON_CODES.filter(reason => reason !== 'unauthorised_actor');

const invalid = (ok, message) => requireValue(ok, 'invalid_request', message);
const shape = (body, keys) => invalid(isPlainObject(body) && Object.keys(body).every(key => keys.includes(key)), 'Unsupported secret request fields');
const fieldName = name => typeof name === 'string' && secretFieldPattern.test(name);
const bounded = (value, limit) => typeof value === 'string' && value.trim().length > 0 && value.length <= limit && !value.includes('\0');
const argv = value => typeof value === 'string' && value.length > 0 && !value.includes('\0');
const flag = value => value === undefined || typeof value === 'boolean';
const secretKeys = ['key', 'project', 'fields', 'totp'];
const checkReason = (reason, required = false) => invalid(!required && reason === undefined || workerSecretReasons.includes(reason), 'An allowed secret reason code is required');
function checkSecret({ key, project, fields, totp }) {
  validateSecretTarget(key, project);
  invalid(flag(totp) && (fields === undefined || Array.isArray(fields) && fields.length >= 1 && fields.length <= 64 && fields.every(fieldName)),
    'Invalid secret field selection or TOTP option');
}

function workspaceCwd(directory, workdir) {
  try {
    if (!isAbsolute(directory)) throw new Error();
    const root = realpathSync(directory);
    const cwd = realpathSync(resolve(root, workdir ?? '.'));
    const fromRoot = relative(root, cwd);
    if (!isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`) && statSync(cwd).isDirectory()) return cwd;
  } catch { /* Do not reflect filesystem errors. */ }
  throw new RelayError('forbidden', 'Working directory must stay inside the enrolled workspace', 403);
}

const inheritedEnv = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS',
  'NODE_ENV', 'PLAYWRIGHT_BROWSERS_PATH', 'CHROME_PATH', 'CHROMIUM_PATH'];
const maxBuffer = 2 * 1024 * 1024;
const aborted = () => new RelayError('request_aborted', 'Secret request was cancelled', 400);

export function secretExecSlots(limit = 4) {
  requireValue(Number.isSafeInteger(limit) && limit >= 1 && limit <= 64, 'invalid_config', 'Invalid secret execution concurrency limit');
  let active = 0;
  return () => {
    requireValue(active < limit, 'secret_exec_busy', 'Too many concurrent secret executions', 429);
    active += 1;
    return () => { active -= 1; };
  };
}

async function execute(command, checkedCwd, injectedEnv, timeout, requestSignal, containment, helperEnv, beforeSpawn) {
  if (requestSignal?.aborted) throw aborted();
  const [file, ...args] = containment.command(secretExecRunnerCommand(command));
  let pid;
  await beforeSpawn();
  if (requestSignal?.aborted) throw aborted();
  const cwd = checkedCwd();
  assertSafeChildProcessDebug();
  const outcome = await new Promise(resolve => {
    let child;
    try { child = spawn(file, args, { cwd, env: helperEnv, detached: true, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] }); }
    catch { resolve({ failure: 'spawn' }); return; }
    pid = child.pid;
    const stdout = [], stderr = [];
    let length = 0, failure;
    const stop = reason => {
      if (failure) return;
      failure = reason;
      killExecGroup(pid);
      child.stdout.destroy();
      child.stderr.destroy();
      child.stdio[3].destroy();
    };
    const onAbort = () => stop('aborted');
    const timer = setTimeout(() => stop('timeout'), timeout);
    const collect = chunks => chunk => {
      if (failure) return;
      length += chunk.length;
      if (length > maxBuffer) { stop('overflow'); return; }
      chunks.push(chunk);
    };
    const onStdout = collect(stdout), onStderr = collect(stderr), onSpawnError = () => stop('spawn'), onStreamError = () => stop('stream');
    child.stdout.on('data', onStdout);
    child.stderr.on('data', onStderr);
    child.once('error', onSpawnError);
    child.stdout.once('error', onStreamError);
    child.stderr.once('error', onStreamError);
    child.stdio[3].on('error', onStreamError);
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      requestSignal?.removeEventListener('abort', onAbort);
      child.off('error', onSpawnError);
      child.stdout.off('data', onStdout).off('error', onStreamError);
      child.stderr.off('data', onStderr).off('error', onStreamError);
      resolve({ code, signal, failure, stdout, stderr });
    });
    requestSignal?.addEventListener('abort', onAbort, { once: true });
    if (requestSignal?.aborted) onAbort();
    else child.stdio[3].end(JSON.stringify({ env: { ...injectedEnv, [execMarker]: containment.execId } }));
  }).finally(() => containment.teardown(pid));
  if (outcome.failure === 'aborted' || requestSignal?.aborted) throw aborted();
  const scrub = createSecretScrubber(injectedEnv);
  // Truncation or a killed process can leave incomplete needles at the output boundary.
  const discard = outcome.failure || outcome.signal;
  const diagnostic = { timeout: 'Secret command exceeded its timeout', overflow: 'Secret command exceeded the output limit',
    spawn: 'Could not start secret command', stream: 'Could not capture secret command output' };
  return { exitCode: Number.isInteger(outcome.code) && !outcome.failure ? outcome.code : null,
    signal: Object.hasOwn(constants.signals, outcome.signal) ? outcome.signal : null, timedOut: outcome.failure === 'timeout',
    stdout: discard ? '' : scrub(Buffer.concat(outcome.stdout).toString('utf8')).slice(0, maxBuffer),
    stderr: discard ? scrub(diagnostic[outcome.failure] ?? 'Secret command was terminated') : scrub(Buffer.concat(outcome.stderr).toString('utf8')).slice(0, maxBuffer),
    injectedFields: Object.keys(injectedEnv).sort() };
}

// Never relay arbitrary error text from dependencies or upstream responses.
const backendErrors = new Map([
  ['invalid_request', [400, 'Invalid secret request or field selection']], ['forbidden', [403, 'Active enrolled agent authority required']],
  ['invalid_secret_field', [400, 'Secret field name is reserved and cannot be injected into process environment']],
  ['secret_access_denied', [403, 'Agent cannot access this secret in the requested mode']],
  ['origin_mismatch', [403, 'Active browser tab origin does not match allowed secret origins']],
  ['secret_ambiguous', [409, 'Secret or project is ambiguous. Use a project ID']],
  ['invalid_secret_format', [400, 'Secret does not have a supported format']],
  ['secrets_backend_forbidden', [403, 'Bitwarden token lacks permission for this secret operation']],
  ['headless_grant_inactive', [403, 'Headless authorisation expired, changed or was revoked']],
  ['headless_scope_mismatch', [403, 'Headless execution must match the current grant']],
  ['headless_execution_inactive', [403, 'Exact active, uncancelled headless execution required']],
  ['headless_shell_denied', [403, 'Headless grant does not allow shell execution']],
]);

export async function handleNodeSecret({ path, body, agentId, api, assertReceiver, activeRun, directory, reserveExec, requestSignal, containment = prepareSecretExecContainment,
  browserFill = cdpBrowserFill, browserTarget = findCdpTarget }) {
  const backend = async (...args) => {
    assertReceiver();
    if (requestSignal?.aborted) throw aborted();
    try { return await api(...args); }
    catch (error) {
      const [status, message] = backendErrors.get(error?.code) ?? [503, 'Secrets broker is unavailable'];
      throw new RelayError(backendErrors.has(error?.code) ? error.code : 'secrets_unavailable', message, status);
    } finally { assertReceiver(); }
  };
  const scope = activeRun ? { executionId: activeRun.id, runId: activeRun.execution.runId } : {};
  const list = project => backend('GET', `/v1/secrets?${new URLSearchParams({ agentId, ...scope, ...(project === undefined ? {} : { project }) })}`);
  const resolveSecret = ({ key, project, fields, totp = true }, mode, reason, origin) =>
    backend('POST', '/v1/secrets/resolve', { key, project, fields, mode, agentId, ...scope, reason, totp, includeRawTotp: false, ...(origin ? { origin } : {}) });
  if (path === '/agent/secret-list') {
    shape(body, ['project']);
    invalid(body.project === undefined || secretProjectName(body.project), 'Invalid secret project filter');
    return list(body.project);
  }
  if (path === '/agent/secret-get') {
    shape(body, [...secretKeys, 'reason']);
    checkSecret(body);
    checkReason(body.reason, true);
    return resolveSecret(body, 'read', body.reason);
  }
  if (path === '/agent/secret-exec') {
    shape(body, ['secrets', 'command', 'workdir', 'timeoutMs', 'reason']);
    const { secrets, command, workdir, timeoutMs = 30_000, reason = 'cli_exec' } = body;
    invalid(Array.isArray(secrets) && secrets.length >= 1 && secrets.length <= 8 && Array.isArray(command) && command.length >= 1 &&
      command.length <= 64 && command.every(argv) && (workdir === undefined || bounded(workdir, 4096)) &&
      Number.isSafeInteger(timeoutMs) && timeoutMs >= 1000 && timeoutMs <= 120_000, 'Invalid secret command, selection, directory or timeout');
    checkReason(reason);
    for (const secret of secrets) {
      shape(secret, secretKeys); checkSecret(secret);
      for (const field of secret.fields ?? []) assertInjectableSecretField(field);
    }
    const checkShell = async () => {
      if (!activeRun) return;
      const access = await backend('POST', '/v1/headless/read', {
        operation: 'permissions', executionId: activeRun.id, runId: activeRun.execution.runId,
      });
      requireValue(access?.id === activeRun.setupId && access.sessionId === activeRun.sessionId && access?.permissions?.shell === true,
        'headless_shell_denied', 'Headless grant does not allow shell execution', 403);
    };
    assertSafeChildProcessDebug();
    workspaceCwd(directory, workdir);
    const release = reserveExec();
    let reusable = true;
    try {
      if (requestSignal?.aborted) throw aborted();
      const helperEnv = Object.create(null);
      for (const name of inheritedEnv) if (process.env[name] !== undefined) helperEnv[name] = process.env[name];
      delete helperEnv.NODE_DEBUG;
      // Establish scope capability before even asking the backend for secret values.
      const executionScope = await containment(helperEnv);
      requireValue(typeof executionScope?.execId === 'string' && typeof executionScope.command === 'function' && typeof executionScope.teardown === 'function',
        'secret_exec_containment_unavailable', 'Kernel cgroup containment (systemd --user) is required for secret exec', 503);
      const injectedEnv = Object.create(null);
      for (const secret of secrets) {
        if (requestSignal?.aborted) throw aborted();
        const result = await resolveSecret(secret, 'inject_exec', reason);
        invalid(isPlainObject(result?.fields), 'Invalid resolved secret environment');
        for (const [field, value] of Object.entries(result.fields)) {
          invalid(fieldName(field) && typeof value === 'string' && !value.includes('\0'), 'Invalid resolved secret environment');
          assertInjectableSecretField(field);
          invalid(!Object.hasOwn(injectedEnv, field) || injectedEnv[field] === value, 'Conflicting resolved secret field names');
          injectedEnv[field] = value;
        }
      }
      const result = await execute(command, () => workspaceCwd(directory, workdir), injectedEnv, timeoutMs, requestSignal, executionScope, helperEnv, async () => {
        if (activeRun) await checkShell();
        assertReceiver();
      });
      assertReceiver();
      return result;
    } catch (error) {
      reusable = error.code !== 'secret_exec_cleanup_failed';
      throw error;
    } finally { if (reusable) release(); }
  }

  shape(body, ['key', 'project', 'field', 'selector', 'cdpUrl', 'tabUrlContains', 'clear', 'submit', 'totp', 'reason']);
  const { key, project, field, selector, cdpUrl, tabUrlContains, clear, submit, totp, reason = 'browser_login' } = body;
  validateLoopbackCdpUrl(cdpUrl);
  checkSecret(body);
  checkReason(reason);
  invalid(fieldName(field) && bounded(selector, 512) && (tabUrlContains === undefined || bounded(tabUrlContains, 2048)) && flag(clear) && flag(submit),
    'Invalid browser selector, field or fill options');
  // Discover against policy-filtered metadata so the backend audits the exact live origin.
  const { items } = await list(project);
  let metadata;
  try { metadata = selectSecret(items.filter(item => item.modes?.includes('inject')), { key, project }); }
  catch (error) {
    if (error.code !== 'secret_not_found') throw error;
    throw new RelayError('secret_access_denied', 'Agent cannot access this secret in the requested mode', 403);
  }
  const browserCall = async (fn, input) => {
    try { return await fn(input); }
    catch (error) {
      assertReceiver();
      if (requestSignal?.aborted) throw aborted();
      const failures = {
        invalid_cdp_endpoint: [400, 'CDP endpoint must be a local loopback http:// URL'],
        origin_mismatch: [403, 'Active browser tab origin does not match allowed secret origins'],
        invalid_request: [400, 'Browser selector did not match a focused editable element'],
        resource_busy: [409, 'Local browser fill is already in progress'],
      };
      if (Object.hasOwn(failures, error?.code)) {
        const [status, message] = failures[error.code];
        throw new RelayError(error.code, message, status);
      }
      throw new RelayError('cdp_unavailable', 'Could not complete the local browser operation', 502);
    }
  };
  const target = await browserCall(browserTarget, { cdpUrl, tabUrlContains, allowedOrigins: metadata.allowedOrigins });
  requireValue(originMatchesAllowed(target?.url, metadata.allowedOrigins), 'origin_mismatch', 'Active browser tab origin does not match allowed secret origins', 403);
  const audited = new URL(target.url);
  const resolved = await resolveSecret({ key, project: metadata.projectId ?? project, fields: [field], totp }, 'inject_fill', reason, audited.origin);
  invalid(isPlainObject(resolved?.fields) && Object.hasOwn(resolved.fields, field) && typeof resolved.fields[field] === 'string',
    'A requested secret field does not exist');
  assertReceiver();
  const fill = await browserCall(browserFill, { cdpUrl, tabUrlContains, selector, value: resolved.fields[field], field,
    allowedOrigins: resolved.allowedOrigins, clear, submit, target, expectedOrigin: audited.origin, assertReceiver: () => {
      assertReceiver();
      if (requestSignal?.aborted) throw aborted();
    } });
  assertReceiver();
  requireValue(fill?.filled === true && fill.origin === audited.origin && originMatchesAllowed(fill.origin, resolved.allowedOrigins),
    'origin_mismatch', 'Active browser tab origin does not match allowed secret origins', 403);
  return { filled: true, origin: new URL(fill.origin).origin, field };
}
