import { createHmac } from 'node:crypto';
import { RelayError } from './protocol.mjs';

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function decodeBase32(seed) {
  const text = seed.replace(/[ -]/g, '').toUpperCase();
  if (!/^[A-Z2-7]+={0,6}$/.test(text)) throw new Error();
  const symbols = text.replace(/=+$/, '');
  const padding = text.length - symbols.length;
  if (![0, 2, 4, 5, 7].includes(symbols.length % 8) || padding && text.length % 8) throw new Error();
  const bytes = Buffer.alloc(Math.floor(symbols.length * 5 / 8));
  let bits = 0, acc = 0, offset = 0;
  for (const char of symbols) {
    acc = (acc << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes[offset++] = acc >> bits;
      acc &= (1 << bits) - 1;
    }
  }
  if (acc !== 0 || bytes.length === 0) throw new Error();
  return bytes;
}

export function generateTotp(input, { nowMs = Date.now() } = {}) {
  try {
    if (typeof input !== 'string' || input.length > 32768 || !Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error();
    let algorithm = 'sha1', digits = 6, period = 30, secret = input;
    if (/^otpauth:/i.test(input)) {
      const uri = new URL(input);
      if (uri.hostname !== 'totp' || uri.protocol !== 'otpauth:' || uri.username || uri.password || uri.port || uri.hash || uri.pathname.length < 2) throw new Error();
      const param = (name, fallback) => {
        const values = uri.searchParams.getAll(name);
        if (values.length > 1) throw new Error();
        return values[0] ?? fallback;
      };
      secret = param('secret', '');
      algorithm = param('algorithm', 'SHA1').toLowerCase();
      const width = param('digits', '6'), step = param('period', '30');
      if (!['sha1', 'sha256', 'sha512'].includes(algorithm) || !['6', '8'].includes(width) || !/^[1-9]\d*$/.test(step)) throw new Error();
      digits = Number(width);
      period = Number(step);
      if (!Number.isSafeInteger(period)) throw new Error();
    }
    const seconds = Math.floor(nowMs / 1000);
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(Math.floor(seconds / period)));
    const hash = createHmac(algorithm, decodeBase32(secret)).update(counter).digest();
    const offset = hash.at(-1) & 15;
    const code = String((hash.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits).padStart(digits, '0');
    return { code, digits, period, expiresInSeconds: period - seconds % period };
  } catch {
    throw new RelayError('invalid_request', 'Invalid TOTP configuration', 400);
  }
}
