import { isIP } from 'node:net';

export function secretHostname(input) {
  if (typeof input !== 'string') return undefined;
  const host = input.toLowerCase().replace(/\.$/, '');
  if (host.startsWith('[') && host.endsWith(']') && isIP(host.slice(1, -1)) === 6) return new URL(`https://${host}`).hostname;
  if (host.length > 253 || !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return undefined;
  // Do not accept shortened, decimal or hexadecimal IPv4 aliases as DNS names.
  try { return new URL(`https://${host}`).hostname === host ? host : undefined; } catch { return undefined; }
}

export function originMatchesAllowed(pageUrlString, allowedOrigins) {
  if (typeof pageUrlString !== 'string' || !Array.isArray(allowedOrigins) || !allowedOrigins.length) return false;
  let page;
  try { page = new URL(pageUrlString); } catch { return false; }
  if (page.protocol !== 'https:') return false;
  const host = secretHostname(page.hostname);
  return Boolean(host && allowedOrigins.some(allowed => {
    const base = secretHostname(allowed);
    return base && (host === base || !isIP(base) && !base.startsWith('[') && host.endsWith(`.${base}`));
  }));
}
