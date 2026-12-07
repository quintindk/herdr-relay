#!/usr/bin/env node
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { percentile } from '../src/telemetry-local.mjs';

const attrs = span => span.attributes ?? {};
const start = span => span.start_ms ?? (Date.parse(span.timestamp) || 0);
const duration = span => Number.isFinite(span.duration_ms) ? span.duration_ms : 0;
const queries = span => attrs(span)['db.query_count'] ?? 0;
const repeats = span => attrs(span)['db.max_query_repeats'] ?? 0;
const responseBytes = span => attrs(span)['http.response.body.size'] ?? attrs(span)['http.response.body_bytes'] ?? attrs(span).response_bytes;
const failedSpan = span => span.status?.code === 2 || (attrs(span)['http.response.status_code'] ?? attrs(span)['http.status_code'] ?? attrs(span)['error.status']) >= 500;
const maximum = values => values.reduce((max, value) => Math.max(max, value), 0);
const average = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
const HTTP_SERVER_METRICS = new Set(['http_server', 'relay.http.server.duration', 'http.server.request.duration']);
const isOverflow = item => item.route === '__overflow__' || item.overflow === true;

function operationGroup(span) {
  const a = attrs(span);
  const server = [1, 'SERVER', 'server'].includes(span.kind);
  const requestPath = server && /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (\/\S+)$/.exec(span.name)?.[1];
  const route = server ? (a['http.route'] ?? a['ipc.route'] ?? a.route ?? requestPath ?? span.name) : a['relay.operation.name'];
  if (route) return { family: server ? 'http_server' : 'operation', service: span.service, route,
    command_action: a['relay.command_action'] ?? a['relay.command.action'] ?? a.command_action };
}

function metricQuantiles(windows) {
  if (windows.length === 1) return [windows[0].p50, windows[0].p95, windows[0].p99];
  if (windows.some(item => !item.samples_ms?.length)) return [null, null, null];
  const samples = windows.flatMap(item => item.samples_ms.map(value => ({ value, weight: item.count / item.samples_ms.length })));
  samples.sort((a, b) => a.value - b.value);
  const total = windows.reduce((sum, item) => sum + item.count, 0);
  const targets = [0.50, 0.95, 0.99].map(p => Math.ceil(total * p));
  let count = 0;
  const results = [];
  for (const sample of samples) {
    count += sample.weight;
    while (results.length < targets.length && count >= targets[results.length]) results.push(sample.value);
    if (results.length === targets.length) break;
  }
  while (results.length < targets.length) results.push(samples.at(-1).value);
  return results;
}

function redMetrics(spans, metrics, windowSeconds) {
  const groups = new Map();
  const httpOverflow = new Map(), operationOverflowServices = new Set();
  const covers = (window, span) => {
    const { pid, start_ms: startMs = window.window_start_ms, end_ms: endMs = window.window_end_ms } = window;
    if (pid != null && span.pid != null && pid !== span.pid) return false;
    const spanWindowId = attrs(span)['relay.metric_window_id'];
    if (Number.isFinite(window.window_id) && Number.isFinite(spanWindowId)) return window.window_id === spanWindowId;
    // Legacy exports have no window ID. Metrics count completed requests, not
    // requests that merely began while a collection window was open.
    const time = span.end_ms ?? ((span.start_ms ?? Date.parse(span.timestamp)) + duration(span));
    return !Number.isFinite(time) || ((!Number.isFinite(startMs) || time >= startMs) && (!Number.isFinite(endMs) || time <= endMs));
  };
  const groupKey = ({ family, service, route, command_action }) => JSON.stringify([family, service, route, command_action]);
  const groupFor = label => {
    const id = groupKey(label);
    const { service, route, command_action } = label;
    if (!groups.has(id)) groups.set(id, { family: label.family, service, route, command_action, spans: [], fallback: [], windows: [] });
    return groups.get(id);
  };
  for (const metric of metrics) {
    const isHttp = HTTP_SERVER_METRICS.has(metric.name) || HTTP_SERVER_METRICS.has(metric.kind);
    if ((!isHttp && metric.name !== 'operation') || !metric.route || !(metric.count > 0)) continue;
    const label = { ...metric, family: isHttp ? 'http_server' : 'operation' };
    groupFor(label).windows.push(metric);
    if (isOverflow(metric)) {
      if (isHttp) {
        const { service } = metric;
        if (!httpOverflow.has(service)) httpOverflow.set(service, []);
        httpOverflow.get(service).push(metric);
      } else operationOverflowServices.add(metric.service);
    }
  }
  for (const span of spans) {
    const label = operationGroup(span);
    if (!label) continue;
    const id = groupKey(label);
    // Only matching metrics or overflow in the same family account for this span.
    const windows = groups.get(id)?.windows;
    const http = label.family === 'http_server';
    const covered = http ? windows?.some(window => !isOverflow(window) && covers(window, span)) : windows?.length;
    if (!covered && (http ? httpOverflow.get(label.service)?.some(window => covers(window, span)) : operationOverflowServices.has(label.service))) continue;
    const group = groupFor(label);
    group.spans.push(span);
    if (!covered) group.fallback.push(span);
  }
  return Array.from(groups.values(), ({ service, route, command_action, spans: operations, fallback, windows }) => {
    const durations = fallback.map(duration).sort((a, b) => a - b);
    const metricTotal = key => windows.reduce((sum, item) => sum + (item[key] ?? 0), 0);
    // A covered span enriches the row, but only uncovered spans add observations.
    const count = metricTotal('count') + fallback.length;
    const errors = metricTotal('errors') + fallback.filter(failedSpan).length;
    const [p50_ms, p95_ms, p99_ms] = windows.length ? metricQuantiles(durations.length ? [...windows,
      { count: durations.length, samples_ms: durations }] : windows) : [0.50, 0.95, 0.99].map(p => percentile(durations, p));
    const spanBytes = fallback.map(responseBytes).filter(Number.isFinite);
    const byteCount = metricTotal('response_bytes_count') + spanBytes.length;
    return { service, route, command_action, count, errors, error_rate: count ? errors / count : 0, p50_ms, p95_ms, p99_ms,
      req_per_sec: windowSeconds > 0 ? count / windowSeconds : null,
      max_ms: windows.length ? Math.max(maximum(windows.map(item => item.max)), durations.at(-1) ?? 0) : durations.at(-1),
      avg_db_queries: average(operations.map(queries)), max_db_queries: operations.length ? maximum(operations.map(queries)) : null,
      avg_resp_bytes: byteCount ? (metricTotal('response_bytes_sum') + spanBytes.reduce((sum, bytes) => sum + bytes, 0)) / byteCount : null,
      source: windows.length ? (fallback.length ? 'mixed' : 'metric') : 'span', span_count: operations.length,
      sampled_percentiles: windows.some(item => item.sample_count < item.count),
      ...(windows.some(isOverflow) && { overflow: true, dropped_series_count: metricTotal('dropped_series_count') }),
    };
  }).sort((a, b) => b.count - a.count || a.route.localeCompare(b.route));
}

const describeSpan = span => ({ trace_id: span.trace_id, span_id: span.span_id, parent_span_id: span.parent_span_id,
  service: span.service, pid: span.pid, name: span.name, duration_ms: duration(span), 'db.query_count': queries(span),
  'db.duration_ms': attrs(span)['db.duration_ms'] ?? 0, 'db.max_query_repeats': repeats(span),
  'db.query_fingerprints_truncated': attrs(span)['db.query_fingerprints_truncated'],
  'db.max_query_repeats_exact': attrs(span)['db.max_query_repeats_exact'],
  'db.top_query': attrs(span)['db.top_query'], 'db.statement': attrs(span)['db.statement'] });

function traceWaterfalls(spans, top, selected) {
  const traces = new Map();
  for (const span of spans) {
    if (!span.trace_id || selected && span.trace_id !== selected) continue;
    const time = start(span);
    if (!traces.has(span.trace_id)) traces.set(span.trace_id, { trace_id: span.trace_id, from: time, until: time, spans: [] });
    const trace = traces.get(span.trace_id);
    trace.from = Math.min(trace.from, time);
    trace.until = Math.max(trace.until, time + duration(span));
    trace.spans.push(span);
  }
  return Array.from(traces.values()).sort((a, b) => (b.until - b.from) - (a.until - a.from))
    .slice(0, selected ? 1 : Math.min(top, 3)).map(trace => {
      const ids = new Set(trace.spans.map(span => span.span_id));
      const children = new Map(), visited = new Set();
      for (const span of trace.spans.sort((a, b) => start(a) - start(b))) {
        const parent = ids.has(span.parent_span_id) ? span.parent_span_id : undefined;
        if (!children.has(parent)) children.set(parent, []);
        children.get(parent).push(span);
      }
      // Flat preorder with depth retains the tree without unbounded recursion.
      const tree = [];
      const walk = (root) => {
        const stack = [[root, 0]];
        while (stack.length) {
          const [span, depth] = stack.pop();
          if (visited.has(span.span_id)) continue;
          visited.add(span.span_id);
          tree.push({ ...describeSpan(span), depth, offset_ms: start(span) - trace.from });
          const nested = children.get(span.span_id) ?? [];
          for (let i = nested.length - 1; i >= 0; i--) stack.push([nested[i], depth + 1]);
        }
      };
      for (const span of children.get(undefined) ?? []) walk(span);
      for (const span of trace.spans) walk(span); // tolerate incomplete or malformed graphs
      return { trace_id: trace.trace_id, duration_ms: trace.until - trace.from, spans: tree };
    });
}

export async function telemetryReport(path, { top = 15, trace } = {}) {
  const spans = [], metrics = [], errorLogs = [];
  let invalidLines = 0, logCount = 0;
  let first = Infinity, last = -Infinity;
  const observe = record => {
    const timestamp = Date.parse(record.timestamp);
    const from = Number.isFinite(record.start_ms) ? record.start_ms : timestamp;
    const until = Number.isFinite(record.end_ms) ? record.end_ms : timestamp;
    if (Number.isFinite(from)) first = Math.min(first, from);
    if (Number.isFinite(until)) last = Math.max(last, until);
  };
  const input = createReadStream(path, 'utf8');
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      switch (record?.type) {
        case 'span': spans.push(record); observe(record); break;
        case 'metric': metrics.push(record); observe(record); break;
        case 'log':
          if (['error', 'fatal'].includes(record.level?.toLowerCase())) {
            logCount++;
            if (errorLogs.length < top && (!trace || record.trace_id === trace)) errorLogs.push(record);
          }
          break;
        default: invalidLines++;
      }
    } catch { invalidLines++; }
  }
  const slowest = spans.slice().sort((a, b) => duration(b) - duration(a));
  const topSpans = items => items.slice(0, top).map(describeSpan);
  const windowSeconds = Math.max(0, (last - first) / 1000);
  const overflow = new Map();
  for (const item of metrics) {
    if (!isOverflow(item)) continue;
    const key = JSON.stringify([item.service, item.name]);
    const row = overflow.get(key) ?? { service: item.service, metric: item.name, route: '__overflow__', count: 0, errors: 0,
      dropped_series_count: 0, dropped_series_count_truncated: false };
    row.count += item.count;
    row.errors += item.errors ?? 0;
    row.dropped_series_count += item.dropped_series_count ?? 0;
    row.dropped_series_count_truncated ||= item.dropped_series_count_truncated === true;
    overflow.set(key, row);
  }
  return {
    window_seconds: windowSeconds, red_metrics: redMetrics(spans, metrics, windowSeconds), slowest_spans: topSpans(slowest),
    metric_overflow: [...overflow.values()],
    warnings: overflow.size ? ['Metric series limit exceeded. Counts, errors and timings from untracked series are aggregated under __overflow__.'] : [],
    sqlite: {
      query_count: metrics.filter(item => item.name === 'db').reduce((sum, item) => sum + (item.count ?? 0), 0),
      top_query_spans: topSpans(spans.filter(span => queries(span) > 0).sort((a, b) => queries(b) - queries(a))),
      n_plus_one: topSpans(spans.filter(span => repeats(span) >= 3).sort((a, b) => repeats(b) - repeats(a))),
      slow_queries: topSpans(slowest.filter(span => attrs(span)['db.slow'] === true)),
    },
    trace_waterfalls: traceWaterfalls(spans, top, trace),
    error_logs: { count: logCount, samples: errorLogs }, invalid_lines: invalidLines,
  };
}

const cell = value => value == null ? '' : typeof value === 'number' ? Number(value.toFixed(3)).toString() : String(value).replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ');
const table = (heading, columns, records) => [`## ${heading}`, '',
  `| ${columns.join(' | ')} |`, `| ${columns.map(() => '---').join(' | ')} |`,
  ...records.map(row => `| ${columns.map(key => cell(row[key])).join(' | ')} |`), ''];

export function formatTelemetryReport(report) {
  const spanColumns = ['trace_id', 'service', 'name', 'duration_ms', 'db.query_count', 'db.duration_ms', 'db.max_query_repeats'];
  return [
    `Observation window: ${cell(report.window_seconds)} s`, '',
    ...report.warnings.map(warning => `**Warning:** ${warning}`), '',
    ...table('RED metrics', ['service', 'route', 'command_action', 'count', 'req_per_sec', 'errors', 'error_rate', 'p50_ms', 'p95_ms', 'p99_ms',
      'max_ms', 'avg_db_queries', 'max_db_queries', 'avg_resp_bytes'], report.red_metrics),
    ...table('Slowest spans', spanColumns, report.slowest_spans),
    ...table(`SQLite spans by query count (${report.sqlite.query_count} queries in metric snapshots)`, [...spanColumns, 'db.query_fingerprints_truncated'], report.sqlite.top_query_spans),
    ...table('SQLite N+1 flags', [...spanColumns, 'db.top_query'], report.sqlite.n_plus_one),
    ...table('Slow SQLite queries', [...spanColumns, 'db.statement'], report.sqlite.slow_queries),
    '## Trace waterfalls', '',
    ...report.trace_waterfalls.flatMap(trace => [`${trace.trace_id} (${cell(trace.duration_ms)} ms)`, '```text',
      ...trace.spans.map(span => `${'  '.repeat(Math.min(span.depth, 50))}${cell(span.offset_ms)} ms +${cell(span.duration_ms)} ms ${cell(span.service)}[${cell(span.pid)}] ${cell(span.name)}`), '```', '']),
    ...table(`Error logs (${report.error_logs.count})`, ['timestamp', 'level', 'service', 'msg', 'trace_id'], report.error_logs.samples),
    `Skipped lines: ${report.invalid_lines}`,
  ].join('\n');
}

async function main([path, ...args]) {
  let json = false, top = 15, trace;
  const usage = 'Usage: node scripts/telemetry-report.mjs <file.ndjson> [--json] [--top 15] [--trace TRACE_ID]';
  if (!path || path.startsWith('--')) throw new Error(usage);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') json = true;
    else if (args[i] === '--top' && /^\d+$/.test(args[i + 1]) && Number.isSafeInteger(Number(args[i + 1])) && Number(args[i + 1]) > 0) top = Number(args[++i]);
    else if (args[i] === '--trace' && /^[0-9a-f]{32}$/i.test(args[i + 1])) trace = args[++i].toLowerCase();
    else throw new Error(usage);
  }
  const report = await telemetryReport(path, { top, trace });
  process.stdout.write(`${json ? JSON.stringify(report, null, 2) : formatTelemetryReport(report)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
