import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, readdir, readFile, statfs } from 'node:fs/promises';
import { posix } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { RelayError } from './protocol.mjs';

export const execMarker = 'HERDR_RELAY_SECRET_EXEC_ID';
const cgroupRoot = '/sys/fs/cgroup', cgroup2 = 0x63677270;
const cleanupFailed = () => new RelayError('secret_exec_cleanup_failed', 'Could not confirm termination of secret execution processes. Slot retained', 503);
const scopeArgs = unit => ['--user', '--scope', '--quiet', '--expand-environment=no', '--description=Herdr Relay secret exec', `--unit=${unit}`, '--'];
const scopeName = id => `herdr-relay-secret-exec-${id}.scope`;
const timeoutMs = 2000;
const runner = fileURLToPath(new URL('./secret-exec-runner.mjs', import.meta.url));
export const secretExecRunnerCommand = command => [process.execPath, runner, '--', ...command];

// Test the real fd transport through systemd-run before resolving any secrets.
function probeScope(run, noop, env) {
  return new Promise(resolve => {
    const child = spawn(run, [...scopeArgs(scopeName(randomUUID())), ...secretExecRunnerCommand([noop])],
      { env, stdio: ['ignore', 'ignore', 'ignore', 'pipe'], timeout: 1500, killSignal: 'SIGKILL' });
    child.once('error', () => resolve(false));
    child.once('close', code => resolve(code === 0));
    child.stdio[3].on('error', () => resolve(false));
    child.stdio[3].end('{"env":{}}');
  });
}

function utility(file, args, env, timeout = 1000) {
  return new Promise(resolve => {
    try { execFile(file, args, { env, timeout, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 },
      (error, stdout) => resolve(error ? null : stdout)); }
    catch { resolve(null); }
  });
}

async function systemBinary(name) {
  for (const dir of ['/usr/bin', '/bin']) {
    const path = `${dir}/${name}`;
    try { await access(path, constants.X_OK); return path; } catch { /* Try the next system path. */ }
  }
  return null;
}

async function scopeTools(env) {
  // The user service manager can disappear or recover while the node stays up.
  try {
    if (process.platform !== 'linux' || (await statfs(cgroupRoot)).type !== cgroup2) return null;
    const [run, ctl, noop] = await Promise.all(['systemd-run', 'systemctl', 'true'].map(systemBinary));
    if (run && ctl && noop && await probeScope(run, noop, env)) return { run, ctl };
  } catch { /* No usable user service manager. */ }
  return null;
}

export function killExecGroup(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return;
  for (const target of [-pid, pid]) {
    try { process.kill(target, 'SIGKILL'); } catch { /* Inspect survivors during teardown. */ }
  }
}

async function processStart(pid) {
  try {
    const text = await readFile(`/proc/${pid}/stat`, 'utf8');
    return text.slice(text.lastIndexOf(')') + 2).split(' ')[19];
  } catch (error) {
    if (['ENOENT', 'ESRCH'].includes(error.code)) return undefined;
    throw error;
  }
}

async function cgroupRead(path) {
  try { return await readFile(path, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function scopeMembers(group, seen, deadline) {
  if (performance.now() >= deadline) throw cleanupFailed();
  // Kernel membership includes descendants with a new session or an entirely different environment.
  const members = await cgroupRead(posix.join(group, 'cgroup.procs'));
  for (const pid of (members ?? '').trim().split(/\s+/).filter(value => /^[1-9]\d*$/.test(value))) {
    if (performance.now() >= deadline) throw cleanupFailed();
    const start = await processStart(pid);
    if (start) seen.set(pid, start);
  }
  try {
    for (const entry of await readdir(group, { withFileTypes: true })) {
      if (entry.isDirectory()) await scopeMembers(posix.join(group, entry.name), seen, deadline);
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function stopScope(ctl, unit, env, deadline) {
  const control = (...args) => {
    const remaining = Math.ceil(deadline - performance.now());
    return remaining > 0 ? utility(ctl, ['--user', ...args], env, Math.min(remaining, 400)) : null;
  };
  const readState = async () => {
    const report = await control('show', '--property=LoadState,ActiveState,ControlGroup', '--', unit);
    return Object.fromEntries((report ?? '').trim().split('\n').filter(line => line.includes('=')).map(line => line.split(/=(.*)/s, 2)));
  };
  const groupPath = state => {
    if (!state.ControlGroup?.startsWith('/')) return null;
    const path = posix.join(cgroupRoot, state.ControlGroup);
    if (!path.startsWith(`${cgroupRoot}/`) || !path.endsWith(`/${unit}`)) throw cleanupFailed();
    return path;
  };
  const seen = new Map();
  let group, inspected = false;
  try {
    const state = await readState();
    group = groupPath(state);
    if (group) await scopeMembers(group, seen, deadline);
    inspected = Boolean(group || state.LoadState === 'not-found' || state.ActiveState === 'inactive');
  } catch { /* Still terminate the scope if reading its membership failed. */ }
  await control('kill', '--signal=SIGKILL', '--', unit);
  await control('stop', '--no-block', '--', unit);
  while (performance.now() < deadline) {
    const state = await readState();
    const path = groupPath(state) ?? group;
    if (inspected && (state.LoadState === 'not-found' || state.ActiveState === 'inactive')) {
      const events = path && await cgroupRead(posix.join(path, 'cgroup.events'));
      if (!path || events === null || /^populated 0$/m.test(events)) {
        // An empty cgroup does not count zombies. Wait for recorded members to be reaped.
        for (const [pid, start] of seen) if (await processStart(pid) !== start) seen.delete(pid);
        if (!seen.size) return true;
      }
    }
    await pause(25);
  }
  return false;
}

export async function prepareSecretExecContainment(helperEnv) {
  const tools = await scopeTools(helperEnv);
  if (!tools) return null;
  const execId = randomUUID(), unit = scopeName(execId);
  return {
    execId,
    command: command => [tools.run, ...scopeArgs(unit), ...command],
    async teardown(pid) {
      if (!pid) return; // A spawn failure without a PID could not have created a scope or descendants.
      try {
        if (await stopScope(tools.ctl, unit, helperEnv, performance.now() + timeoutMs)) return;
      } catch { /* Never surface systemd or process details in the response. */ }
      throw cleanupFailed();
    },
  };
}
