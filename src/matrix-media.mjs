import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { RelayError, requireValue } from './protocol.mjs';

const binaryMime = 'application/octet-stream';
const extensions = new Map(Object.entries({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/x-m4v', webm: 'video/webm',
  mkv: 'video/x-matroska', ogg: 'audio/ogg', ogv: 'video/ogg', wav: 'audio/wav', mp3: 'audio/mpeg', pdf: 'application/pdf',
  txt: 'text/plain', json: 'application/json', zip: 'application/zip', bin: binaryMime }));
const extensionFor = new Map([...extensions].reverse().map(([ext, mime]) => [mime, ext]));
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const at = (buffer, offset, string) => buffer.toString('latin1', offset, offset + string.length) === string;
const suffix = name => /\.([a-z0-9]{1,16})$/i.exec(name)?.[1].toLowerCase();
const isoVideoBrands = new Set(['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'iso7', 'iso8', 'iso9', 'mp41', 'mp42', 'avc1', 'dash']);
const maxStagedReferences = 4096;
const stagedFile = /^(?:blob|media)_[a-f0-9-]{36}(?:\.tmp)?$/;
const mediaTypes = ['m.image', 'm.video', 'm.file'];
export const isMatrixMediaMsgtype = value => mediaTypes.includes(value);
export const matrixMediaId = /^media_[a-f0-9-]{36}$/;
export const positiveMediaInt = value => Number.isSafeInteger(value) && value > 0;

export function sanitizeMediaFilename(name, fallbackMime) {
  const clean = typeof name === 'string' ? basename(name.replaceAll('\\', '/'))
    .replace(/[\p{Cc}\p{Cf}\p{Cs}<>:"|?*]/gu, '').replace(/^[\s.]+|[\s.]+$/gu, '') : '';
  const ext = suffix(clean);
  const ending = ext ? clean.slice(-ext.length - 1) : `.${extensionFor.get(fallbackMime) ?? 'bin'}`;
  const stem = ext ? clean.slice(0, -ending.length) : clean;
  const fallback = fallbackMime?.startsWith('image/') ? 'image' : fallbackMime?.startsWith('video/') ? 'video' : 'attachment';
  // Keep the extension and do not split a surrogate pair at the length limit.
  const clipped = stem.slice(0, 120 - ending.length).replace(/[\s.\uD800-\uDBFF]+$/u, '');
  return `${clipped || fallback}${ending}`;
}

function isoMime(buffer) {
  if (buffer.length < 16 || !at(buffer, 4, 'ftyp')) return null;
  const size32 = buffer.readUInt32BE(0);
  const brandOffset = size32 === 1 ? 16 : 8;
  if (buffer.length < brandOffset + 8) return null;
  const size = size32 === 1 ? Number(buffer.readBigUInt64BE(8)) : size32 || buffer.length;
  if (size < brandOffset + 8 || size > buffer.length || size % 4) return null;
  const brand = buffer.toString('latin1', brandOffset, brandOffset + 4);
  if (brand === 'qt  ') return 'video/quicktime';
  if (['M4V ', 'M4VH', 'M4VP'].includes(brand)) return 'video/x-m4v';
  return isoVideoBrands.has(brand) ? 'video/mp4' : null;
}

// EBML is also used by non-video formats. Require a WebM or Matroska DocType
// in the bounded EBML header, not just its generic element ID or a filename.
function ebmlVint(buffer, start, end, keepMarker = false) {
  let marker = 0x80;
  const first = buffer[start];
  if (!first) return null;
  while (!(first & marker)) marker >>>= 1;
  const length = 8 - Math.log2(marker);
  if (start + length > end) return null;
  let value = keepMarker ? first : first & (marker - 1);
  for (let i = 1; i < length; i++) value = value * 256 + buffer[start + i];
  if (!Number.isSafeInteger(value) || !keepMarker && value === 2 ** (7 * length) - 1) return null;
  return { value, next: start + length };
}

function ebmlMime(buffer) {
  if (buffer.length < 5 || buffer.readUInt32BE(0) !== 0x1a45dfa3) return null;
  const limit = Math.min(buffer.length, 4096);
  const header = ebmlVint(buffer, 4, limit);
  if (!header || header.value > limit - header.next) return null;
  const end = header.next + header.value;
  for (let offset = header.next; offset < end;) {
    const id = ebmlVint(buffer, offset, end, true);
    const size = id && ebmlVint(buffer, id.next, end);
    if (!size || size.value > end - size.next) return null;
    if (id.value === 0x4282) {
      const docType = buffer.toString('latin1', size.next, size.next + size.value);
      return docType === 'webm' ? 'video/webm' : docType === 'matroska' ? 'video/x-matroska' : null;
    }
    offset = size.next + size.value;
  }
  return null;
}

export function detectMediaMime(buffer) {
  if (Buffer.isBuffer(buffer)) {
    if (buffer.subarray(0, 8).equals(png)) return 'image/png';
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
    if (at(buffer, 0, 'GIF87a') || at(buffer, 0, 'GIF89a')) return 'image/gif';
    if (at(buffer, 0, 'RIFF')) {
      if (at(buffer, 8, 'WEBP')) return 'image/webp';
      if (at(buffer, 8, 'WAVE')) return 'audio/wav';
    }
    const video = isoMime(buffer) ?? ebmlMime(buffer);
    if (video) return video;
    if (at(buffer, 0, 'OggS')) return 'audio/ogg';
    if (at(buffer, 0, '%PDF-')) return 'application/pdf';
    if (at(buffer, 0, 'ID3') || buffer[0] === 0xff && buffer[1] === 0xfb) return 'audio/mpeg';
  }
  // Neither metadata source is evidence of what the bytes contain.
  return binaryMime;
}

export function matrixMsgtypeForMime(mime) {
  return mime?.startsWith('image/') ? 'm.image' : mime?.startsWith('video/') ? 'm.video' : 'm.file';
}

export function mediaKindFor(mime) {
  return matrixMsgtypeForMime(mime).slice(2);
}

export const MAX_MEDIA_DIMENSION = 0x7fffffff;
export const isParsedImageMime = mime => ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(mime);
export const boundedDimension = value => Number.isSafeInteger(value) && value >= 1 && value <= MAX_MEDIA_DIMENSION ? value : undefined;
const dimensions = (width, height) => boundedDimension(width) && boundedDimension(height) ? { width, height } : null;

function jpegDimensions(buffer) {
  let offset = 2;
  const end = Math.min(buffer.length, 1024 * 1024);
  while (offset < end && buffer[offset++] === 0xff) {
    while (offset < end && buffer[offset] === 0xff) offset++;
    const marker = buffer[offset++];
    if (marker === 0xd9 || marker === 0xda || marker === 0 || offset + 2 > end) break;
    if (marker === 0x01 || marker >= 0xd0 && marker <= 0xd7) continue;
    const size = buffer.readUInt16BE(offset);
    if (size < 2 || offset + size > end) break;
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      return size >= 8 ? dimensions(buffer.readUInt16BE(offset + 5), buffer.readUInt16BE(offset + 3)) : null;
    }
    offset += size;
  }
  return null;
}

export function parseImageDimensions(buffer, mime) {
  if (!Buffer.isBuffer(buffer)) return null;
  if (mime === 'image/png' && buffer.length >= 24 && buffer.subarray(0, 8).equals(png) && buffer.readUInt32BE(8) === 13 && at(buffer, 12, 'IHDR')) {
    return dimensions(buffer.readUInt32BE(16), buffer.readUInt32BE(20));
  }
  if (mime === 'image/gif' && buffer.length >= 10 && (at(buffer, 0, 'GIF87a') || at(buffer, 0, 'GIF89a'))) {
    return dimensions(buffer.readUInt16LE(6), buffer.readUInt16LE(8));
  }
  if (mime === 'image/jpeg' && buffer[0] === 0xff && buffer[1] === 0xd8) return jpegDimensions(buffer);
  if (mime === 'image/webp' && at(buffer, 0, 'RIFF') && at(buffer, 8, 'WEBP') && buffer.length >= 20) {
    const size = buffer.readUInt32LE(16);
    if (size >= 10 && buffer.length >= 30 && at(buffer, 12, 'VP8X')) {
      return dimensions(buffer.readUIntLE(24, 3) + 1, buffer.readUIntLE(27, 3) + 1);
    }
    if (size >= 5 && buffer.length >= 25 && at(buffer, 12, 'VP8L') && buffer[20] === 0x2f) {
      const packed = buffer.readUInt32LE(21);
      return dimensions((packed & 0x3fff) + 1, ((packed >>> 14) & 0x3fff) + 1);
    }
    if (size >= 10 && buffer.length >= 30 && at(buffer, 12, 'VP8 ') && !(buffer[20] & 1) &&
        buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a) {
      return dimensions(buffer.readUInt16LE(26) & 0x3fff, buffer.readUInt16LE(28) & 0x3fff);
    }
  }
  return null;
}

const text = value => typeof value === 'string' && value.trim() ? value : undefined;
export function extractMediaCaption(content) {
  const explicitFilename = text(content?.filename), body = text(content?.body);
  const filename = explicitFilename ?? body ?? 'attachment';
  const caption = explicitFilename && body && body.trim() !== explicitFilename.trim() ? body.trim() : '';
  return { filename, caption, formattedBody: caption ? text(content.formatted_body) : undefined };
}

const stagingFailure = () => new RelayError('media_staging_failed', 'Matrix media staging is unavailable', 503);

export class MatrixMediaStore {
  #entries = new Map();
  #totalBytes = 0;
  #closed = false;
  #timer;
  #directory;
  #maxTotalBytes;
  #ttlMs;
  #now;

  constructor({ directory, maxTotalBytes = 256 * 1024 * 1024, ttlMs = 15 * 60 * 1000, now = Date.now } = {}) {
    this.#directory = directory;
    this.#maxTotalBytes = maxTotalBytes;
    this.#ttlMs = ttlMs;
    this.#now = now;
    if (directory) {
      try {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        const stat = lstatSync(directory);
        if (!stat.isDirectory() || stat.uid !== process.getuid()) throw stagingFailure();
        if ((stat.mode & 0o7777) !== 0o700) chmodSync(directory, 0o700);
        // Entries are deliberately process-local. Discard orphaned files from a previous run.
        for (const name of readdirSync(directory)) {
          if (stagedFile.test(name)) unlinkSync(join(directory, name));
        }
      } catch { throw stagingFailure(); }
    }
    this.#timer = setInterval(() => { try { this.sweep(); } catch { /* Retry cleanup next sweep. */ } }, Math.max(1, Math.min(60_000, ttlMs))).unref();
  }

  #delete(id, entry) {
    const { blob } = entry;
    if (blob.references === 1) {
      if (this.#directory) {
        try { unlinkSync(join(this.#directory, blob.key)); }
        catch (error) { if (error.code !== 'ENOENT') throw stagingFailure(); }
      }
      this.#totalBytes -= entry.meta.size;
    }
    blob.references--;
    this.#entries.delete(id);
  }

  stage({ nodeId, agentId, ...media }) {
    return this.stageBatch({ ...media, targets: [{ nodeId, agentId }] })[0];
  }

  stageBatch({ targets, buffer, filename, mime, kind, width, height, durationMs }) {
    requireValue(!this.#closed, 'media_staging_failed', 'Matrix media staging is unavailable', 503);
    requireValue(Buffer.isBuffer(buffer), 'invalid_request', 'Binary media is required');
    requireValue(Array.isArray(targets) && targets.length > 0, 'invalid_request', 'Matrix media requires at least one target');
    requireValue(buffer.length <= this.#maxTotalBytes && targets.length <= maxStagedReferences,
      'media_staging_full', 'Matrix media staging quota exceeded', 507);
    const common = { name: sanitizeMediaFilename(filename, mime), mime, size: buffer.length, kind,
      ...(positiveMediaInt(width) ? { width } : {}), ...(positiveMediaInt(height) ? { height } : {}),
      ...(positiveMediaInt(durationMs) ? { durationMs } : {}), expiresAt: this.#now() + this.#ttlMs };
    const metas = Array.from(targets, target => {
      requireValue(text(target?.nodeId) && text(target?.agentId), 'invalid_request', 'Matrix media requires an exact target');
      return { id: `media_${randomUUID()}`, nodeId: target.nodeId, agentId: target.agentId, ...common };
    });
    this.sweep();
    while (this.#entries.size + metas.length > maxStagedReferences || this.#totalBytes + buffer.length > this.#maxTotalBytes) {
      this.#delete(...this.#entries.entries().next().value);
    }
    const blob = { references: metas.length };
    if (this.#directory) {
      blob.key = `blob_${randomUUID()}`;
      const path = join(this.#directory, blob.key), temp = `${path}.tmp`;
      try {
        writeFileSync(temp, buffer, { flag: 'wx', mode: 0o600 });
        chmodSync(temp, 0o600);
        renameSync(temp, path);
      } catch {
        try { unlinkSync(temp); } catch { /* No file, or cleanup will retry at startup. */ }
        throw stagingFailure();
      }
    } else blob.buffer = Buffer.from(buffer);
    for (const meta of metas) this.#entries.set(meta.id, { meta, blob });
    this.#totalBytes += buffer.length;
    return metas.map(meta => ({ ...meta }));
  }

  read({ id, nodeId, agentId }) {
    this.sweep();
    const entry = this.#entries.get(id);
    if (!entry || this.#closed) return null;
    requireValue(entry.meta.nodeId === nodeId && entry.meta.agentId === agentId, 'forbidden', 'Media is not staged for this agent', 403);
    if (!this.#directory) return { ...entry.meta, buffer: Buffer.from(entry.blob.buffer) };
    let fd;
    try {
      fd = openSync(join(this.#directory, entry.blob.key), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600 || stat.uid !== process.getuid() || stat.nlink !== 1 || stat.size !== entry.meta.size) return null;
      const buffer = Buffer.allocUnsafe(stat.size);
      for (let offset = 0; offset < buffer.length;) {
        const read = readSync(fd, buffer, offset, buffer.length - offset, null);
        if (!read) return null;
        offset += read;
      }
      return { ...entry.meta, buffer };
    } catch (error) {
      if (['ENOENT', 'ELOOP'].includes(error.code)) return null;
      throw stagingFailure();
    } finally { if (fd !== undefined) closeSync(fd); }
  }

  sweep() {
    const now = this.#now();
    for (const [id, entry] of this.#entries) if (entry.meta.expiresAt <= now) this.#delete(id, entry);
  }

  close() {
    this.#closed = true;
    clearInterval(this.#timer);
    let failed = false;
    for (const [id, entry] of this.#entries) {
      try { this.#delete(id, entry); } catch { failed = true; }
    }
    if (failed) throw stagingFailure();
  }
}
