import { AsyncLocalStorage } from 'node:async_hooks';
import { resolve } from 'node:path';
import { RelayError } from './protocol.mjs';
import { createMetricReservoir, createNdjsonWriter, NdjsonMetricExporter, NdjsonSpanExporter } from './telemetry-local.mjs';
import { nonnegative, RedactingSpanProcessor, safeCommandAction, safeEnum, safeErrorCode, safeEventCode, safeEventName, safeName, safeRoute, sanitiseDiagnostics as redactAttributes } from './telemetry-policy.mjs';

const LATENCY_BUCKETS = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 20000, 30000];
const PAYLOAD_BUCKETS = [64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 16777216];
const EXPORT_TIMEOUT_MS = 500;
const EMPTY_CONTEXT = Object.freeze({});
const NOOP_SPAN_CONTEXT = Object.freeze({ traceId: '0'.repeat(32), spanId: '0'.repeat(16), traceFlags: 0 });
const noop = () => NOOP_SPAN;
const NOOP_SPAN = Object.freeze({ setAttribute: noop, setAttributes: noop, setStatus: noop, addEvent: noop,
  addLink: noop, addLinks: noop, updateName: noop, recordException() {}, end() {}, isRecording: () => false,
  spanContext: () => NOOP_SPAN_CONTEXT });
let state, starting, stopping;

export const SPAN_KIND = Object.freeze({ INTERNAL: 0, SERVER: 1, CLIENT: 2 });

export function telemetryEnabled() {
  const env = process.env;
  return env.RELAY_TELEMETRY === '1' || Boolean(env.OTEL_EXPORTER_OTLP_ENDPOINT || env.RELAY_TELEMETRY_FILE || env.RELAY_TELEMETRY_STDERR === '1');
}

export { httpSpanName, normaliseBackendRoute, normaliseNodeRoute } from './telemetry-policy.mjs';
export { redactAttributes };

function positiveInteger(raw, fallback) {
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 && value <= 2147483647 ? value : fallback;
}

async function bootstrap({ serviceName = 'herdr-relay', serviceVersion } = {}) {
  const env = { ...process.env };
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const output = env.RELAY_TELEMETRY_FILE;
  const interval = positiveInteger(env.RELAY_METRIC_INTERVAL_MS, 15000);
  const ratio = Number(env.OTEL_TRACES_SAMPLER_ARG ?? 1);
  const service = safeEnum(env.OTEL_SERVICE_NAME || serviceName) ?? 'herdr-relay';
  const [[api, core, resources, contextSdk, traceSdk, metricsSdk], traceOtlp, metricsOtlp, transport] = await Promise.all([
    Promise.all([import('@opentelemetry/api'), import('@opentelemetry/core'), import('@opentelemetry/resources'),
      import('@opentelemetry/context-async-hooks'), import('@opentelemetry/sdk-trace'), import('@opentelemetry/sdk-metrics')]),
    endpoint && import('@opentelemetry/exporter-trace-otlp-http'),
    endpoint && import('@opentelemetry/exporter-metrics-otlp-http'),
    endpoint && import('./telemetry-otlp.mjs'),
  ]);
  const resource = resources.resourceFromAttributes({ 'service.name': service,
    ...(safeEnum(serviceVersion) && { 'service.version': serviceVersion }), 'process.pid': process.pid });
  const writer = output ? createNdjsonWriter(resolve(output)) : undefined;
  const reservoir = writer && createMetricReservoir(service);
  const otlpAbort = transport && new AbortController();
  const otlp = transport && transport.createOtlpTransport(env, core.ExportResultCode, otlpAbort.signal);
  const spanExporters = [], metricExporters = [];
  if (endpoint) {
    // The HTTP exporters resolve signal-specific endpoints and OTLP headers per spec.
    spanExporters.push(otlp.wrap(new traceOtlp.OTLPTraceExporter({ timeoutMillis: EXPORT_TIMEOUT_MS, httpAgentOptions: otlp.agentFactory('TRACES') })));
    metricExporters.push(otlp.wrap(new metricsOtlp.OTLPMetricExporter({ timeoutMillis: Math.min(interval, EXPORT_TIMEOUT_MS),
      httpAgentOptions: otlp.agentFactory('METRICS') })));
  }
  if (writer) {
    spanExporters.push(new NdjsonSpanExporter(writer, core.ExportResultCode));
    metricExporters.push(new NdjsonMetricExporter(writer, core.ExportResultCode, reservoir, metricsSdk.AggregationTemporality.DELTA));
  }
  const processor = spanExporters.length ? new RedactingSpanProcessor(spanExporters.map(exporter =>
    new traceSdk.BatchSpanProcessor({ exporter, exportTimeoutMillis: EXPORT_TIMEOUT_MS }))) : undefined;
  const provider = new traceSdk.TracerProvider({ resource, // v3 name for BasicTracerProvider
    sampler: new traceSdk.ParentBasedSampler({ root: new traceSdk.TraceIdRatioBasedSampler(Number.isNaN(ratio) ? 1 : ratio) }),
    spanProcessors: processor ? [processor] : [] });
  const view = (instrumentUnit, boundaries) => ({ instrumentUnit, instrumentType: metricsSdk.InstrumentType.HISTOGRAM,
    aggregation: { type: metricsSdk.AggregationType.EXPLICIT_BUCKET_HISTOGRAM, options: { boundaries } } });
  // The Node SDK unrefs the scheduled batch and periodic collection timers.
  const meterProvider = new metricsSdk.MeterProvider({ resource, views: [view('ms', LATENCY_BUCKETS), view('By', PAYLOAD_BUCKETS)],
    readers: metricExporters.map(exporter => new metricsSdk.PeriodicExportingMetricReader({ exporter, exportIntervalMillis: interval,
      exportTimeoutMillis: Math.min(interval, EXPORT_TIMEOUT_MS) })) });
  const tracer = provider.getTracer('herdr-relay');
  const meter = meterProvider.getMeter('herdr-relay');
  const instruments = Object.fromEntries(Object.entries({ http_server: 'http.server.request', http_client: 'http.client.request',
    db: 'db.client.operation', operation: 'relay.operation' }).map(([type, name]) => [type, {
    duration: meter.createHistogram(`${name}.duration`, { unit: 'ms' }),
    count: meter.createCounter(`${name}.count`), errors: meter.createCounter(`${name}.errors`),
    ...(type === 'http_server' && { request: meter.createHistogram('http.server.request.body.size', { unit: 'By' }) }),
    ...(type.startsWith('http_') && { response: meter.createHistogram(`${name.replace('.request', '')}.response.body.size`, { unit: 'By' }) }),
  }]));
  const manager = new contextSdk.AsyncLocalStorageContextManager().enable();
  const propagator = new core.W3CTraceContextPropagator();
  const ownsContext = api.context.setGlobalContextManager(manager);
  if (!ownsContext) manager.disable();
  const ownsPropagation = api.propagation.setGlobalPropagator(propagator);
  const ownsTracer = api.trace.setGlobalTracerProvider(provider);
  // External OTel meters must not bypass Relay's diagnostic allowlist.
  state = { api, provider, processor, tracer, meterProvider, instruments, propagator, writer, reservoir, service, otlpAbort,
    stderr: env.RELAY_TELEMETRY_STDERR === '1' && /(?:^|[-_.])(?:daemon|backend|node)(?:$|[-_.])/.test(serviceName) &&
      !/(?:^|[-_.])(?:cli|tui|board)(?:$|[-_.])/.test(serviceName),
    sql: new AsyncLocalStorage(), ownsContext, ownsPropagation, ownsTracer };
}

export async function initTelemetry(options) {
  if (!telemetryEnabled()) return;
  if (stopping) await stopping;
  if (state) return;
  starting ??= bootstrap(options).finally(() => { starting = undefined; });
  return starting;
}

function inject(carrier, uppercase) {
  if (!state) return carrier;
  const { api, propagator } = state;
  const traceHeaders = {};
  propagator.inject(api.context.active(), traceHeaders, api.defaultTextMapSetter);
  if (!uppercase && carrier instanceof Headers) {
    const copy = new Headers(carrier);
    if (traceHeaders.traceparent) {
      copy.delete('tracestate');
      for (const [key, value] of Object.entries(traceHeaders)) copy.set(key, value);
    }
    return copy;
  }
  if (!uppercase && Array.isArray(carrier)) return traceHeaders.traceparent ? [
    ...carrier.filter(([key]) => !/^trace(?:parent|state)$/i.test(key)).map(pair => [...pair]), ...Object.entries(traceHeaders),
  ] : carrier.map(pair => [...pair]);
  const copy = { ...carrier };
  if (traceHeaders.traceparent) {
    for (const key of Object.keys(copy)) if (/^trace(?:parent|state)$/i.test(key)) delete copy[key];
    for (const [key, value] of Object.entries(traceHeaders)) copy[uppercase ? key.toUpperCase() : key] = value;
  }
  return copy;
}

function extract(carrier) {
  if (!state) return;
  const { api, propagator } = state;
  const headers = {};
  if (carrier instanceof Headers) {
    for (const key of ['traceparent', 'tracestate']) if (carrier.has(key)) headers[key] = carrier.get(key);
  } else for (const [key, value] of Array.isArray(carrier) ? carrier : Object.entries(carrier ?? {})) {
    if (/^trace(?:parent|state)$/i.test(key)) headers[key.toLowerCase()] = value;
  }
  return propagator.extract(api.ROOT_CONTEXT, headers, api.defaultTextMapGetter);
}

export const injectHeaders = (headers = {}) => inject(headers, false);
export const injectEnv = (env = process.env) => inject(env, true);
export const extractContext = headers => extract(headers);
export const extractEnvContext = (env = process.env) => extract(env);

// The transport chooses its existing timeout policy; tracing does not add one.
export function createOpencodeFetch({ timeoutMs } = {}) {
  return (url, options) => {
    const init = timeoutMs === undefined ? options : { ...options, signal: options?.signal ?? AbortSignal.timeout(timeoutMs) };
    if (!state) return fetch(url, init);
    return withSpan('opencode.http', { kind: SPAN_KIND.CLIENT, attributes: { 'relay.target': 'opencode',
      'http.request.method': options?.method ?? (url instanceof Request ? url.method : 'GET') } }, async span => {
      const response = await fetch(url, { ...init, headers: injectHeaders(init?.headers ?? (url instanceof Request ? url.headers : undefined)) });
      span.setAttribute('http.response.status_code', response.status);
      if (response.status >= 500) span.setStatus({ code: 2 });
      return response;
    });
  };
}

export function activeTraceContext() {
  if (!state) return EMPTY_CONTEXT;
  const { api } = state;
  const span = api.trace.getSpanContext(api.context.active());
  return span && api.isSpanContextValid(span) ? { trace_id: span.traceId, span_id: span.spanId } : EMPTY_CONTEXT;
}

function recordException(span, error) {
  const isRelay = error instanceof RelayError;
  const status = Number.isInteger(error?.status) && error.status >= 100 && error.status <= 599 ? error.status : undefined;
  const code = safeErrorCode(error?.code);
  if (code) span.setAttribute('error.code', code);
  if (status) span.setAttribute('error.status', status);
  // Even RelayErrors can contain credentials, prompts or file data in their message.
  span.addEvent('exception', { 'exception.type': isRelay ? 'RelayError' : 'Error',
    ...(code && { 'error.code': code }), ...(status && { 'error.status': status }) });
  return !isRelay || (status ?? 500) >= 500;
}

function diagnosticSpan(span) {
  // Do not hand callers the SDK span's unfiltered attribute/event setters.
  const view = {
    kind: span.kind,
    setAttribute: (key, value) => { span.setAttributes(redactAttributes({ [key]: value })); return view; },
    setAttributes: attrs => { span.setAttributes(redactAttributes(attrs)); return view; },
    setStatus: status => { span.setStatus({ code: status.code }); return view; },
    addEvent: (name, attrs, time) => {
      if (typeof attrs === 'number' || Array.isArray(attrs) || attrs instanceof Date) span.addEvent(safeEventName(name), attrs);
      else span.addEvent(safeEventName(name), redactAttributes(attrs), time);
      return view;
    },
    addLink: link => { span.addLink({ context: link.context, attributes: redactAttributes(link.attributes) }); return view; },
    addLinks: links => { for (const link of links) view.addLink(link); return view; },
    updateName: name => { span.updateName(safeName(name)); return view; },
    recordException: error => { recordException(span, error); },
    spanContext: () => span.spanContext(), isRecording: () => span.isRecording(), end: time => span.end(time),
  };
  return view;
}

export function startManualSpan(name, optionsOrAttrs) {
  if (!state) return { span: NOOP_SPAN, context: undefined, run: fn => fn(NOOP_SPAN), end() {} };
  const { api, tracer, processor, sql } = state;
  const input = optionsOrAttrs ?? {};
  const opts = ['attributes', 'parentContext', 'kind', 'startTime', 'endTime'].some(key => Object.hasOwn(input, key)) ? input : { attributes: input };
  const attributes = redactAttributes(opts.attributes);
  const parent = opts.parentContext ?? api.context.active();
  const span = tracer.startSpan(safeName(name), { kind: opts.kind, attributes, startTime: opts.startTime }, parent);
  processor?.markPrepared(span);
  const stats = { count: 0, totalMs: 0, maxRepeats: 0, top: undefined, repeats: new Map(), ended: false };
  const end = error => {
    if (stats.ended) return;
    stats.ended = true;
    if (error !== undefined) {
      const serverOrClient = opts.kind === api.SpanKind.SERVER || opts.kind === api.SpanKind.CLIENT ||
        Object.keys(attributes).some(key => key.startsWith('http.'));
      if (recordException(span, error) || !serverOrClient) span.setStatus({ code: api.SpanStatusCode.ERROR });
    }
    if (stats.count) span.setAttributes({ 'db.query_count': stats.count, 'db.duration_ms': stats.totalMs,
      'db.max_query_repeats': stats.maxRepeats, ...(stats.maxRepeats >= 3 && { 'db.top_query': stats.top }),
      ...(stats.truncated && { 'db.query_fingerprints_truncated': true, 'db.max_query_repeats_exact': false }) });
    span.end(opts.endTime);
  };
  const view = diagnosticSpan(span);
  const context = api.trace.setSpan(parent, view);
  return { span: view, context, end, run: fn => api.context.with(context, () => sql.run(stats, () => fn(view))) };
}

function runSpan(name, optionsOrAttrs, fn, sync) {
  const scope = startManualSpan(name, optionsOrAttrs);
  const fail = error => { scope.end(error); throw error; };
  return scope.run(span => {
    try {
      const value = fn(span);
      if (!sync && value != null && typeof value.then === 'function') {
        return Promise.resolve(value).then(result => { scope.end(); return result; }, fail);
      }
      scope.end();
      return value;
    } catch (error) { return fail(error); }
  });
}

export function withSpan(name, optionsOrAttrs, fn) {
  return state ? runSpan(name, optionsOrAttrs, fn, false) : fn(NOOP_SPAN);
}

export function withSpanSync(name, optionsOrAttrs, fn) {
  return state ? runSpan(name, optionsOrAttrs, fn, true) : fn(NOOP_SPAN);
}

export function accumulateSql(sql, durationMs) {
  const stats = state?.sql.getStore();
  if (!stats || stats.ended) return;
  stats.count++;
  stats.totalMs += durationMs;
  let repeats = stats.repeats.get(sql);
  if (repeats === undefined && stats.repeats.size >= 1024) { stats.truncated = true; return; }
  stats.repeats.set(sql, repeats = (repeats ?? 0) + 1);
  if (repeats > stats.maxRepeats) {
    stats.maxRepeats = repeats;
    stats.top = sql;
  }
}

// Callers supply policy-filtered attributes. Reapplying the policy here would
// hash a session pseudonym again and break correlation with traces and logs.
function record(type, service, route, commandAction, attributes, duration, error, request, response) {
  if (nonnegative(duration) === undefined) return;
  const instruments = state.instruments[type];
  instruments.duration.record(duration, attributes);
  instruments.count.add(1, attributes);
  if (error) instruments.errors.add(1, attributes);
  if (request !== undefined) instruments.request?.record(request, attributes);
  if (response !== undefined) instruments.response?.record(response, attributes);
  return state.reservoir?.record({ type, service, route, commandAction }, duration, error, response);
}

function recordHttp(type, { target, method, route, commandAction, status, errorCode, failed, durationMs, requestBytes, responseBytes }) {
  route = safeRoute(route) ?? '<unknown route>';
  commandAction = safeCommandAction(commandAction);
  const attributes = { 'http.route': route };
  if (safeEnum(method)) attributes['http.request.method'] = method.toUpperCase();
  if (Number.isInteger(status)) attributes['http.response.status_code'] = status;
  const code = safeErrorCode(errorCode);
  if (code) attributes['error.type'] = code;
  if (commandAction) attributes['relay.command_action'] = commandAction;
  if (safeEnum(target)) attributes['relay.target'] = target;
  return record(type, state.service, route, commandAction, redactAttributes(attributes), durationMs, failed === true || status >= 500 || (!status && Boolean(errorCode)),
    nonnegative(requestBytes), nonnegative(responseBytes));
}

export function recordHttpServerMetric(data) {
  if (!state) return;
  const windowId = recordHttp('http_server', data);
  if (windowId === undefined) return;
  const { api } = state;
  const span = api.trace.getSpan(api.context.active());
  if (span?.kind === SPAN_KIND.SERVER) span.setAttribute('relay.metric_window_id', windowId);
}

export function recordHttpClientMetric(data) {
  if (state) recordHttp('http_client', data);
}

export function withHttpClientSpan(name, { target, method, route, commandAction, streamDownload = false }, send) {
  if (!state) return send();
  const started = performance.now(), response = {};
  const scope = startManualSpan(name, { kind: SPAN_KIND.CLIENT, attributes: {
    'relay.target': target, 'http.request.method': method, 'http.route': route, 'relay.command_action': commandAction,
  } });
  let ended = false;
  const end = (error, failed = false) => {
    if (ended) return;
    ended = true;
    const { status, bytes: responseBytes } = response;
    const errorCode = error?.code ?? (failed ? 'stream_interrupted' : error ? 'transport_error' : undefined);
    scope.span.setAttributes({ 'http.response.status_code': status, 'http.response.body.size': responseBytes, 'error.code': errorCode });
    if (failed) scope.span.setStatus({ code: 2 });
    recordHttpClientMetric({ target, method, route, commandAction, status, errorCode, failed,
      durationMs: performance.now() - started, responseBytes });
    scope.end(error);
  };
  if (streamDownload) response.endDownload = error => end(error, error !== undefined);
  return scope.run(async () => {
    try {
      const result = await send(response);
      if (!streamDownload) end();
      return result;
    } catch (error) { end(error); throw error; }
  });
}

export function recordDbMetric({ dbName, operation, durationMs, status } = {}) {
  if (!state) return;
  const route = safeEnum(operation) ?? 'OTHER';
  record('db', state.service, route, undefined, redactAttributes({ 'db.system.name': 'sqlite', 'db.namespace': safeEnum(dbName) ?? 'sqlite',
    'db.operation.name': route }), durationMs, status === 'error');
}

export function recordOperationMetric({ name, durationMs, status, attributes } = {}) {
  if (!state) return;
  const route = safeEnum(name) ?? 'unknown';
  const safe = redactAttributes({ ...(attributes && typeof attributes === 'object' ? attributes : {}),
    'relay.operation.name': route, 'relay.operation.status': safeEnum(status) ?? (Number.isInteger(status) ? status : 'unknown') });
  const commandAction = safeCommandAction(safe['relay.command_action'] ?? safe['relay.command.action'] ?? safe.command_action);
  record('operation', state.service, route, commandAction, safe, durationMs,
  ['error', 'failed', 'failure'].includes(status) || status >= 500, undefined,
  nonnegative(safe.response_bytes ?? safe['http.response.body.size']));
}

export function logTelemetry(level, eventCode, fields = {}) {
  if (!state || (!state.writer && !state.stderr)) return;
  const code = safeEventCode(eventCode);
  const failure = fields?.error;
  const errorFields = failure instanceof Error ? redactAttributes({ error_code: safeErrorCode(failure.code),
    error_type: failure instanceof RelayError ? 'RelayError' : 'Error', status: failure.status }) : {};
  const entry = { ...errorFields, ...redactAttributes(fields), type: 'log', timestamp: new Date().toISOString(), pid: process.pid,
    level: ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].includes(level) ? level : 'info', service: state.service, event_code: code, msg: code,
    trace_id: undefined, span_id: undefined, ...activeTraceContext() };
  state.writer?.append([entry]).catch(() => {});
  if (state.stderr) process.stderr.write(`${JSON.stringify(entry)}\n`);
}

export async function shutdownTelemetry(timeoutMs = 500) {
  if (stopping) return stopping;
  if (!state && !starting) return;
  const budget = Math.max(1, Math.min(Number.isFinite(timeoutMs) ? timeoutMs : 500, 500));
  const deadline = performance.now() + budget;
  let current, timer, expired = false;
  const abort = () => { current?.otlpAbort?.abort(); current?.writer?.stop(); };
  const drain = async () => {
    if (starting) await starting;
    current = state;
    state = undefined;
    if (!current) return;
    const { api, sql } = current;
    if (expired) abort();
    // Both SDK shutdowns already flush. Doing a separate forceFlush first
    // would give a stalled reader a second collection/export window.
    const shutdown = Promise.allSettled([current.provider.shutdown(), current.meterProvider.shutdown()]);
    if (current.ownsTracer) api.trace.disable();
    if (current.ownsPropagation) api.propagation.disable();
    if (current.ownsContext) api.context.disable();
    sql.disable();
    await shutdown;
    await current.writer?.flush();
  };
  const guard = new Promise(resolve => {
    timer = setTimeout(() => {
      expired = true;
      abort();
      resolve();
    }, Math.max(1, Math.ceil(deadline - performance.now())));
    timer.unref();
  });
  stopping = Promise.race([drain(), guard]).finally(() => {
    clearTimeout(timer);
    current?.otlpAbort?.abort(); // Also release idle agents after a successful flush.
    stopping = undefined;
  });
  return stopping;
}

export const _resetTelemetryForTest = () => shutdownTelemetry();
