import { spawn } from 'node:child_process';
import { closeSync, readFileSync } from 'node:fs';
import { constants } from 'node:os';

const failed = () => {
  process.stderr.write('Could not start secret command');
  process.exitCode = 127;
};

try {
  let payload;
  try { payload = readFileSync(3, 'utf8'); } finally { closeSync(3); }
  const { env } = JSON.parse(payload);
  const [, , separator, command, ...args] = process.argv;
  if (separator !== '--' || !command || !env || typeof env !== 'object') throw new Error();
  const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'inherit', 'inherit'] });
  child.once('error', failed);
  child.once('exit', (code, signal) => {
    process.exitCode = code ?? 128 + (constants.signals[signal] ?? 1);
    if (signal) process.kill(process.pid, signal);
  });
} catch { failed(); }
