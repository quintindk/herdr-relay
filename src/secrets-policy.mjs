import { requireValue } from './protocol.mjs';

const patternGrammar = /^[A-Za-z0-9._*-]{1,128}$/;
export const secretKeyPattern = /^[A-Za-z0-9._-]{1,128}$/;
export const secretFieldPattern = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const secretProjectName = name => typeof name === 'string' && name.trim().length > 0 && name.length <= 128 && !/[\x00-\x1f\x7f]/.test(name);
export const isPlainObject = value => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

const reservedPrefix = /^(LD_|DYLD_|DBUS_|XDG_|SYSTEMD_|RELAY_|OPENCODE_|HERDR_|BWS_)/i;
const reservedFields = new Set(`PATH HOME USER LOGNAME SHELL TERM TZ TMPDIR IFS ENV BASH_ENV ZDOTDIR NODE_OPTIONS NODE_DEBUG NODE_EXTRA_CA_CERTS NODE_PATH
  PYTHONPATH PYTHONSTARTUP PERL5OPT RUBYOPT GCONV_PATH LOCPATH HOSTALIASES SSL_CERT_FILE SSL_CERT_DIR`.split(/\s+/));
export const assertInjectableSecretField = field => requireValue(!reservedPrefix.test(field) && !reservedFields.has(field.toUpperCase()),
  'invalid_secret_field', 'Secret field name is reserved and cannot be injected into process environment', 400);

export function validateSecretsPolicy(policy) {
  requireValue(policy === null || isPlainObject(policy) && Object.entries(policy).every(([key, values]) =>
    ['projects', 'inject', 'read', 'deny'].includes(key) && Array.isArray(values) &&
    values.length >= (key === 'projects' ? 0 : 1) && values.length <= (key === 'projects' ? 32 : 64) &&
    Array.from(values).every(key === 'projects' ? secretProjectName : pattern => typeof pattern === 'string' && patternGrammar.test(pattern))),
  'invalid_request', 'Invalid agent secrets policy');
  return policy;
}

export function normaliseSecretsPolicy(policy = null) {
  validateSecretsPolicy(policy);
  return policy && Object.fromEntries(Object.entries(policy).map(([key, values]) => [key, [...new Set(values)]]));
}

export function matchesSecretPattern(pattern, key) {
  if (typeof pattern !== 'string' || !patternGrammar.test(pattern) || typeof key !== 'string') return false;
  const parts = pattern.split('*');
  if (parts.length === 1) return pattern === key;
  const first = parts.shift(), last = parts.pop();
  if (!key.startsWith(first) || !key.endsWith(last)) return false;
  const end = key.length - last.length;
  let offset = first.length;
  for (const part of parts) {
    if (!part) continue;
    const index = key.indexOf(part, offset);
    if (index < 0 || index + part.length > end) return false;
    offset = index + part.length;
  }
  return offset <= end;
}

export function agentSecretModes(agent, { key, project, projectId, defaultProject } = {}) {
  const policy = agent?.secretsPolicy;
  const matches = patterns => patterns?.some(pattern => matchesSecretPattern(pattern, key)) === true;
  const projects = policy?.projects?.length ? policy.projects : defaultProject ? [defaultProject] : [];
  if (!policy || projects.length && !projects.some(name => name === project || name === projectId) || matches(policy.deny))
    return { inject: false, read: false };
  return { inject: matches(policy.inject), read: matches(policy.read) };
}

export function agentCanAccessSecret(agent, { mode, ...secret }) {
  return ['inject', 'read'].includes(mode) && agentSecretModes(agent, secret)[mode];
}
