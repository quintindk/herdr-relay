import { requireValue } from './protocol.mjs';

const loopback = new Set(['127.0.0.1', 'localhost', '[::1]']);
const dnsName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export function allowedWebHosts(hosts = []) {
  requireValue(Array.isArray(hosts), 'invalid_config', 'Web allowed hosts must be a list of hostnames');
  return [...new Set(hosts.map(value => {
    const host = typeof value === 'string' ? value.trim().toLowerCase() : '';
    requireValue(host === '[::1]' || host.length <= 253 && dnsName.test(host), 'invalid_config',
      'Use hostnames without a scheme, path or port in --web-allowed-host or RELAY_WEB_ALLOWED_HOSTS');
    return host;
  }))];
}

export function configuredWebHosts(flags = [], environment = process.env.RELAY_WEB_ALLOWED_HOSTS) {
  return allowedWebHosts([...flags, ...(environment?.split(',').map(value => value.trim()).filter(Boolean) ?? [])]);
}

function validateWebHost(value, allowlist) {
  const host = typeof value === 'string' && value.toLowerCase();
  const parts = host && /^(\[::1\]|[a-z0-9.-]+)(?::([0-9]{1,5}))?$/.exec(host);
  requireValue(parts && (!parts[2] || Number(parts[2]) <= 65535) && (loopback.has(parts[1]) || allowlist.has(parts[1])),
    'host_not_allowed', 'Web console host not allowed. For Cloudflare Tunnel, pass --web-allowed-host <host> or set RELAY_WEB_ALLOWED_HOSTS.', 403);
  return host;
}

export function trustedWebHost(req, allowlist) {
  const host = validateWebHost(req.headers.host, allowlist);
  const forwarded = req.headers['x-forwarded-host'];
  if (forwarded === undefined) return host;
  // A proxy hint can select the Origin authority, not override an untrusted Host.
  return validateWebHost(typeof forwarded === 'string' && forwarded.split(',')[0].trim(), allowlist);
}
