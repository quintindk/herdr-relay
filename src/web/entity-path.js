const prefix = '~b64:';
const utf8 = new TextEncoder();
const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const base64url = value => btoa(String.fromCharCode(...utf8.encode(value))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

export function encodeEntitySegment(value) {
  // Even %2E is normalised by WHATWG URLs. Reserve a non-dot spelling and
  // escape the prefix itself so literal native IDs still round-trip.
  return value === '.' || value === '..' || value.startsWith(prefix) ? `${prefix}${base64url(value)}` : encodeURIComponent(value);
}

export function decodeEntitySegment(segment) {
  const value = decodeURIComponent(segment);
  if (!value.startsWith(prefix)) return value;
  const encoded = value.slice(prefix.length);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new URIError('Invalid base64url path segment');
  const bytes = Uint8Array.from(atob(encoded.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
  const decoded = text.decode(bytes);
  if (base64url(decoded) !== encoded) throw new URIError('Invalid base64url path segment');
  return decoded;
}
