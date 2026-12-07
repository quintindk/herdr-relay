import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { basename, dirname } from 'node:path';

const SAMPLE_LIMIT = 4096;
const SERIES_LIMIT = 256;
const toMs = ([seconds, nanoseconds]) => seconds * 1000 + nanoseconds / 1e6;
// Do not reuse IDs if telemetry is shut down and reinitialised in this PID.
let lastWindowId = 0;

export const percentile = (sorted, p) => sorted[Math.ceil(sorted.length * p) - 1] ?? null;

const { O_RDONLY, O_WRONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_CREAT, O_EXCL, O_APPEND } = constants;
const fdPath = (fd, name) => `/proc/self/fd/${fd}${name === undefined ? '' : `/${name}`}`;
const uid = process.getuid?.();
const unsafePath = () => new Error('Unsafe telemetry output path');
const isPrivate = entry => entry.isFile() && (uid === undefined || entry.uid === uid) &&
  (entry.mode & 0o7777) === 0o600 && entry.nlink === 1;
const sameInode = (a, b) => a.dev === b.dev && a.ino === b.ino;

async function openDirectory(path) {
  let directory;
  try { directory = await open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW); }
  catch (error) {
    if (error.code !== 'ENOENT' || path === dirname(path)) throw error;
    const ancestor = await openDirectory(dirname(path));
    try {
      const entry = fdPath(ancestor.fd, basename(path));
      try { await mkdir(entry, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      directory = await open(entry, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    } finally { await ancestor.close(); }
  }
  try {
    const { uid: owner, mode } = await directory.stat();
    const allowed = ((uid === undefined || owner === uid) && !(mode & 0o022)) ||
      ((uid === undefined || owner === uid || owner === 0) && (mode & 0o1000));
    if (!allowed || await realpath(fdPath(directory.fd)) !== path) throw unsafePath();
    return directory;
  } catch (error) { await directory.close(); throw error; }
}

async function openPrivateFile(path) {
  const flags = O_WRONLY | O_APPEND | O_NOFOLLOW | O_NONBLOCK;
  let existing;
  try { existing = await lstat(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (existing && !isPrivate(existing)) throw unsafePath();
  let file;
  try { file = await open(path, existing ? flags : flags | O_CREAT | O_EXCL, 0o600); }
  catch (error) {
    if (existing || error.code !== 'EEXIST') throw error;
    // Another producer may have created the file after our initial lstat.
    existing = await lstat(path);
    if (!isPrivate(existing)) throw unsafePath();
    file = await open(path, flags);
  }
  try {
    const opened = await file.stat();
    if (!isPrivate(opened) || existing && !sameInode(existing, opened)) throw unsafePath();
    return file;
  } catch (error) { await file.close(); throw error; }
}

export function createNdjsonWriter(path) {
  let tail = Promise.resolve(), pending = 0, pendingBytes = 0, dropped = 0, refusal, stopped = false;
  const parent = dirname(path);
  const drop = (records, error) => { dropped += records.length; return Promise.reject(error); };
  return {
    get dropped() { return dropped; },
    get refused() { return refusal !== undefined; },
    append(records) {
      if (!records.length) return tail;
      if (refusal || stopped) return drop(records, refusal ?? Error('Telemetry file writer stopped'));
      // A stalled disk must not grow the daemon's heap indefinitely.
      if (pending >= 1024) return drop(records, Error('Telemetry file queue is full'));
      const lines = Buffer.from(records.map(record => JSON.stringify(record) + '\n').join(''));
      if (pendingBytes + lines.length > 32 * 1024 * 1024) return drop(records, Error('Telemetry file queue is full'));
      pending++;
      pendingBytes += lines.length;
      const write = tail.then(async () => {
        if (refusal || stopped) throw refusal ?? Error('Telemetry file writer stopped');
        let directory, file;
        try {
          try {
            directory = await openDirectory(parent);
            file = await openPrivateFile(fdPath(directory.fd, basename(path)));
          } catch (error) { refusal = error; throw error; }
          // A single O_APPEND write keeps concurrent processes' batches together.
          let offset = 0;
          while (offset < lines.length) {
            if (stopped) throw Error('Telemetry file writer stopped');
            const { bytesWritten } = await file.write(lines, offset, lines.length - offset);
            if (!bytesWritten) throw new Error('Telemetry output write made no progress');
            offset += bytesWritten;
          }
        } finally {
          try { await file?.close(); } finally { await directory?.close(); }
        }
      }).catch(error => { dropped += records.length; throw error; })
        .finally(() => { pending--; pendingBytes -= lines.length; });
      tail = write.catch(() => {});
      return write;
    },
    flush: () => tail,
    stop() { stopped = true; },
  };
}

export function createMetricReservoir(serviceName) {
  let series = new Map(), overflow = new Map();
  let windowId = ++lastWindowId;
  let windowStartMs = Math.floor(Date.now()), windowEndMs = windowStartMs;
  const createSeries = (type, service, route, commandAction) => ({ name: type, service, route, command_action: commandAction,
    count: 0, errors: 0, sum: 0, max: 0, response_bytes_sum: 0, response_bytes_count: 0, samples_ms: [] });
  return {
    record({ type, service, route, commandAction }, duration, error, responseBytes) {
      const key = JSON.stringify([type, service, route, commandAction]);
      let item = series.get(key);
      if (!item) {
        if (series.size < SERIES_LIMIT) {
          item = createSeries(type, service, route, commandAction);
          series.set(key, item);
        } else {
          if (!overflow.has(type)) overflow.set(type, { series: { ...createSeries(type, serviceName, '__overflow__'), overflow: true }, keys: new Set() });
          const bucket = overflow.get(type);
          item = bucket.series;
          if (bucket.keys.size < 4096) bucket.keys.add(key);
          else if (!bucket.keys.has(key)) item.dropped_series_count_truncated = true;
          item.dropped_series_count = bucket.keys.size;
        }
      }
      item.count++;
      const completed = Date.now();
      windowStartMs = Math.min(windowStartMs, Math.floor(completed));
      windowEndMs = Math.max(windowEndMs, Math.ceil(completed));
      item.errors += Number(error);
      item.sum += duration;
      item.max = Math.max(duration, item.max);
      if (responseBytes !== undefined) {
        item.response_bytes_count++;
        item.response_bytes_sum += responseBytes;
      }
      const index = item.count <= SAMPLE_LIMIT ? item.count - 1 : Math.floor(Math.random() * item.count);
      if (index < SAMPLE_LIMIT) item.samples_ms[index] = duration;
      return windowId;
    },
    drain() {
      const window = [...series.values(), ...Array.from(overflow.values(), bucket => bucket.series)];
      const window_id = windowId, start_ms = windowStartMs, end_ms = windowEndMs;
      series = new Map();
      overflow = new Map();
      windowId = ++lastWindowId;
      windowStartMs = Math.floor(Date.now());
      windowEndMs = windowStartMs;
      const timestamp = new Date().toISOString();
      return window.map(item => {
        const samples = item.samples_ms.sort((a, b) => a - b);
        return { type: 'metric', timestamp, temporality: 'delta', pid: process.pid, window_id, start_ms, end_ms, ...item,
          sample_count: samples.length, p50: percentile(samples, 0.50), p95: percentile(samples, 0.95),
          p99: percentile(samples, 0.99), avg: item.sum / item.count };
      });
    },
  };
}

class NdjsonExporter {
  constructor(writer, codes) {
    this.writer = writer;
    this.codes = codes;
  }

  write(records, callback) {
    this.writer.append(records).then(() => callback({ code: this.codes.SUCCESS }),
      () => callback({ code: this.codes.FAILED }));
  }

  forceFlush() { return this.writer.flush(); }
  shutdown() { return this.forceFlush(); }
}

export class NdjsonSpanExporter extends NdjsonExporter {
  export(spans, callback) {
    this.write(spans.map(span => ({
      type: 'span', timestamp: new Date(Math.floor(toMs(span.startTime))).toISOString(),
      start_ms: Math.floor(toMs(span.startTime)), end_ms: Math.ceil(toMs(span.endTime)),
      duration_ms: toMs(span.duration), service: span.resource.attributes['service.name'],
      service_version: span.resource.attributes['service.version'], pid: span.resource.attributes['process.pid'],
      trace_id: span.spanContext().traceId, span_id: span.spanContext().spanId, parent_span_id: span.parentSpanContext?.spanId,
      name: span.name, kind: span.kind, status: span.status, attributes: span.attributes,
      events: span.events.map(event => ({ name: event.name, attributes: event.attributes })),
    })), callback);
  }
}

export class NdjsonMetricExporter extends NdjsonExporter {
  constructor(writer, codes, reservoir, delta) {
    super(writer, codes);
    this.reservoir = reservoir;
    this.delta = delta;
  }

  selectAggregationTemporality() { return this.delta; }

  export(_resourceMetrics, callback) {
    // The SDK owns collection scheduling. Export our raw-observation summary rather
    // than estimating percentiles from the SDK's histogram buckets.
    this.write(this.reservoir.drain(), callback);
  }
}
