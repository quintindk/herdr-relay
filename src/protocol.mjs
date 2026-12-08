import { createHash } from 'node:crypto';

export class RelayError extends Error {
  constructor(code, message, status = 409) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function requireValue(condition, code, message, status = 400) {
  if (!condition) throw new RelayError(code, message, status);
}

export const validKey = value => typeof value === 'string' && value.length >= 1 && value.length <= 128 && !/[\s\x00-\x1f\x7f]/.test(value);

export function text(value, name) {
  requireValue(typeof value === 'string' && value.trim().length > 0 && value.length <= 65536,
    'invalid_request', `${name} must be a non-empty string`);
  return value;
}

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
export const now = () => new Date().toISOString();

const isoTimestamp = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

export function normaliseIsoTimestamp(value) {
  let ms;
  if (typeof value === 'string') {
    const parts = isoTimestamp.exec(value);
    if (!parts || parts[0] !== value) return null;
    const [year, month, day, hour, minute, second] = parts.slice(1, 7).map(Number);
    const [fraction = '', , sign, offsetHour = '0', offsetMinute = '0'] = parts.slice(7);
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59 ||
      Number(offsetHour) > 23 || Number(offsetMinute) > 59) return null;
    const local = Date.UTC(year, month - 1, day, hour, minute, second);
    const date = new Date(local);
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day ||
      date.getUTCHours() !== hour || date.getUTCMinutes() !== minute || date.getUTCSeconds() !== second) return null;
    const offset = (Number(offsetHour) * 60 + Number(offsetMinute)) * (sign === '-' ? -1 : 1);
    ms = local + Number(fraction.padEnd(3, '0').slice(0, 3)) - offset * 60_000;
  } else {
    ms = typeof value === 'number' ? value : value?.epochMilliseconds;
  }
  if (!Number.isSafeInteger(ms) || ms <= 0) return null;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
