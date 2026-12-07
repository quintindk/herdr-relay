import { accumulateSql, recordDbMetric, telemetryEnabled, withSpanSync } from './telemetry.mjs';
import { normaliseSql } from './telemetry-policy.mjs';

export { normaliseSql };

const OPERATIONS = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'BEGIN', 'COMMIT', 'ROLLBACK', 'PRAGMA', 'CREATE']);
const STATEMENT_METHODS = ['get', 'all', 'run'];
const INSTRUMENTED = Symbol('relay.sqlite.instrumented');

function patch(target, key, implementation) {
  const original = target[key];
  if (typeof original !== 'function') return;
  Object.defineProperty(target, key, { configurable: true, writable: true, value: function (...args) {
    return this === target ? implementation(original, args) : Reflect.apply(original, this, args);
  } });
}

function timeIterator(iterator, measureNative, finish) {
  for (const key of ['next', 'return', 'throw']) patch(iterator, key, (native, args) => {
    try {
      const result = measureNative(() => Reflect.apply(native, iterator, args));
      if (key === 'return' || result.done) finish(false);
      return result;
    } catch (error) { finish(true); throw error; }
  });
  return iterator;
}

export function instrumentDatabase(db, { name = 'sqlite' } = {}) {
  if (!telemetryEnabled() || db[INSTRUMENTED]) return db;
  const threshold = Number(process.env.RELAY_SLOW_QUERY_MS ?? 10);
  const slowMs = Number.isFinite(threshold) && threshold >= 0 ? threshold : 10;
  const measure = (statement, fn, iterate = false) => {
    const verb = statement.match(/^[a-z]+/i)?.[0].toUpperCase();
    const operation = OPERATIONS.has(verb) ? verb : 'OTHER';
    let finished = false, end = 0, totalNativeMs = 0;
    const measureNative = call => {
      if (finished) return call();
      const start = performance.now();
      try { return call(); }
      finally {
        end = performance.now();
        totalNativeMs += end - start;
      }
    };
    const finish = failed => {
      if (finished) return;
      finished = true;
      const durationMs = totalNativeMs;
      recordDbMetric({ dbName: name, operation, durationMs, status: failed ? 'error' : 'ok' });
      accumulateSql(statement, durationMs);
      if (durationMs >= slowMs || operation === 'BEGIN' && durationMs >= 1) {
        // For iterators this is a compact interval ending at the final native
        // call: gaps spent in the consumer are not query execution time.
        withSpanSync(`sqlite.${operation}`, { startTime: performance.timeOrigin + end - durationMs, endTime: performance.timeOrigin + end,
          attributes: { 'db.system': 'sqlite', 'db.name': name, 'db.operation': operation, 'db.statement': statement,
            'db.duration_ms': durationMs, 'db.slow': true } }, span => {
          if (failed) span.setStatus({ code: 2 }); // OTel SpanStatusCode.ERROR
        });
      }
    };
    try {
      const result = measureNative(fn);
      if (iterate) return timeIterator(result, measureNative, finish);
      finish(false);
      return result;
    } catch (error) { finish(true); throw error; }
  };
  const instrumentQueries = (object, fingerprint) => {
    for (const key of [...STATEMENT_METHODS, 'iterate']) patch(object, key, (fn, args) => {
      const statement = fingerprint(args);
      const run = () => Reflect.apply(fn, object, args);
      return statement === undefined ? run() : measure(statement, run, key === 'iterate');
    });
    return object;
  };
  patch(db, 'prepare', (fn, args) => {
    const nativeStatement = Reflect.apply(fn, db, args);
    const normalised = normaliseSql(args[0]);
    return instrumentQueries(nativeStatement, () => normalised);
  });
  patch(db, 'exec', (fn, args) => typeof args[0] === 'string' ? measure(normaliseSql(args[0]), () => Reflect.apply(fn, db, args)) : Reflect.apply(fn, db, args));
  patch(db, 'createTagStore', (fn, args) => instrumentQueries(Reflect.apply(fn, db, args), ([strings]) =>
    Array.isArray(strings) && strings.every(part => typeof part === 'string') ? normaliseSql(strings.join('?')) : undefined));
  Object.defineProperty(db, INSTRUMENTED, { value: true });
  return db;
}
