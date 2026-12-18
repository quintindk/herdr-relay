import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { appendFile, chmod, link, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { RelayError } from '../src/protocol.mjs';
import { _resetTelemetryForTest, activeTraceContext, createOpencodeFetch, extractContext, extractEnvContext, initTelemetry, injectEnv, injectHeaders,
  logTelemetry, normaliseBackendRoute, recordHttpClientMetric, recordHttpServerMetric, recordOperationMetric, redactAttributes,
  shutdownTelemetry, SPAN_KIND, telemetryEnabled, withSpan, withSpanSync } from '../src/telemetry.mjs';
import { instrumentDatabase, normaliseSql } from '../src/telemetry-sqlite.mjs';
import { createNdjsonWriter } from '../src/telemetry-local.mjs';
import { KNOWN_COMMAND_ACTIONS, safeName } from '../src/telemetry-policy.mjs';
import { nativeBackendClient } from '../src/backend-client.mjs';
import { startBackend } from '../src/backend-service.mjs';
import { callDownloadStream } from '../src/client.mjs';
import { NodeJournal } from '../src/node-journal.mjs';
import { startNodeService } from '../src/node-service.mjs';
import { nativeBoard } from '../src/native-board.mjs';
import { launchOwnedV2 } from '../packages/opencode-relay/owned-runtime.mjs';
import { runEnrolmentCli } from '../packages/opencode-relay/enrolment-commands.mjs';
import { runRelayCli } from '../packages/opencode-relay/cli-bridge.mjs';
import { NativeOpenCodeV2 } from '../packages/opencode-relay/native.mjs';
import { setupTui } from '../packages/opencode-relay/tui-setup.mjs';
import { readAttachmentStatus } from '../packages/opencode-relay/attachment-status.mjs';
import { registerAttachmentSidebar } from '../packages/opencode-relay/attachment-sidebar.mjs';

const run = promisify(execFile);
const sandbox = '/tmp/opencode';
const cleanEnvironment = env => Object.fromEntries(Object.entries(env).filter(([key]) => !/^(OTEL_|RELAY_TELEMETRY|RELAY_METRIC_INTERVAL_MS|RELAY_SLOW_QUERY_MS)/.test(key)));

async function fixture(t, settings = {}) {
  const directory = await mkdtemp(join(sandbox, 'relay-telemetry-'));
  const file = join(directory, 'private', 'telemetry.ndjson');
  const original = { ...process.env };
  const cleaned = cleanEnvironment(original);
  for (const key of Object.keys(process.env)) if (!(key in cleaned)) delete process.env[key];
  Object.assign(process.env, settings);
  t.after(async () => {
    await _resetTelemetryForTest();
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
    await rm(directory, { recursive: true, force: true });
  });
  return file;
}

const recordsAt = async path => (await readFile(path, 'utf8')).trim().split('\n').map(JSON.parse);
const reportAt = async file => JSON.parse((await run(process.execPath, ['scripts/telemetry-report.mjs', file, '--json'])).stdout);
const seriesLabels = ['/v1/tasks', '/v1/agents', '/v1/nodes', '/v1/commands'].flatMap(route =>
  [...KNOWN_COMMAND_ACTIONS].map(commandAction => ({ route, commandAction })));

test('disabled telemetry passes through promises, carriers and native SQLite without importing OTel or holding handles', async t => {
  const file = await fixture(t);
  await initTelemetry({ serviceName: 'relay-cli' });
  assert.equal(telemetryEnabled(), false);
  const promise = Promise.resolve(42);
  const headers = { some: 'value' }, env = { SET: '1' };
  assert.equal(withSpan('disabled', {}, span => { assert.equal(span.isRecording(), false); return promise; }), promise);
  assert.equal(withSpanSync('disabled', {}, () => 7), 7);
  assert.equal(injectHeaders(headers), headers);
  assert.equal(injectEnv(env), env);
  assert.equal(extractContext(headers), undefined);
  assert.deepEqual(activeTraceContext(), {});
  const db = new DatabaseSync(':memory:');
  assert.equal(instrumentDatabase(db, { name: 'test' }), db);
  db.close();
  logTelemetry('error', 'Ignored');
  await shutdownTelemetry();
  await assert.rejects(stat(file), { code: 'ENOENT' });
  const { stdout, stderr } = await run(process.execPath, ['--input-type=module', '-e', `
    import { registerHooks } from 'node:module';
    import assert from 'node:assert/strict';
    registerHooks({ resolve(specifier, context, next) {
      assert.ok(!specifier.startsWith('@opentelemetry/'), specifier);
      return next(specifier, context);
    } });
    const telemetry = await import('./src/telemetry.mjs');
    const before = process.getActiveResourcesInfo().filter(r => r === 'Timeout').length;
    await telemetry.initTelemetry();
    assert.equal(telemetry.withSpan('test', {}, () => 12), 12);
    assert.equal(process.getActiveResourcesInfo().filter(r => r === 'Timeout').length, before);
  `], { env: cleanEnvironment(process.env), timeout: 5000 });
  assert.equal(stdout, '');
  assert.equal(stderr, '');
});

test('normalises route parameters, query strings and SQLite literals without leaking identifiers from requests', () => {
  const cases = new Map([
    ['/v1/tasks/task_123?token=private', '/v1/tasks/:id'],
    ['/v1/tasks/t1/attachments/a1/content', '/v1/tasks/:id/attachments/:attachmentId/content'],
    ['/v1/blobs/abc', '/v1/blobs/:sha256'], ['/v1/nodes/n1/provisioning-policy', '/v1/nodes/:id/provisioning-policy'],
    ['/v1/agents/a1/delete-preview', '/v1/agents/:id/delete-preview'], ['/v1/command-receipts/k', '/v1/command-receipts/:key'],
    ['/v1/task-attachment-receipts/k', '/v1/task-attachment-receipts/:key'],
    ['/v1/provision_requests/p1/authority', '/v1/provision_requests/:id/authority'],
    ['/v1/headless_setups/h1/authority', '/v1/headless_setups/:id/authority'], ['/v1/messages/m1', '/v1/messages/:id'],
    ['/v1/owner_messages/m1', '/v1/owner_messages/:id'], ['/v1/commands', '/v1/commands'], ['/v1/tasks', '/v1/tasks'],
    ['/v1/name-pool?token=private', '/v1/name-pool'], ['/v1/name-pool/private', '<unknown route>'],
    ['/v1/secrets?project=private', '/v1/secrets'], ['/v1/secrets/resolve', '/v1/secrets/resolve'],
    ['/v1/secrets/audit?key=private', '/v1/secrets/audit'], ['/v1/secrets/private-key', '/v1/secrets/:id'],
    ['/v1/tasks/t1/malformed-secret', '<unknown route>'], ['/v1/secret-path', '<unknown route>'],
  ]);
  for (const [input, route] of cases) assert.equal(normaliseBackendRoute('GET', input), route, input);
  assert.equal(normaliseBackendRoute('DELETE', '/v1/secrets/resolve'), '/v1/secrets/:id');
  assert.equal(normaliseBackendRoute('PUT', '/v1/secrets/policy/private-agent'), '/v1/secrets/policy/:id');
  assert.equal(safeName('PUT /v1/secrets/policy/private-agent'), 'PUT /v1/secrets/policy/:id');
  assert.equal(safeName('DELETE /v1/secrets/audit'), 'DELETE /v1/secrets/:id');
  assert.equal(normaliseSql(` SELECT /* hidden */ some_name, 'hidden''value', x'bc23', 0xF000, 4e-7, 1_000, :longSecret, ?42, "private"\n-- hide\nFROM things`),
    `SELECT some_name, '?', '?', ?, ?, ?, ?, ?, "?" FROM things`);
  assert.equal(normaliseSql("SELECT 'unclosed and secret"), "SELECT '?'");
  assert.equal(normaliseSql('SELECT ' + 'x'.repeat(400)).length, 240);
  assert.deepEqual(redactAttributes({ token: 'x', password: 'x', authorization: 'x', 'x-api-key': 'x', prompt: 'x',
    file_payload: 'x', 'CF-Access-Client-Secret': 'x', response_bytes: 20, body_bytes: 40, 'http.response.body.size': 10,
    content_length: '123', 'secret.size': 33, context: { cookie: 'x', credential: 'x', status: 'ok', note: 'Bearer abcdefgh' } }),
  { response_bytes: 20, body_bytes: 40, 'http.response.body.size': 10 });
});

test('span names only retain known Relay route templates and operation namespaces', () => {
  for (const name of ['GET /reset-password/sample-private-reset-code', 'GET /v1/reset-password/sample-private-reset-code',
    'POST /agent/sample-private-reset-code', '/reset-password/sample-private-reset-code', 'please summarise my private message',
    'external.operation', 'relay.reset/password', 'relay.SELECT']) assert.equal(safeName(name), 'relay.span.redacted', name);
  for (const [name, template] of [['GET /v1/tasks/task_123', 'GET /v1/tasks/:id'], ['POST /v1/commands', 'POST /v1/commands'],
    ['GET /v1/name-pool', 'GET /v1/name-pool'],
    ['POST /agent/status', 'POST /agent/status'], ['GET /work/task-attachment-content', 'GET /work/task-attachment-content'],
    ['POST /agent/:action', 'POST /agent/:action'], ['POST /work/:action', 'POST /work/:action'],
    ['POST /worker/:action', 'POST /worker/:action'], ['sqlite.SELECT', 'sqlite.SELECT'], ['relay.operation', 'relay.operation']]) {
    assert.equal(safeName(name), template, name);
  }
});

test('local telemetry propagates W3C context, wraps SQLite, protects data, flushes and reports', async t => {
  const file = await fixture(t, { RELAY_SLOW_QUERY_MS: '0', OTEL_SERVICE_NAME: 'custom-backend' });
  process.env.RELAY_TELEMETRY_FILE = file;
  assert.equal(telemetryEnabled(), true);
  await Promise.all([initTelemetry({ serviceName: 'relay-backend', serviceVersion: '1.2.3' }), initTelemetry({ serviceName: 'ignored' })]);
  const originalDb = new DatabaseSync(':memory:');
  const db = instrumentDatabase(originalDb, { name: 'relay-state' });
  assert.equal(db, originalDb);
  assert.ok(db instanceof DatabaseSync);
  let root, httpHeaders, envCarrier;
  const upstream = extractContext({ TraceParent: '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01', TraceState: 'vendor=opaque' });
  await withSpan('GET /v1/tasks/:id', { kind: 1, parentContext: upstream,
    attributes: { 'http.route': '/v1/tasks/:id', 'relay.command_action': 'task.update', prompt: 'PROMPT-DATA', response_bytes: 30 } }, async span => {
    root = activeTraceContext();
    assert.equal(root.trace_id, 'a'.repeat(32));
    const headers = { 'TRACEPARENT': 'previous', Some: 'value' }, env = { SET: 'preserved' };
    httpHeaders = injectHeaders(headers);
    envCarrier = injectEnv(env);
    assert.deepEqual(headers, { TRACEPARENT: 'previous', Some: 'value' });
    assert.deepEqual(env, { SET: 'preserved' });
    assert.equal(httpHeaders.traceparent, `00-${root.trace_id}-${root.span_id}-01`);
    assert.equal(envCarrier.TRACEPARENT, httpHeaders.traceparent);
    assert.equal(httpHeaders.tracestate, 'vendor=opaque');
    assert.equal(envCarrier.TRACESTATE, 'vendor=opaque');
    const fetch = new Headers({ 'Content-Type': 'application/json', traceparent: 'stale', tracestate: 'old=value' });
    const injectedFetch = injectHeaders(fetch);
    assert.ok(injectedFetch instanceof Headers);
    assert.notEqual(injectedFetch, fetch);
    assert.equal(fetch.get('traceparent'), 'stale');
    assert.equal(injectedFetch.get('Content-Type'), 'application/json');
    assert.equal(injectedFetch.get('traceparent'), httpHeaders.traceparent);
    assert.equal(injectedFetch.get('tracestate'), 'vendor=opaque');
    const tuples = [['Content-Type', 'application/json'], ['TRACEPARENT', 'old']];
    const injectedTuples = injectHeaders(tuples);
    assert.deepEqual(injectedTuples, [['Content-Type', 'application/json'], ['traceparent', httpHeaders.traceparent], ['tracestate', 'vendor=opaque']]);
    assert.equal(tuples[1][1], 'old');
    span.setAttribute('authorization', 'AUTH-DATA');
    span.addEvent('event', { message: 'MESSAGE-DATA', status: 'ok' });
    db.exec("CREATE TABLE items (name TEXT, label TEXT DEFAULT 'LITERAL-DATA')");
    await Promise.resolve();
    db.prepare('INSERT INTO items (name) VALUES ($bound)').run({ $bound: 'BIND-DATA' });
    const select = db.prepare('SELECT name FROM items WHERE name = ?');
    assert.equal(select.get('BIND-DATA').name, 'BIND-DATA');
    assert.equal(select.all('BIND-DATA').length, 1);
    assert.equal(select.get('BIND-DATA').name, 'BIND-DATA');
    await withSpan('relay.nested.scope', {}, async () => {
      await Promise.resolve();
      assert.equal(db.prepare('SELECT 42').get()['42'], 42);
    });
    recordHttpServerMetric({ method: 'GET', route: '/v1/tasks/hidden?token=KEY-DATA', commandAction: 'task.update', status: 200,
      durationMs: 10, requestBytes: 16, responseBytes: 30 });
    recordHttpServerMetric({ method: 'GET', route: '/v1/tasks/:id', commandAction: 'task.update', status: 500,
      errorCode: 'internal_error', durationMs: 20, responseBytes: 70 });
    recordHttpClientMetric({ target: 'relay-backend', method: 'GET', route: '/v1/info', status: 200, durationMs: 6 });
    recordOperationMetric({ name: 'daemon.tick', durationMs: 3, status: 'error', attributes: { 'x-api-key': 'KEY-DATA' } });
    logTelemetry('error', 'operation.failed', { 'x-api-key': 'KEY-DATA', body: 'BODY-DATA', response_bytes: 30, trace_id: 'wrong' });
    const remote = await run(process.execPath, ['--input-type=module', '-e', `
      import { initTelemetry, extractEnvContext, withSpanSync, shutdownTelemetry } from './src/telemetry.mjs';
      await initTelemetry({ serviceName: 'relay-worker' });
      withSpanSync('relay.remote.env.child', { parentContext: extractEnvContext() }, () => {});
      await shutdownTelemetry();
    `], { env: { ...process.env, ...envCarrier, OTEL_SERVICE_NAME: 'relay-worker' }, timeout: 5000 });
    assert.equal(remote.stdout + remote.stderr, '');
  });
  db.close();
  assert.deepEqual(activeTraceContext(), {});
  for (const [name, parentContext] of [['http.child', extractContext({ TraceParent: httpHeaders.traceparent })],
    ['http.fetch.child', extractContext(new Headers({ 'Content-Type': 'application/json', traceparent: httpHeaders.traceparent }))],
    ['http.tuple.child', extractContext([['Content-Type', 'application/json'], ['TraceParent', httpHeaders.traceparent]])],
    ['relay.env.child', extractEnvContext(envCarrier)]]) {
    withSpanSync(name, { parentContext }, () => {
      assert.equal(activeTraceContext().trace_id, root.trace_id);
      assert.notEqual(activeTraceContext().span_id, root.span_id);
    });
  }
  const badRequest = new RelayError('invalid_query', 'This contains BIND-DATA', 400);
  assert.throws(() => withSpanSync('http.request.invalid', { kind: 1 }, () => { throw badRequest; }), error => error === badRequest);
  await assert.rejects(withSpan('relay.unexpected', { kind: 1 }, async () => { throw new Error('This contains BIND-DATA'); }));
  await shutdownTelemetry();
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const data = await readFile(file, 'utf8');
  assert.doesNotMatch(data, /(?:AUTH|PROMPT|MESSAGE|BIND|LITERAL|BODY|KEY)-DATA|\bopaque\b/);
  const records = await recordsAt(file);
  const spans = records.filter(record => record.type === 'span');
  const server = spans.find(record => record.span_id === root.span_id);
  assert.equal(server.parent_span_id, 'b'.repeat(16));
  assert.equal(server.service, 'custom-backend');
  assert.equal(server.service_version, '1.2.3');
  assert.equal(server.pid, process.pid);
  assert.equal(server.attributes['db.query_count'], 5);
  assert.equal(server.attributes['db.max_query_repeats'], 3);
  assert.ok(server.attributes['db.duration_ms'] > 0);
  assert.equal(server.attributes['db.top_query'], 'SELECT name FROM items WHERE name = ?');
  assert.deepEqual(server.events[0].attributes, { status: 'ok' });
  const slowQueries = spans.filter(record => record.name.startsWith('sqlite.'));
  assert.equal(slowQueries.length, 6);
  assert.ok(slowQueries.every(record => record.trace_id === root.trace_id && record.attributes['db.slow']));
  assert.equal(spans.find(record => record.name === 'relay.nested.scope').attributes['db.query_count'], 1);
  for (const name of ['http.child', 'http.fetch.child', 'http.tuple.child', 'relay.env.child']) assert.equal(spans.find(record => record.name === name).parent_span_id, root.span_id);
  const expected = spans.find(record => record.name === 'http.request.invalid');
  assert.notEqual(expected.status.code, 2);
  assert.equal(expected.attributes['error.code'], 'invalid_query');
  assert.equal(expected.events[0].attributes['error.status'], 400);
  assert.equal(spans.find(record => record.name === 'relay.unexpected').status.code, 2);
  const summary = records.find(record => record.name === 'http_server');
  assert.deepEqual([summary.count, summary.errors, summary.p50, summary.p95, summary.p99, summary.max, summary.avg], [2, 1, 10, 20, 20, 20, 15]);
  assert.equal(records.find(record => record.type === 'log').trace_id, root.trace_id);

  // A torn final line is reported, not fatal. A second window is merged via
  // samples, not by averaging its independently calculated percentiles.
  await appendFile(file, `${JSON.stringify({ ...summary, count: 1, errors: 0, sample_count: 1, samples_ms: [100], max: 100,
    p50: 100, p95: 100, p99: 100, response_bytes_count: 0, response_bytes_sum: 0 })}\n{"torn":`);
  const { stdout, stderr } = await run(process.execPath, ['scripts/telemetry-report.mjs', file, '--json', '--top', '15', '--trace', root.trace_id]);
  assert.equal(stderr, '');
  const report = JSON.parse(stdout);
  const red = report.red_metrics.find(record => record.route === '/v1/tasks/:id');
  assert.deepEqual([red.count, red.errors, red.error_rate, red.p50_ms, red.p95_ms, red.p99_ms, red.max_ms,
    red.avg_db_queries, red.max_db_queries, red.avg_resp_bytes], [3, 1, 1 / 3, 20, 100, 100, 100, 5, 5, 50]);
  assert.equal(report.red_metrics.find(record => record.route === 'daemon.tick').errors, 1);
  assert.equal(report.sqlite.query_count, 6);
  assert.equal(report.sqlite.n_plus_one[0]['db.query_count'], 5);
  assert.equal(report.sqlite.slow_queries.length, 6);
  assert.equal(report.invalid_lines, 1);
  assert.equal(report.trace_waterfalls.length, 1);
  const waterfall = report.trace_waterfalls[0];
  assert.equal(waterfall.trace_id, root.trace_id);
  assert.equal(waterfall.spans.find(record => record.name === 'relay.env.child').depth, 1);
  assert.equal(waterfall.spans.find(record => record.name === 'GET /v1/tasks/:id').offset_ms, 0);
  const remote = waterfall.spans.find(record => record.name === 'relay.remote.env.child');
  assert.equal(remote.depth, 1);
  assert.equal(remote.parent_span_id, root.span_id);
  assert.equal(remote.service, 'relay-worker');
  assert.notEqual(remote.pid, process.pid);
  assert.equal(report.error_logs.samples[0].trace_id, root.trace_id);
  const markdown = await run(process.execPath, ['scripts/telemetry-report.mjs', file, '--top', '1']);
  assert.match(markdown.stdout, /## RED metrics[\s\S]*## Trace waterfalls[\s\S]*## Error logs/);
});

test('periodic collectors do not keep a process alive and stderr is limited to service streams', async () => {
  const runService = name => run(process.execPath, ['--input-type=module', '-e', `
    import { initTelemetry, logTelemetry } from './src/telemetry.mjs';
    await initTelemetry({ serviceName: ${JSON.stringify(name)} });
    logTelemetry('info', 'service.started');
  `], { env: { ...cleanEnvironment(process.env), RELAY_TELEMETRY_STDERR: '1', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:1' }, timeout: 5000 });
  const [cli, daemon] = await Promise.all([runService('relay-cli'), runService('relay-node')]);
  assert.equal(cli.stdout + cli.stderr + daemon.stdout, '');
  assert.equal(JSON.parse(daemon.stderr).msg, 'service.started');
});

test('OTLP exports Relay histograms and redacted spans but no external global metrics or prose names', async t => {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ route: req.url, header: req.headers['x-api-key'], body: JSON.parse(Buffer.concat(chunks)) });
    res.setHeader('content-type', 'application/json');
    res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const file = await fixture(t, { RELAY_TELEMETRY_STDERR: '1', OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${server.address().port}`,
    OTEL_EXPORTER_OTLP_HEADERS: 'x-api-key=TEST-HEADER' });
  const { stdout, stderr } = await run(process.execPath, ['--input-type=module', '-e', `
    import { metrics, trace } from '@opentelemetry/api';
    import { RelayError } from './src/protocol.mjs';
    import { initTelemetry, logTelemetry, recordHttpServerMetric, recordOperationMetric, shutdownTelemetry, withSpanSync } from './src/telemetry.mjs';
    await initTelemetry({ serviceName: 'relay-backend', serviceVersion: '3.0.0' });
    const fields = { instructions: 'PRIVATE-01', privateKey: 'PRIVATE-02', completion: 'PRIVATE-03', token: 'PRIVATE-04',
      password: 'PRIVATE-05', 'relay.instructions': 'PRIVATE-06', 'http.extension': 'PRIVATE-07', 'unknown.key': 'PRIVATE-08',
      'url.full': 'https://example.com/PRIVATE-09', 'error.message': 'PRIVATE-10', 'error.code': 'stale_revision' };
    metrics.getMeter('external').createCounter('c').add(1, { instructions: 'SECRET_PROMPT' });
    trace.getTracer('external').startSpan('please summarise my private message').end();
    trace.getTracer('external').startSpan('GET /reset-password/sample-private-reset-code', { attributes: {
      'http.route': '/reset-password/sample-private-reset-code', phase: 'route-probe' } }).end();
    trace.getTracer('external').startSpan('GET /v1/tasks/task_123').end();
    trace.getTracer('external').startSpan('POST /v1/commands').end();
    trace.getTracer('external').startSpan('POST /agent/status').end();
    trace.getTracer('external').startSpan('POST /worker/:action').end();
    withSpanSync('relay.test.otlp', fields, span => {
      span.setAttributes({ 'cli.freeform': 'PRIVATE-11', 'http.request.body.size': 64 });
      span.recordException(new Error('PRIVATE-12'));
      span.addEvent('ses_audit_fixture_session', {});
      recordHttpServerMetric({ method: 'GET', route: '/v1/info', durationMs: 23, status: 200, responseBytes: 512 });
      recordOperationMetric({ name: 'daemon.tick', durationMs: 12, attributes: fields });
      logTelemetry('error', 'backend.request.failed', { ...fields, error: new RelayError('stale_revision', 'PRIVATE-17', 503) });
      logTelemetry('warn', 'Private instructions PRIVATE-13', fields);
    });
    const global = trace.getTracer('sdk.fixture').startSpan('relay.global.span', { attributes: { ...fields, 'db.statement': "SELECT 'PRIVATE-14'" } });
    global.recordException(Object.assign(new Error('PRIVATE-15'), { name: 'PRIVATE-18' }));
    global.addEvent('ses_audit_fixture_session', fields);
    global.addLink({ context: global.spanContext(), attributes: fields });
    global.addLink({ context: { traceId: 'PRIVATE-19', spanId: 'PRIVATE-20' } });
    global.setStatus({ code: 2, message: 'PRIVATE-16' });
    global.end();
    await shutdownTelemetry(2000);
  `], { env: { ...process.env, RELAY_TELEMETRY_FILE: file }, timeout: 5000 });
  assert.equal(stdout, '');
  const unsafe = /ses_audit_fixture_session|sample-private-reset-code|task_123|SECRET_PROMPT|please summarise my private message|PRIVATE-\d+|instructions|privateKey|completion|\btoken\b|password|http\.extension|unknown\.key|url\.full|error\.message|exception\.stacktrace|exception\.message/;
  assert.doesNotMatch(stderr, unsafe);
  assert.doesNotMatch(await readFile(file, 'utf8'), unsafe);
  assert.doesNotMatch(JSON.stringify(requests.map(req => req.body)), unsafe);
  const logs = stderr.trim().split('\n').map(JSON.parse);
  assert.deepEqual(logs.map(log => log.event_code), ['backend.request.failed', 'telemetry.event_redacted']);
  assert.deepEqual([logs[0].error_code, logs[0].error_type, logs[0].status], ['stale_revision', 'RelayError', 503]);
  assert.ok(requests.every(req => req.header === 'TEST-HEADER'));
  const trace = requests.find(req => req.route === '/v1/traces').body;
  const spans = trace.resourceSpans[0].scopeSpans.flatMap(scope => scope.spans);
  const localSpans = (await recordsAt(file)).filter(record => record.type === 'span');
  for (const name of ['relay.test.otlp', 'relay.span.redacted', 'GET /v1/tasks/:id', 'POST /v1/commands', 'POST /agent/status', 'POST /worker/:action']) {
    assert.ok(spans.some(span => span.name === name), name);
    assert.ok(localSpans.some(span => span.name === name), name);
  }
  assert.equal(spans.find(span => span.attributes?.some(attr => attr.key === 'phase' && attr.value.stringValue === 'route-probe')).name,
    'relay.span.redacted');
  assert.equal(localSpans.find(span => span.attributes.phase === 'route-probe').name, 'relay.span.redacted');
  const global = spans.find(span => span.name === 'relay.global.span');
  for (const collection of [spans, localSpans]) for (const name of ['relay.global.span', 'relay.test.otlp']) {
    assert.deepEqual(collection.find(span => span.name === name).events.map(event => event.name), ['exception', 'event']);
  }
  assert.equal(global.attributes.find(attr => attr.key === 'db.statement').value.stringValue, "SELECT '?'");
  assert.ok(global.links[0].attributes.some(attr => attr.key === 'error.code'));
  const metrics = requests.find(req => req.route === '/v1/metrics').body.resourceMetrics[0].scopeMetrics[0].metrics;
  assert.ok(requests.filter(req => req.route === '/v1/metrics').every(req => req.body.resourceMetrics.every(resource =>
    resource.scopeMetrics.every(scope => scope.scope.name !== 'external' && scope.metrics.every(metric => metric.name !== 'c')))));
  const boundaries = name => metrics.find(metric => metric.name === name).histogram.dataPoints[0].explicitBounds;
  assert.deepEqual(boundaries('http.server.request.duration'), [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 20000, 30000]);
  assert.deepEqual(boundaries('http.server.response.body.size'), [64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 16777216]);
});

test('session pseudonyms and allowlisted error codes protect plugin telemetry across NDJSON, stderr and OTLP', async t => {
  const bodies = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    bodies.push({ route: req.url, data: JSON.parse(Buffer.concat(chunks)) });
    res.setHeader('content-type', 'application/json');
    res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const file = await fixture(t);
  const launcher = join(dirname(dirname(file)), 'refusal');
  await writeFile(launcher, `#!/bin/bash\nprintf '%s\\n' '{"code":"unrecognised-private-code","message":"private-cli-refusal"}' >&2\nexit 1\n`, { mode: 0o700 });
  const { stdout, stderr } = await run(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { trace } from '@opentelemetry/api';
    import { RelayError } from './src/protocol.mjs';
    import { initTelemetry, logTelemetry, recordHttpServerMetric, recordOperationMetric, shutdownTelemetry, withSpan } from './src/telemetry.mjs';
    import { readAttachmentStatus } from './packages/opencode-relay/attachment-status.mjs';
    import { runEnrolmentCli } from './packages/opencode-relay/enrolment-commands.mjs';
    import { renameHerdrWorkspace } from './packages/opencode-relay/herdr-session.mjs';
    import { NativeOpenCodeV2 } from './packages/opencode-relay/native.mjs';

    await initTelemetry({ serviceName: 'relay-backend' });
    const badSession = 'opaque-private-password', verifiedSession = 'ses_private_verified_session', directory = '/workspace';
    const error = Object.assign(new Error('private-dependency-message'), { code: 'unrecognised-private-code' });
    const session = { id: verifiedSession, projectID: 'project', location: { directory }, time: { created: 1 } };
    const ctx = { options: {}, location: { directory }, session: { get: async () => session } };
    const herdr = { environment: { HERDR_ENV: '1', HERDR_SOCKET_PATH: '/tmp/herdr.sock', HERDR_WORKSPACE_ID: 'w1', HERDR_TAB_ID: 't1', HERDR_PANE_ID: 'p1' },
      request: async () => ({ snapshot: { panes: [{ pane_id: 'p1', workspace_id: 'w1', tab_id: 't1', cwd: directory }],
        workspaces: [{ workspace_id: 'w1', label: 'Agent' }] } }) };
    const receipt = { agentName: 'Agent', directory };
    const native = (sessionId, createdAt = 1) => new NativeOpenCodeV2({ session: ctx.session }, { sessionId, projectId: 'project', directory, createdAt });

    await assert.rejects(readAttachmentStatus(ctx, { sessionId: badSession }), /belongs to another workspace/);
    await assert.rejects(renameHerdrWorkspace({ client: ctx }, { ...receipt, sessionId: badSession }, herdr), /Receiving chat and Herdr workspace differ/);
    await assert.rejects(native(badSession).verify(), { code: 'native_identity_mismatch' });
    await assert.rejects(native(verifiedSession, 2).verify(), { code: 'native_identity_mismatch' });
    assert.equal((await readAttachmentStatus(ctx, { sessionId: verifiedSession })).state, 'not_attached');
    assert.equal((await renameHerdrWorkspace({ client: ctx }, { ...receipt, sessionId: verifiedSession }, herdr)).state, 'already_named');
    assert.equal((await native(verifiedSession).verify()).id, verifiedSession);

    const attrs = { 'session.id': verifiedSession, 'error.code': error.code, 'error.type': error.code };
    await assert.rejects(withSpan('relay.privacy.external', { attributes: attrs }, async span => {
      span.addEvent('fixture', attrs);
      span.addLink({ context: span.spanContext(), attributes: attrs });
      recordOperationMetric({ name: 'relay.privacy.external', durationMs: 10, status: 'error', attributes: attrs });
      logTelemetry('error', 'backend.privacy_probe', { 'session.id': verifiedSession, error });
      logTelemetry('error', 'backend.privacy_type_probe', { error_code: error.code, error_type: error.code });
      throw error;
    }), thrown => thrown === error && thrown.code === 'unrecognised-private-code');
    await assert.rejects(runEnrolmentCli(['agent', 'enrolments']), { code: 'unrecognised-private-code', message: 'private-cli-refusal' });
    for (const code of [error.code, 'not_found', 'stale_revision', 'ECONNRESET']) {
      recordHttpServerMetric({ method: 'GET', route: '/v1/info', durationMs: 10, status: 500, errorCode: code });
      if (code !== error.code) {
        assert.throws(() => withSpan('relay.privacy.known', {}, () => { throw new RelayError(code, 'private-known-message', 500); }), { code });
        logTelemetry('error', 'backend.privacy_known', { error_code: code, error_type: 'TimeoutError' });
      }
    }

    const tracer = trace.getTracer('privacy-probe');
    tracer.startSpan('relay.privacy.sdk', { attributes: { 'session.id': verifiedSession, error_code: error.code, error_type: error.code } }).end();
    tracer.startSpan('relay.privacy.sid_prefix', { attributes: { 'session.id': 'sid_1234567890abcdef' } }).end();
    await shutdownTelemetry();
  `], { env: { ...process.env, RELAY_NODE: launcher, RELAY_TELEMETRY_FILE: file, RELAY_TELEMETRY_STDERR: '1',
    OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${server.address().port}` }, timeout: 5000 });
  assert.equal(stdout, '');
  const local = await readFile(file, 'utf8');
  const unsafe = /opaque-private-password|ses_private_verified_session|sid_1234567890abcdef|unrecognised-private-code|private-cli-refusal|private-dependency-message|private-known-message/;
  for (const output of [stderr, local, JSON.stringify(bodies)]) assert.doesNotMatch(output, unsafe);

  const logs = stderr.trim().split('\n').map(JSON.parse);
  const records = await recordsAt(file);
  const localSpans = records.filter(record => record.type === 'span');
  const decode = attrs => Object.fromEntries((attrs ?? []).map(attr => [attr.key, Object.values(attr.value)[0]]));
  const otlpSpans = bodies.filter(body => body.route === '/v1/traces').flatMap(({ data }) => data.resourceSpans.flatMap(resource =>
    resource.scopeSpans.flatMap(scope => scope.spans.map(span => ({ ...span, attributes: decode(span.attributes),
      events: (span.events ?? []).map(event => ({ ...event, attributes: decode(event.attributes) })) })))));
  const pseudonym = logs.find(log => log.event_code === 'backend.privacy_probe')['session.id'];
  assert.match(pseudonym, /^sid_[a-f0-9]{16}$/);
  assert.notEqual(pseudonym, redactAttributes({ 'session.id': 'ses_private_verified_session' })['session.id']);
  assert.equal(records.find(log => log.event_code === 'backend.privacy_probe')['session.id'], pseudonym);
  for (const log of [logs, records].flat().filter(entry => entry.event_code === 'backend.privacy_probe')) {
    assert.equal(log.error_code, 'unknown_error');
    assert.equal(log.error_type, 'Error');
  }
  assert.equal(logs.find(log => log.event_code === 'backend.privacy_type_probe').error_type, 'unknown_error');
  for (const spans of [localSpans, otlpSpans]) {
    for (const [name, failures] of [['attachment.read_status', 1], ['herdr.rename_workspace', 1], ['opencode.session_verify', 2]]) {
      const matches = spans.filter(span => span.name === name);
      assert.equal(matches.length, failures + 1, name);
      assert.equal(matches.filter(span => span.attributes['session.id'] === pseudonym).length, 1, name);
      assert.equal(matches.filter(span => !Object.hasOwn(span.attributes, 'session.id')).length, failures, name);
    }
    const external = spans.find(span => span.name === 'relay.privacy.external');
    assert.deepEqual(external.attributes, { 'session.id': pseudonym, 'error.type': 'unknown_error', 'error.code': 'unknown_error' });
    assert.equal(external.events.find(event => event.name === 'event').attributes['session.id'], pseudonym);
    for (const name of ['relay.privacy.external', 'tui.enrolment_cli']) {
      const span = spans.find(span => span.name === name);
      assert.equal(span.attributes['error.code'], 'unknown_error');
      assert.equal(span.events.find(event => event.name === 'exception').attributes['error.code'], 'unknown_error');
    }
    const sdk = spans.find(span => span.name === 'relay.privacy.sdk');
    assert.deepEqual(sdk.attributes, { 'session.id': pseudonym, error_code: 'unknown_error', error_type: 'unknown_error' });
    assert.match(spans.find(span => span.name === 'relay.privacy.sid_prefix').attributes['session.id'], /^sid_[a-f0-9]{16}$/);
    assert.deepEqual(new Set(spans.filter(span => span.name === 'relay.privacy.known').map(span => span.attributes['error.code'])),
      new Set(['not_found', 'stale_revision', 'ECONNRESET']));
  }
  const metrics = bodies.filter(body => body.route === '/v1/metrics').flatMap(({ data }) => data.resourceMetrics.flatMap(resource =>
    resource.scopeMetrics.flatMap(scope => scope.metrics)));
  const metricAttributes = name => metrics.filter(metric => metric.name === name).flatMap(metric => metric.histogram.dataPoints.map(point => decode(point.attributes)));
  assert.deepEqual(new Set(metricAttributes('http.server.request.duration').map(attrs => attrs['error.type'])),
    new Set(['unknown_error', 'not_found', 'stale_revision', 'ECONNRESET']));
  assert.ok(metricAttributes('relay.operation.duration').some(attrs => attrs['session.id'] === pseudonym && attrs['error.code'] === 'unknown_error'));
  const external = otlpSpans.find(span => span.name === 'relay.privacy.external');
  assert.equal(decode(external.links[0].attributes)['session.id'], pseudonym);
});

test('a rejected sidebar attachment RPC and its parent poll omit the unverified session ID', { timeout: 5000 }, async t => {
  const file = await fixture(t);
  process.env.RELAY_TELEMETRY_FILE = file;
  await initTelemetry({ serviceName: 'herdr-relay-tui' });
  const badSession = 'opaque-private-password';
  const location = { directory: '/workspace' };
  const service = { location, session: { async get({ sessionID }) {
    assert.equal(sessionID, badSession);
    throw new RelayError('not_found', 'Unknown session', 404);
  } } };
  const unavailable = Promise.withResolvers();
  const dispose = await registerAttachmentSidebar({ location, data: { on: () => () => {} }, ui: { slot: () => () => {} },
    client: { rpc: () => ({ attachment: input => readAttachmentStatus(service, input) }) } }, {
    selectedSession: () => badSession, renderAttachment() {},
    record: event => { if (event.state === 'unavailable') unavailable.resolve(event); },
  });
  try {
    assert.deepEqual(await unavailable.promise, { type: 'attachment_sidebar', sessionId: badSession, state: 'unavailable' });
  } finally { dispose(); }
  // The recorder runs inside the poll. Let the span finish before flushing.
  await new Promise(setImmediate);
  await shutdownTelemetry();
  const records = await recordsAt(file);
  const spans = ['tui.attachment_poll', 'tui.rpc.attachment', 'attachment.read_status'].map(name => {
    const matches = records.filter(record => record.type === 'span' && record.name === name);
    assert.equal(matches.length, 1, name);
    assert.equal(Object.hasOwn(matches[0].attributes, 'session.id'), false, name);
    return matches[0];
  });
  const [poll, rpc, lookup] = spans;
  assert.deepEqual([rpc.parent_span_id, lookup.parent_span_id], [poll.span_id, rpc.span_id]);
  assert.equal(lookup.attributes['error.code'], 'not_found');
  assert.deepEqual(records.filter(record => record.type === 'metric' && record.route === 'tui.attachment_poll')
    .map(({ count, errors }) => [count, errors]), [[1, 1]]);
  assert.equal(JSON.stringify(records).includes(badSession), false);
});

test('shutdown cancels hanging OTLP exports at one deadline and the child exits', async t => {
  const seen = [];
  const server = createServer((req, _res) => { seen.push(req.url); req.resume(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { initTelemetry, recordOperationMetric, shutdownTelemetry, withSpanSync } from './src/telemetry.mjs';
    await initTelemetry({ serviceName: 'relay-node' });
    withSpanSync('relay.flushed.span', {}, () => recordOperationMetric({ name: 'daemon.tick', durationMs: 10 }));
    const start = performance.now();
    console.log('ready');
    await shutdownTelemetry(300);
    console.log(JSON.stringify({ elapsed: performance.now() - start }));
  `], { env: { ...cleanEnvironment(process.env), OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${server.address().port}` }, timeout: 2000 });
  let stdout = '', stderr = '', shutdownStarted;
  child.stdout.on('data', chunk => { shutdownStarted ??= performance.now(); stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const [code, signal] = await once(child, 'close');
  const childExit = performance.now() - shutdownStarted;
  assert.deepEqual([code, signal], [0, null], stderr);
  assert.equal(stderr, '');
  const [ready, outcome] = stdout.trim().split('\n');
  assert.equal(ready, 'ready');
  const { elapsed } = JSON.parse(outcome);
  assert.ok(elapsed < 425, stdout);
  assert.ok(childExit < 580, `child exited after ${childExit.toFixed(1)} ms`);
  assert.deepEqual([...new Set(seen)].sort(), ['/v1/metrics', '/v1/traces']);
  t.diagnostic(`shutdown settled in ${elapsed.toFixed(1)} ms, child exited ${childExit.toFixed(1)} ms after starting shutdown`);
});

test('shutdownTelemetry(2000) caps shutdown at 500 ms with a periodic OTLP export already in flight', async t => {
  const seen = [];
  let child, shutdownStarted, periodicWasOpen = false;
  const server = createServer((req, res) => {
    seen.push(req.url);
    req.resume();
    if (req.url === '/v1/metrics' && shutdownStarted === undefined) {
      // Only now let the child begin shutdown. The reader started this request
      // on its own interval, and the collector has not sent a response.
      periodicWasOpen = !res.headersSent && !res.destroyed;
      shutdownStarted = performance.now();
      child.stdin.end('shutdown\n');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { once } from 'node:events';
    import { initTelemetry, recordOperationMetric, shutdownTelemetry, withSpanSync } from './src/telemetry.mjs';
    await initTelemetry({ serviceName: 'relay-node' });
    withSpanSync('relay.flushed.span', {}, () => recordOperationMetric({ name: 'daemon.tick', durationMs: 10 }));
    await once(process.stdin, 'data');
    const start = performance.now();
    await shutdownTelemetry(2000);
    console.log(JSON.stringify({ elapsed: performance.now() - start }));
  `], { env: { ...cleanEnvironment(process.env), OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${server.address().port}`,
    RELAY_METRIC_INTERVAL_MS: '500' }, timeout: 3000 });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const [code, signal] = await once(child, 'close');
  const childExit = performance.now() - shutdownStarted;
  assert.deepEqual([code, signal], [0, null], stderr);
  assert.equal(stderr, '');
  assert.equal(periodicWasOpen, true);
  assert.equal(seen[0], '/v1/metrics');
  assert.ok(seen.includes('/v1/traces'));
  const { elapsed } = JSON.parse(stdout);
  assert.ok(elapsed <= 550, `shutdown settled in ${elapsed.toFixed(1)} ms`);
  assert.ok(childExit <= 550, `child exited after ${childExit.toFixed(1)} ms`);
  t.diagnostic(`periodic export confirmed in flight, shutdown settled in ${elapsed.toFixed(1)} ms, child exited in ${childExit.toFixed(1)} ms`);
});

test('refuses unsafe telemetry destinations without modifying data or file modes', async t => {
  const unused = await fixture(t);
  const root = dirname(dirname(unused));
  const real = join(root, 'real');
  await mkdir(real, { mode: 0o700 });
  await mkdir(join(real, 'nested'), { mode: 0o700 });
  const data = 'unchanged\n';
  const shared = join(real, 'shared.ndjson'), ordinary = join(real, 'private.ndjson'), multiplyLinked = join(real, 'linked.ndjson');
  for (const file of [shared, ordinary, multiplyLinked]) await writeFile(file, data, { mode: 0o600 });
  await chmod(shared, 0o644);
  const hard = join(root, 'hard.ndjson'), soft = join(root, 'soft.ndjson'), softParent = join(root, 'via-symlink');
  await link(multiplyLinked, hard);
  await symlink(ordinary, soft);
  await symlink(real, softParent, 'dir');
  for (const path of [shared, hard, soft, join(softParent, 'private.ndjson'), join(softParent, 'nested', 'would-create.ndjson')]) {
    const writer = createNdjsonWriter(path);
    await assert.rejects(writer.append([{ msg: 'SHOULD-NOT-BE-WRITTEN' }]));
    assert.equal(writer.refused, true, path);
    assert.equal(writer.dropped, 1, path);
    process.env.RELAY_TELEMETRY_FILE = path;
    await initTelemetry({ serviceName: 'relay-cli' });
    logTelemetry('info', 'service.started');
    await shutdownTelemetry();
  }
  for (const file of [shared, ordinary, multiplyLinked]) assert.equal(await readFile(file, 'utf8'), data);
  assert.equal((await stat(shared)).mode & 0o777, 0o644);
  assert.equal((await stat(multiplyLinked)).nlink, 2);
  await assert.rejects(stat(join(real, 'nested', 'would-create.ndjson')), { code: 'ENOENT' });
});

test('instrumented DatabaseSync retains native identity and works with node:sqlite backup in a subprocess', async t => {
  const output = join(dirname(dirname(await fixture(t))), 'backup.sqlite');
  const { stdout, stderr } = await run(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { DatabaseSync, backup } from 'node:sqlite';
    import { instrumentDatabase } from './src/telemetry-sqlite.mjs';
    import { initTelemetry, shutdownTelemetry } from './src/telemetry.mjs';
    await initTelemetry();
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE items (id INTEGER); INSERT INTO items VALUES (123)');
    assert.equal(instrumentDatabase(db, { name: 'test' }), db);
    const prepare = db.prepare;
    await backup(instrumentDatabase(db, { name: 'test' }), process.argv[1]);
    assert.equal(db.prepare, prepare);
    db.close();
    const copy = new DatabaseSync(process.argv[1]);
    assert.equal(copy.prepare('SELECT id FROM items').get().id, 123);
    copy.close();
    await shutdownTelemetry();
  `, output], { env: { ...process.env, RELAY_TELEMETRY: '1' }, timeout: 5000 });
  assert.equal(stdout + stderr, '');
  assert.ok((await stat(output)).size > 0);
});

test('SQLite iterators, tagged queries and fingerprint overflow are counted exactly once', async t => {
  const file = await fixture(t, { RELAY_SLOW_QUERY_MS: '0' });
  process.env.RELAY_TELEMETRY_FILE = file;
  await initTelemetry();
  const db = instrumentDatabase(new DatabaseSync(':memory:'), { name: 'test' });
  db.exec('CREATE TABLE items (id INTEGER, name TEXT); INSERT INTO items VALUES (1, NULL), (2, NULL)');
  db.function('explode', () => { throw new Error('hidden SQLite argument'); });
  let taggedQueries = 0;
  withSpanSync('sqlite.iterator.fixture', {}, () => {
    const stmt = db.prepare('SELECT id FROM items');
    const exhaust = stmt.iterate();
    assert.deepEqual(Array.from(exhaust, item => item.id), [1, 2]);
    exhaust.return(); // Trigger another terminal operation without a second sample.
    for (const item of stmt.iterate()) { assert.equal(item.id, 1); break; }
    const returned = stmt.iterate();
    assert.equal(returned.next().value.id, 1);
    assert.equal(returned.return().done, true);
    const failed = db.prepare('SELECT explode()').iterate();
    assert.throws(() => failed.next());
    if (typeof db.createTagStore === 'function') {
      const store = db.createTagStore();
      const secret = 'TAG-BOUND-VALUE';
      assert.equal(store.run`UPDATE items SET name = ${secret} WHERE id = ${1}`.changes, 1);
      assert.equal(store.get`SELECT name FROM items WHERE id = ${1}`.name, secret);
      assert.equal(store.all`SELECT id FROM items WHERE name = ${secret}`.length, 1);
      assert.deepEqual(Array.from(store.iterate`SELECT id FROM items`, item => item.id), [1, 2]);
      for (const item of store.iterate`SELECT id FROM items`) { assert.equal(item.id, 1); break; }
      taggedQueries = 5;
    }
  });
  db.close();
  process.env.RELAY_SLOW_QUERY_MS = '10000';
  const distinct = instrumentDatabase(new DatabaseSync(':memory:'));
  withSpanSync('sqlite.fingerprint.overflow', {}, () => {
    for (let index = 0; index < 1025; index++) distinct.prepare(`SELECT 1 AS alias_${index}`).get();
  });
  distinct.close();
  await shutdownTelemetry();
  const records = await recordsAt(file);
  const parent = records.find(item => item.name === 'sqlite.iterator.fixture');
  const children = records.filter(item => item.parent_span_id === parent.span_id && item.name.startsWith('sqlite.'));
  assert.equal(parent.attributes['db.query_count'], 4 + taggedQueries);
  assert.equal(children.length, 4 + taggedQueries);
  assert.equal(children.filter(span => span.status.code === 2).length, 1);
  assert.ok(children.every(span => span.attributes['db.duration_ms'] >= 0));
  assert.doesNotMatch(JSON.stringify(records), /TAG-BOUND-VALUE|hidden SQLite argument/);
  const overflow = records.find(item => item.name === 'sqlite.fingerprint.overflow');
  assert.deepEqual([overflow.attributes['db.query_count'], overflow.attributes['db.query_fingerprints_truncated'],
    overflow.attributes['db.max_query_repeats_exact']], [1025, true, false]);
});

test('SQLite iteration measures native calls only and preserves the native throw interface', async t => {
  const file = await fixture(t, { RELAY_SLOW_QUERY_MS: '20' });
  process.env.RELAY_TELEMETRY_FILE = file;
  await initTelemetry();
  const db = new DatabaseSync(':memory:');
  const rawIter = db.prepare('SELECT 1').iterate();
  const hasNativeThrow = 'throw' in rawIter;
  const nativeThrow = typeof rawIter.throw;
  rawIter.return();
  instrumentDatabase(db);
  await withSpan('sqlite.iterator.pause', {}, async () => {
    const wrappedIter = db.prepare('SELECT 1').iterate();
    assert.equal('throw' in wrappedIter, hasNativeThrow);
    assert.equal(typeof wrappedIter.throw, nativeThrow);
    assert.equal(wrappedIter.next().value['1'], 1);
    await delay(50);
    assert.equal(wrappedIter.next().done, true);
  });
  db.close();
  await shutdownTelemetry();
  const records = await recordsAt(file);
  const span = records.find(record => record.name === 'sqlite.iterator.pause');
  assert.equal(span.attributes['db.query_count'], 1);
  assert.ok(span.duration_ms >= 45, `caller pause not exercised (${span.duration_ms} ms)`);
  const nativeMs = span.attributes['db.duration_ms'];
  assert.ok(nativeMs >= 0 && nativeMs < 15, `native time reported as ${nativeMs} ms`);
  assert.equal(records.some(record => record.type === 'span' && record.attributes['db.slow']), false);
  const metric = records.find(record => record.type === 'metric' && record.name === 'db');
  assert.equal(metric.count, 1);
  assert.equal(metric.max, nativeMs);
  t.diagnostic(`caller span ${span.duration_ms.toFixed(2)} ms, native SQLite ${nativeMs.toFixed(3)} ms, iterator.throw ${nativeThrow}`);
});

test('metric series overflow preserves observations and reports RED request rate with an explicit warning', async t => {
  const file = await fixture(t);
  process.env.RELAY_TELEMETRY_FILE = file;
  await initTelemetry({ serviceName: 'relay-node' });
  for (const labels of seriesLabels.slice(0, 256)) recordHttpServerMetric({ ...labels, durationMs: 1, status: 200 });
  for (const [commandAction, durationMs, status] of [['task.create', 80, 500], ['task.update', 100, 200], ['task.create', 60, 503]]) {
    recordHttpServerMetric({ route: '/worker/:action', commandAction, durationMs, status });
  }
  await shutdownTelemetry();
  const records = await recordsAt(file);
  assert.equal(records.length, 257);
  assert.equal(records.reduce((sum, metric) => sum + metric.count, 0), 259);
  const item = records.find(metric => metric.overflow);
  assert.deepEqual([item.route, item.count, item.errors, item.dropped_series_count, item.p50, item.p95, item.p99, item.max],
    ['__overflow__', 3, 2, 2, 80, 100, 100, 100]);
  // Anchor a deterministic five-second window across a span and metric records.
  await writeFile(file, [...records.map(item => ({ ...item, start_ms: 2000, end_ms: 6000 })),
    { type: 'span', timestamp: '1970-01-01T00:00:01.000Z', name: 'window anchor', duration_ms: 1 }].map(JSON.stringify).join('\n') + '\n');
  const { stdout } = await run(process.execPath, ['scripts/telemetry-report.mjs', file, '--json']);
  const report = JSON.parse(stdout);
  assert.equal(report.window_seconds, 5);
  const overflow = report.red_metrics.find(item => item.route === '__overflow__');
  assert.deepEqual([overflow.req_per_sec, overflow.error_rate, overflow.overflow], [0.6, 2 / 3, true]);
  assert.deepEqual(report.metric_overflow.map(item => [item.count, item.errors, item.dropped_series_count]), [[3, 2, 2]]);
  assert.match(report.warnings[0], /__overflow__/);
  const markdown = await run(process.execPath, ['scripts/telemetry-report.mjs', file]);
  assert.match(markdown.stdout, /\*\*Warning:\*\* .*__overflow__/);
  assert.match(markdown.stdout, /Observation window: 5 s/);
});

test('an overflowed HTTP span does not produce a second RED count for a metrics-backed service', async t => {
  const file = await fixture(t);
  await mkdir(dirname(file));
  const span = { type: 'span', trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16), service: 'relay-backend', kind: 1,
    name: 'GET /v1/overflow-route', attributes: { 'http.route': '/v1/overflow-route', 'db.query_count': 4 },
    duration_ms: 91, start_ms: 1000, end_ms: 1091 };
  const overflow = { type: 'metric', name: 'http_server', service: 'relay-backend', route: '__overflow__', overflow: true,
    dropped_series_count: 1, count: 1, errors: 0, p50: 91, p95: 91, p99: 91, max: 91, start_ms: 1000, end_ms: 2000 };
  await writeFile(file, [span, overflow].map(record => JSON.stringify(record)).join('\n') + '\n', { mode: 0o600 });
  const report = async () => JSON.parse((await run(process.execPath, ['scripts/telemetry-report.mjs', file, '--json'])).stdout);
  const first = await report();
  assert.equal(first.red_metrics.reduce((total, row) => total + row.count, 0), 1);
  assert.deepEqual(first.red_metrics.map(row => [row.route, row.count, row.avg_db_queries]), [['__overflow__', 1, null]]);
  assert.match(first.warnings[0], /__overflow__/);
  // A different service with zero metric rows still gets its span-only count.
  await appendFile(file, `${JSON.stringify({ ...span, service: 'relay-worker', span_id: 'c'.repeat(16) })}\n`);
  const withFallback = await report();
  assert.ok(withFallback.red_metrics.some(row => row.service === 'relay-worker' && row.source === 'span' && row.count === 1));
  assert.equal(withFallback.red_metrics.filter(row => row.service === 'relay-backend').length, 1);
});

test('HTTP overflow only covers spans from the same producer and metric window', async t => {
  const file = await fixture(t);
  await mkdir(dirname(file));
  const service = 'herdr-relay-backend';
  const span = (pid, start_ms, span_id) => ({ type: 'span', pid, service, kind: 1, name: 'GET /v1/info', trace_id: 'a'.repeat(32),
    span_id: span_id.repeat(16), duration_ms: 5, start_ms, end_ms: start_ms + 5 });
  const overflow = { type: 'metric', name: 'http_server', service, pid: 101, route: '__overflow__', count: 1, errors: 0,
    p50: 5, p95: 5, p99: 5, max: 5, start_ms: 1000, end_ms: 2000 };
  await writeFile(file, [overflow, span(101, 1500, 'b'), span(202, 1600, 'c'), span(101, 2500, 'd')].map(JSON.stringify).join('\n') + '\n',
    { mode: 0o600 });
  const { stdout } = await run(process.execPath, ['scripts/telemetry-report.mjs', file, '--json']);
  assert.deepEqual(JSON.parse(stdout).red_metrics.map(({ route, source, count }) => [route, source, count]),
    [['/v1/info', 'span', 2], ['__overflow__', 'metric', 1]]);
});

test('real backend exports cover a sampled HTTP request when its metric overflows', async t => {
  const file = await fixture(t);
  process.env.RELAY_TELEMETRY_FILE = file;
  const backend = await startBackend({ database: ':memory:' });
  t.after(() => backend.close());
  const token = backend.store.bootstrap().token;
  const seeds = seriesLabels.slice(0, 256);
  assert.equal(seeds.length, 256);
  for (const labels of seeds) recordHttpServerMetric({ ...labels, status: 200, durationMs: 1 });
  const response = await fetch(`${backend.origin}/v1/info`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  await response.json();
  await shutdownTelemetry();
  const records = await recordsAt(file);
  const span = records.find(item => item.name === 'GET /v1/info' && item.kind === 1);
  const overflow = records.find(item => item.name === 'http_server' && item.route === '__overflow__');
  assert.ok(span && overflow && span.pid === overflow.pid);
  assert.ok(Number.isSafeInteger(overflow.window_id) && overflow.window_id > 0);
  assert.equal(span.attributes['relay.metric_window_id'], overflow.window_id);
  const report = await reportAt(file);
  assert.equal(report.red_metrics.reduce((sum, row) => sum + row.count, 0), seeds.length + 1);
  assert.equal(report.red_metrics.some(row => row.route === '/v1/info'), false);
});

for (const metricRoute of ['__overflow__', '/v1/info']) test(`HTTP ${metricRoute} coverage uses completion for legacy records and window IDs when present`, async t => {
  const file = await fixture(t);
  await mkdir(dirname(file));
  const service = 'herdr-relay-backend', pid = 101;
  const metric = { type: 'metric', name: 'http_server', service, route: metricRoute, pid, start_ms: 1000, end_ms: 2000,
    count: 1, errors: 0, max: 5, p50: 5, p95: 5, p99: 5, samples_ms: [5] };
  const span = { type: 'span', service, pid, kind: 1, name: 'GET /v1/info', start_ms: 1900, end_ms: 3000, duration_ms: 1100 };
  const count = async (window, observation) => {
    await writeFile(file, [window, observation].map(JSON.stringify).join('\n') + '\n', { mode: 0o600 });
    return (await reportAt(file)).red_metrics.reduce((sum, row) => sum + row.count, 0);
  };
  assert.equal(await count(metric, span), 2, 'request completed after the earlier window');
  assert.equal(await count(metric, { ...span, end_ms: undefined }), 2, 'legacy completion is derived from start + duration');
  assert.equal(await count(metric, { ...span, end_ms: 1950, duration_ms: 50 }), 1);
  assert.equal(await count({ ...metric, window_id: 1 }, { ...span, end_ms: 1950,
    attributes: { 'relay.metric_window_id': 2 } }), 2, 'overlapping clocks cannot override a different window ID');
  assert.equal(await count({ ...metric, window_id: 1 }, { ...span,
    attributes: { 'relay.metric_window_id': 1 } }), 1, 'matching window IDs win even when wall-clock times disagree');
});

test('a real request held open across metric collection belongs only to its completion window', { timeout: 10000 }, async t => {
  const file = await fixture(t, { RELAY_METRIC_INTERVAL_MS: '100' });
  process.env.RELAY_TELEMETRY_FILE = file;
  const backend = await startBackend({ database: ':memory:' });
  t.after(() => backend.close());
  const headers = { Authorization: `Bearer ${backend.store.bootstrap().token}`, 'Content-Type': 'application/json' };
  const url = `${backend.origin}/v1/commands`;
  const payload = id => JSON.stringify({ key: id, action: 'task.create', payload: { id, title: 'Fixture' } });
  const isCommandMetric = item => item.type === 'metric' && item.name === 'http_server' && item.route === '/v1/commands';

  const requests = channel('http.server.request.start');
  let onRequest;
  const arrived = new Promise(resolve => {
    onRequest = ({ request }) => { if (request.headers['x-fixture'] === 'in-flight') resolve(); };
    requests.subscribe(onRequest);
  });
  t.after(() => requests.unsubscribe(onRequest));
  let upload;
  const slowBody = payload('slow');
  const body = new ReadableStream({ start(controller) { upload = controller; controller.enqueue(Buffer.from(slowBody.slice(0, -1))); } });
  const slow = fetch(url, { method: 'POST', headers: { ...headers, 'x-fixture': 'in-flight' }, body, duplex: 'half', signal: t.signal });
  void slow.catch(() => {}); // Observe failure even if the fast request fails first.
  await arrived;
  const fast = await fetch(url, { method: 'POST', headers, body: payload('fast'), signal: t.signal });
  assert.equal(fast.status, 200);
  await fast.json();
  let earlier;
  while (!earlier) {
    await delay(20, undefined, { signal: t.signal });
    try { earlier = (await recordsAt(file)).find(isCommandMetric); }
    catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
  }
  assert.equal(earlier.count, 1, 'periodic exporter drained while slow request still awaited its body');
  upload.enqueue(Buffer.from(slowBody.slice(-1)));
  upload.close();
  const completed = await slow;
  assert.equal(completed.status, 200);
  await completed.json();
  await shutdownTelemetry();

  const records = await recordsAt(file), metrics = records.filter(isCommandMetric);
  assert.equal(metrics.length, 2);
  const later = metrics.find(item => item.window_id > earlier.window_id);
  assert.ok(later && later.count === 1);
  const spans = records.filter(item => item.type === 'span' && item.kind === 1 && item.name === 'POST /v1/commands');
  assert.deepEqual(spans.map(span => span.attributes['relay.metric_window_id']).sort((a, b) => a - b), [earlier.window_id, later.window_id]);
  const crossed = spans.find(span => span.attributes['relay.metric_window_id'] === later.window_id);
  assert.ok(crossed.start_ms <= earlier.end_ms && crossed.end_ms > earlier.end_ms);
  const both = (await reportAt(file)).red_metrics.find(item => item.route === '/v1/commands');
  assert.deepEqual([both.source, both.count], ['metric', 2]);

  // Force an overlapping timestamp in the projected earlier row to prove
  // real exported IDs override timestamps when the later metric is unavailable.
  await writeFile(file, [...spans, { ...earlier, end_ms: crossed.end_ms }].map(JSON.stringify).join('\n') + '\n');
  const partial = (await reportAt(file)).red_metrics.find(item => item.route === '/v1/commands');
  assert.deepEqual([partial.source, partial.count], ['mixed', 2]);
});

test('real HTTP RED metrics use the overridden service resource name exactly once', async t => {
  const file = await fixture(t, { OTEL_SERVICE_NAME: 'accounting-backend' });
  process.env.RELAY_TELEMETRY_FILE = file;
  const backend = await startBackend({ database: ':memory:' });
  t.after(() => backend.close());
  const api = nativeBackendClient({ url: backend.origin, token: backend.store.bootstrap().token });
  await api('GET', '/v1/info');
  await shutdownTelemetry();
  assert.deepEqual((await reportAt(file)).red_metrics.map(({ service, route, count, source }) => [service, route, count, source]),
    [['accounting-backend', '/v1/info', 1, 'metric']]);
});

test('real rejected commands cannot export their supplied action as telemetry', async t => {
  const file = await fixture(t);
  process.env.RELAY_TELEMETRY_FILE = file;
  const backend = await startBackend({ database: ':memory:' });
  t.after(() => backend.close());
  const api = nativeBackendClient({ url: backend.origin, token: backend.store.bootstrap().token });
  const action = 'not_a_command_private_marker';
  await assert.rejects(api('POST', '/v1/commands', { key: 'k', action, payload: {} }), { code: 'unsupported_operation' });
  await api('POST', '/v1/commands', { key: 'known', action: 'task.create', payload: { id: 'task', title: 'Fixture' } });
  logTelemetry('info', 'relay.fixture', { 'relay.command.action': action, command_action: action });
  await shutdownTelemetry();
  assert.doesNotMatch(await readFile(file, 'utf8'), /not_a_command_private_marker/);
  const records = await recordsAt(file);
  assert.deepEqual(records.filter(item => item.attributes?.['relay.command_action'] === 'unknown_action').map(item => item.name).sort(),
    ['POST /v1/commands', 'POST /v1/commands', 'backend.command']);
  assert.deepEqual(records.filter(item => item.command_action === 'unknown_action' && item.type === 'metric').map(item => item.name).sort(),
    ['http_client', 'http_server']);
  assert.ok(records.some(item => item.type === 'metric' && item.command_action === 'task.create'));
  const log = records.find(item => item.type === 'log');
  assert.deepEqual([log['relay.command.action'], log.command_action], ['unknown_action', 'unknown_action']);
});

test('exact HTTP metric coverage enriches only the observations in its PID and time window', async t => {
  const file = await fixture(t);
  await mkdir(dirname(file));
  const service = 'herdr-relay-backend', route = '/v1/info';
  const metric = { type: 'metric', name: 'http_server', service, route, pid: 101, start_ms: 1000, end_ms: 2000,
    count: 1, errors: 0, max: 5, p50: 5, p95: 5, p99: 5, samples_ms: [5], response_bytes_sum: 50, response_bytes_count: 1 };
  const span = (pid, start_ms) => ({ type: 'span', service, pid, kind: 1, name: `GET ${route}`, start_ms, end_ms: start_ms + 10,
    duration_ms: 10, status: { code: 2 }, attributes: { 'http.response.body.size': 100, 'db.query_count': 2 } });
  await writeFile(file, [metric, span(101, 1500)].map(JSON.stringify).join('\n') + '\n', { mode: 0o600 });
  const first = (await reportAt(file)).red_metrics[0];
  assert.deepEqual([first.count, first.errors, first.source, first.avg_db_queries], [1, 0, 'metric', 2]);
  for (const candidate of [span(202, 3000), span(202, 1800), span(101, 3000)]) {
    await writeFile(file, [metric, span(101, 1500), candidate].map(JSON.stringify).join('\n') + '\n');
    const [row] = (await reportAt(file)).red_metrics;
    assert.deepEqual([row.count, row.errors, row.source, row.p95_ms, row.avg_resp_bytes], [2, 1, 'mixed', 10, 75]);
  }
});

test('store.query and board.load_collection retain their collection kind attributes', async t => {
  const file = await fixture(t);
  process.env.RELAY_TELEMETRY_FILE = file;
  const backend = await startBackend({ database: ':memory:' });
  t.after(() => backend.close());
  const api = nativeBackendClient({ url: backend.origin, token: backend.store.bootstrap().token });
  await nativeBoard(api).read();
  await shutdownTelemetry();
  const records = await recordsAt(file);
  assert.ok(records.some(item => item.name === 'store.query' && item.kind === 0 && item.attributes.kind === 'task'));
  assert.ok(records.some(item => item.name === 'board.load_collection' && item.kind === 0 && item.attributes.kind === 'tasks'));
});

test('aborting a paced download records a partial failed transfer on both sides of both transports', { timeout: 10000 }, async t => {
  const file = await fixture(t);
  process.env.RELAY_TELEMETRY_FILE = file;
  const backend = await startBackend({ database: ':memory:' });
  t.after(() => backend.close());
  const api = nativeBackendClient({ url: backend.origin, token: backend.store.bootstrap().token });
  const size = 256 * 1024, sha256 = 'a'.repeat(64), firstChunk = Buffer.alloc(4096, 7);
  // Do not let loopback push the entire fixture into kernel buffers before
  // abort: the stream supplies one chunk and only then waits for cancellation.
  let pushed = false;
  const source = new Readable({ read() { if (!pushed) { pushed = true; this.push(firstChunk); } } });
  t.after(() => source.destroy());
  backend.store.save('task_attachment', { id: 'attachment', taskId: 'task', state: 'active', name: 'fixture.bin', revision: 1, sha256, size });
  backend.store.blobs.openReadStream = () => ({ stream: source, size });
  const journal = new NodeJournal(':memory:', { nodeId: 'node', instanceId: backend.store.instance });
  const worker = { agentId: 'agent', socketPath: join(dirname(dirname(file)), 'node.sock'), token: 'fixture-token' };
  journal.save({ id: 'execution', state: 'observing', invocation: { messageId: 'source' },
    execution: { id: 'execution', runId: 'run', taskId: 'task', targetAgentId: worker.agentId, state: 'accepted' } });
  const node = await startNodeService({ journal, socketPath: worker.socketPath, workers: [worker], api });
  t.after(async () => { await node.close(); journal.close(); });
  // Source destruction with ERR_STREAM_PREMATURE_CLOSE is expected. Wait
  // specifically for close rather than events.once's implicit error rejection.
  const upstreamClosed = new Promise(resolve => source.once('close', resolve));
  const ipcRoute = '/work/task-attachment-content', backendRoute = '/v1/tasks/:id/attachments/:attachmentId/content';
  const { stream, size: advertised } = await callDownloadStream(worker,
    `${ipcRoute}?executionId=execution&runId=run&sourceMessageId=source&taskId=task&id=attachment`, { timeoutMs: 5000 });
  assert.equal(advertised, size);
  assert.equal(stream.readableFlowing, null, 'telemetry must not consume the stream before handoff');
  const [chunk] = await once(stream, 'data', { signal: AbortSignal.timeout(5000) });
  assert.deepEqual(chunk, firstChunk);
  const waitStarted = performance.now();
  await delay(40);
  const heldMs = performance.now() - waitStarted;
  const closed = once(stream, 'close');
  stream.destroy();
  await Promise.all([closed, upstreamClosed]);
  await node.close();
  await backend.close();
  await shutdownTelemetry();
  const records = await recordsAt(file);
  for (const route of [ipcRoute, backendRoute]) {
    for (const [kind, spanKind] of [['http_client', 2], ['http_server', 1]]) {
      const metric = records.find(item => item.type === 'metric' && item.name === kind && item.route === route);
      assert.ok(metric, `${kind} ${route}`);
      assert.deepEqual([metric.count, metric.errors, metric.response_bytes_sum], [1, 1, firstChunk.length]);
      const span = records.find(item => item.type === 'span' && item.kind === spanKind && item.attributes['http.route'] === route);
      assert.deepEqual([span.status.code, span.attributes['http.response.status_code'], span.attributes['http.response.body.size']], [2, 200, firstChunk.length]);
      assert.ok(span.duration_ms >= heldMs - 5, 'span must include the time spent transferring after headers');
    }
  }
});

test('OpenCode fetch leaves timeout policy to the caller and passes untraced options through by identity', async t => {
  await fixture(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200 }));
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const input = 'http://127.0.0.1/api/info', options = Object.freeze({ headers: { 'x-fixture': 'fixture' } });
  const direct = createOpencodeFetch(), bounded = createOpencodeFetch({ timeoutMs: 15000 });
  await direct(input, options);
  assert.equal(fetch.mock.calls.at(-1).arguments[1], options);
  await direct(input);
  assert.equal(fetch.mock.calls.at(-1).arguments[1], undefined);
  await bounded(input, options);
  assert.equal(fetch.mock.calls.at(-1).arguments[1].signal, timeout.mock.calls[0].result);
  process.env.RELAY_TELEMETRY = '1';
  await initTelemetry();
  await direct(input, options);
  assert.equal(Object.hasOwn(fetch.mock.calls.at(-1).arguments[1], 'signal'), false);
  await bounded(input, options);
  assert.equal(fetch.mock.calls.at(-1).arguments[1].signal, timeout.mock.calls[1].result);
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments[0]), [15000, 15000]);
});

for (const enabled of [false, true]) test(`owned OpenCode has no default HTTP deadline with telemetry ${enabled ? 'enabled' : 'disabled'}`, async t => {
  let handle;
  t.after(() => handle?.stop());
  const file = await fixture(t);
  if (enabled) {
    process.env.RELAY_TELEMETRY_FILE = file;
    await initTelemetry();
  }
  const root = dirname(dirname(file)), executable = join(root, 'fake-opencode'), access = join(root, 'access.ndjson');
  const password = 'fixture-owned-password';
  await writeFile(executable, `#!${process.execPath}
    const { createServer } = require('node:http');
    const { appendFileSync } = require('node:fs');
    const server = createServer((req, res) => {
      appendFileSync(${JSON.stringify(access)}, JSON.stringify(req.headers) + '\\n');
      res.setHeader('content-type', 'application/json');
      res.end(req.url === '/api/info' ? JSON.stringify({ version: '2.1.0', pid: process.pid }) : '{"data":{}}');
    });
    server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port + ' server password ${password}'));
  `, { mode: 0o700 });
  const configuration = { executable, directory: join(root, 'owned'), workspace: root, config: {}, timeoutMs: 5000 };
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const fetch = t.mock.method(globalThis, 'fetch');
  const parents = [];
  handle = await withSpan('relay.owned.launch', {}, async span => {
    parents.push(span.spanContext());
    return launchOwnedV2(configuration);
  });
  assert.ok(timeout.mock.calls[0].result instanceof AbortSignal);
  assert.equal(fetch.mock.calls[0].arguments[1].signal, timeout.mock.calls[0].result, 'launch keeps its exact readiness signal');
  await withSpan('relay.owned.reconnect', {}, async span => {
    parents.push(span.spanContext());
    const reconnected = await launchOwnedV2(configuration);
    assert.equal(reconnected.descriptor.pid, handle.descriptor.pid);
    await reconnected.client.server.info({ headers: { 'x-fixture': 'no default deadline' } });
    assert.equal(fetch.mock.calls.at(-1).arguments[1].signal, undefined);
    const controller = new AbortController();
    await reconnected.client.server.info({ headers: { 'x-fixture': 'explicit signal' }, signal: controller.signal });
    assert.equal(fetch.mock.calls.at(-1).arguments[1].signal, controller.signal);
  });
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments[0]), [5000]);
  await handle.stop();
  await shutdownTelemetry();
  const requests = await recordsAt(access);
  const spans = enabled ? (await recordsAt(file)).filter(item => item.name === 'opencode.http' && parents.some(parent => parent.spanId === item.parent_span_id)) : [];
  if (enabled) assert.equal(spans.length, 3);
  else await assert.rejects(stat(file), { code: 'ENOENT' });
  for (const [index, parent] of [parents[0], parents[1], parents[1]].entries()) {
    const headers = requests[index];
    assert.equal(headers.authorization, `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`);
    if (enabled) {
      const span = spans.find(item => headers.traceparent === `00-${parent.traceId}-${item.span_id}-01`);
      assert.ok(span && span.parent_span_id === parent.spanId && span.kind === 2);
    } else assert.equal(headers.traceparent, undefined);
  }
  assert.deepEqual(requests.slice(1, 3).map(headers => headers['x-fixture']), ['no default deadline', 'explicit signal']);
  if (enabled) assert.doesNotMatch(await readFile(file, 'utf8'), /fixture-owned-password|no default deadline|explicit signal/);
});

test('agent launch forwards the active CLI parent and password to the invoked OpenCode executable', async t => {
  const file = await fixture(t);
  const root = dirname(dirname(file)), context = join(root, 'operator.json'), executable = join(root, 'opencode');
  await writeFile(context, JSON.stringify({ token: 'fixture-token' }), { mode: 0o600 });
  await writeFile(executable, `#!${process.execPath}
    console.log(JSON.stringify({ parent: process.env.TRACEPARENT, password: process.env.OPENCODE_PASSWORD, args: process.argv.slice(2) }));
  `, { mode: 0o700 });
  const traceId = '3'.repeat(32), upstream = '4'.repeat(16);
  const fakeEnrol = `export const enrolInteractive = () => {}, attachInteractive = () => {}, listEnrolments = () => {}, activeAgentPages = () => {}, configureInteractiveNode = () => {};
    export const launchInteractive = () => ({ configFile: '/unused', sessionId: 'fixture-session', nativeUrl: 'http://127.0.0.1:3211' });
    export const nativeConnection = () => ({ url: 'http://127.0.0.1:3211', password: 'fixture-launch-password' });`;
  const fakeProcess = `import { execFileSync as real } from 'node:child_process';
    export const execFileSync = (file, args, options) => {
      if (args[0]?.endsWith('/install-native-node.mjs')) return;
      return real(file, args, options);
    };`;
  const data = text => 'data:text/javascript;base64,' + Buffer.from(text).toString('base64');
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', `
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      if (context.parentURL?.endsWith('/src/native-cli.mjs')) {
        if (specifier === './native-enrol.mjs') return { url: ${JSON.stringify(data(fakeEnrol))}, shortCircuit: true };
        if (specifier === 'node:child_process') return { url: ${JSON.stringify(data(fakeProcess))}, shortCircuit: true };
      }
      return next(specifier, context);
    } });
    const { main } = await import('./src/cli.mjs');
    const { shutdownTelemetry } = await import('./src/telemetry.mjs');
    try { await main(['native', 'agent', 'launch', '--context', ${JSON.stringify(context)}, '--directory', ${JSON.stringify(root)}]); }
    finally { await shutdownTelemetry(); }
  `], { env: { ...process.env, RELAY_TELEMETRY_FILE: file, TRACEPARENT: `00-${traceId}-${upstream}-01`, PATH: `${root}:${process.env.PATH}` }, timeout: 5000 });
  const launched = JSON.parse(stdout);
  const cli = (await recordsAt(file)).find(item => item.name === 'cli.command');
  assert.deepEqual([cli.trace_id, cli.parent_span_id], [traceId, upstream]);
  assert.deepEqual(launched, { parent: `00-${traceId}-${cli.span_id}-01`, password: 'fixture-launch-password',
    args: [root, '--server', 'http://127.0.0.1:3211', '--session', 'fixture-session'] });
});

test('actual CLI, Unix IPC, backend HTTP and SQLite share one W3C trace without changing responses', async t => {
  const file = await fixture(t);
  const traceId = '1'.repeat(32), upstreamSpanId = '2'.repeat(16), taskId = 'task-trace-private-id';
  const traceparent = `00-${traceId}-${upstreamSpanId}-01`;
  const socketPath = join(dirname(dirname(file)), 'node.sock'), context = join(dirname(socketPath), 'worker.json');
  const worker = { socketPath, token: 'worker-trace-private-token', agentId: 'trace-agent', sessionId: 'trace-session', bindingId: 'trace-binding', bindingRevision: 1 };
  await writeFile(context, JSON.stringify(worker), { mode: 0o600 });

  // Separate exporters/resources mirror the production process boundaries.
  const backendSource = `
    import { channel } from 'node:diagnostics_channel';
    import { startBackend } from './src/backend-service.mjs';
    import { shutdownTelemetry } from './src/telemetry.mjs';
    const backend = await startBackend({ database: ':memory:' });
    const token = backend.store.bootstrap().token;
    backend.store.save('task', { id: ${JSON.stringify(taskId)}, title: 'Trace fixture', revision: 1 });
    channel('http.server.request.start').subscribe(({ request }) => {
      process.send({ traceparent: request.headers.traceparent ?? null });
    });
    process.once('disconnect', async () => { await backend.close(); await shutdownTelemetry(); });
    process.send({ origin: backend.origin, token, instanceId: backend.store.instance });
  `;
  async function invoke(enabled) {
    if (enabled) Object.assign(process.env, { RELAY_TELEMETRY_FILE: file, RELAY_SLOW_QUERY_MS: '0' });
    const env = { ...process.env };
    const child = spawn(process.execPath, ['--input-type=module', '-e', backendSource], { env, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const exited = once(child, 'exit');
    const backendParents = [], nodeParents = [];
    child.on('message', message => { if (Object.hasOwn(message, 'traceparent')) backendParents.push(message.traceparent); });
    const requests = channel('http.server.request.start');
    const observeNode = ({ request }) => { if (request.url === '/agent/native-api') nodeParents.push(request.headers.traceparent ?? null); };
    requests.subscribe(observeNode);
    let journal, node;
    let output;
    try {
      const [{ origin, token, instanceId }] = await once(child, 'message', { signal: AbortSignal.timeout(10000) });
      journal = new NodeJournal(':memory:', { nodeId: 'trace-node', instanceId });
      journal.db.prepare('INSERT INTO settings VALUES (?,?)').run(`receiver:${worker.agentId}`,
        JSON.stringify({ state: 'active', bindingId: worker.bindingId, generation: worker.bindingRevision }));
      node = await startNodeService({ journal, socketPath, workers: [worker], api: nativeBackendClient({ url: origin, token }) });
      output = await run(process.execPath, ['src/cli.mjs', 'native', 'task', 'inspect', taskId, '--context', context],
        { env: { ...env, TRACEPARENT: traceparent, RELAY_CLI_READ_ONLY: '1' }, timeout: 10000 });
    } finally {
      requests.unsubscribe(observeNode);
      if (child.connected) child.disconnect();
      await node?.close();
      journal?.close();
      await shutdownTelemetry();
      assert.deepEqual(await exited, [0, null]);
    }
    return { ...output, backendParents, nodeParents };
  }

  const disabled = await invoke(false);
  assert.deepEqual([disabled.nodeParents, disabled.backendParents], [[null], [null]]);
  await assert.rejects(stat(file), { code: 'ENOENT' });
  const enabled = await invoke(true);
  assert.equal(enabled.stdout, disabled.stdout);
  assert.equal(JSON.parse(enabled.stdout).id, taskId);
  const records = await recordsAt(file), spans = records.filter(item => item.type === 'span' && item.trace_id === traceId);
  const find = (service, name, kind) => {
    const matches = spans.filter(span => span.service === `herdr-relay-${service}` && span.name === name && span.kind === kind);
    assert.equal(matches.length, 1, `${service}: ${name} (${kind}) in ${spans.map(span => `${span.service}:${span.name}:${span.kind}`)}`);
    return matches[0];
  };
  const cli = find('cli', 'cli.command', 0);
  const ipcClient = find('cli', 'POST /agent/native-api', 2), ipc = find('node', 'POST /agent/native-api', 1);
  const httpClient = find('node', 'GET /v1/tasks/:id', 2), http = find('backend', 'GET /v1/tasks/:id', 1);
  assert.deepEqual([cli.parent_span_id, ipcClient.parent_span_id, ipc.parent_span_id, httpClient.parent_span_id, http.parent_span_id],
    [upstreamSpanId, cli.span_id, ipcClient.span_id, ipc.span_id, httpClient.span_id]);
  assert.deepEqual(enabled.nodeParents, [`00-${traceId}-${ipcClient.span_id}-01`]);
  assert.deepEqual(enabled.backendParents, [`00-${traceId}-${httpClient.span_id}-01`]);
  assert.ok(spans.some(span => span.name === 'sqlite.SELECT' && span.attributes['db.name'] === 'backend' && span.parent_span_id === http.span_id));
  assert.ok(spans.some(span => span.name === 'sqlite.SELECT' && span.attributes['db.name'] === 'node' && span.parent_span_id === ipc.span_id));
  for (const [service, route] of [['herdr-relay-backend', '/v1/tasks/:id'], ['herdr-relay-node', '/agent/native-api']]) {
    const metric = records.find(item => item.type === 'metric' && item.name === 'http_server' && item.service === service && item.route === route);
    assert.ok(metric);
    assert.deepEqual([metric.count, metric.errors, metric.response_bytes_sum], [1, 0, Buffer.byteLength(JSON.stringify(JSON.parse(enabled.stdout)))]);
    assert.ok(Number.isInteger(metric.pid) && metric.start_ms <= metric.end_ms);
  }
  assert.equal(records.some(record => JSON.stringify(record).includes(taskId)), false);
  assert.equal(spans.some(span => span.name === 'relay.span.redacted'), false);
});

test('OpenCode CLI launchers preserve output and link plugin, CLI, backend and SQLite spans', { timeout: 20000 }, async t => {
  const file = await fixture(t);
  const directory = dirname(dirname(file));
  const context = join(directory, 'owner.json'), config = join(directory, 'node.json');
  const capture = join(directory, 'traceparent.txt'), interpreter = join(directory, 'node-launcher');
  const privateArg = 'opaque-private-model-argument';
  await writeFile(config, JSON.stringify({ identityVersion: 2, stateDirectory: directory, nodeId: 'plugin-trace-node' }), { mode: 0o600 });
  await writeFile(interpreter, '#!/bin/bash\nprintf "%s|%s\\n" "${TRACEPARENT-}" "${TRACESTATE-}" > "$RELAY_TEST_CAPTURE"\nexec "$RELAY_TEST_NODE" "$@"\n', { mode: 0o700 });
  for (const key of Object.keys(process.env)) if (/^trace(?:parent|state)$/i.test(key)) delete process.env[key];
  Object.assign(process.env, { RELAY_NODE: interpreter, RELAY_TEST_CAPTURE: capture, RELAY_TEST_NODE: process.execPath,
    RELAY_CLI_READ_ONLY: '', RELAY_CLI_EXECUTION_ID: '' });
  const backendSource = `
    import { startBackend } from './src/backend-service.mjs';
    import { shutdownTelemetry } from './src/telemetry.mjs';
    const backend = await startBackend({ database: ':memory:' });
    const { token } = backend.store.bootstrap();
    backend.store.save('task', { id: 'plugin-trace-task', title: 'Trace fixture', revision: 1 });
    process.once('disconnect', async () => { await backend.close(); await shutdownTelemetry(); });
    process.send({ url: backend.origin, token });
  `;
  async function invoke(enabled) {
    if (enabled) Object.assign(process.env, { RELAY_TELEMETRY_FILE: file, RELAY_SLOW_QUERY_MS: '0' });
    const child = spawn(process.execPath, ['--input-type=module', '-e', backendSource], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const exited = once(child, 'exit');
    let dispose;
    try {
      const [owner] = await once(child, 'message', { signal: AbortSignal.timeout(10000) });
      await writeFile(context, JSON.stringify(owner), { mode: 0o600 });
      const rpc = { events: { on: () => () => {} } };
      dispose = await setupTui({ options: {}, location: { directory }, client: { rpc: () => rpc },
        ui: { router: { current: () => ({ type: 'home' }) } }, keymap: { layer() {} } });
      const otel = enabled && await import('@opentelemetry/api');
      const inTrace = (id, fn) => enabled ? otel.context.with(extractContext({ traceparent: `00-${id.repeat(32)}-${'3'.repeat(16)}-01`,
        tracestate: 'relayvendor=opaque' }), fn) : fn();
      const enrolment = await inTrace('1', () => runEnrolmentCli(['agent', 'enrolments', '--config', config, '--context', context]));
      const [enrolmentParent, enrolmentState] = (await readFile(capture, 'utf8')).trim().split('|');
      let bridgeParent, bridgeState;
      const bridge = await inTrace('2', () => runRelayCli({ args: ['native', 'task', 'inspect', 'plugin-trace-task'], directory,
        operatorContextFile: context, sessionId: 'plugin-trace-session' }, {
        run(command, argv, options) {
          const { env } = options;
          bridgeParent = env.TRACEPARENT;
          bridgeState = env.TRACESTATE;
          assert.deepEqual([env.RELAY_CONTEXT, env.RELAY_NATIVE_CONTEXT, env.OPENCODE_SESSION_ID, env.RELAY_CLI_READ_ONLY],
            ['', context, 'plugin-trace-session', '']);
          return run(command, argv, options);
        },
      }));
      assert.equal(bridge.exitCode, 0);
      if (enabled) {
        const rejected = await runRelayCli({ args: ['native', privateArg], directory, operatorContextFile: context });
        assert.notEqual(rejected.exitCode, 0);
      }
      return { enrolment, enrolmentParent, enrolmentState, bridge, bridgeParent, bridgeState };
    } finally {
      dispose?.();
      if (child.connected) child.disconnect();
      await shutdownTelemetry();
      assert.deepEqual(await exited, [0, null]);
    }
  }

  const disabled = await invoke(false);
  assert.deepEqual([disabled.enrolmentParent, disabled.enrolmentState, disabled.bridgeParent, disabled.bridgeState], ['', '', undefined, undefined]);
  await assert.rejects(stat(file), { code: 'ENOENT' });
  // Each backend has its own instance identity; use a fresh matching local registry.
  await rm(join(directory, 'node.sqlite'));
  const enabled = await invoke(true);
  assert.deepEqual([enabled.enrolmentState, enabled.bridgeState], ['relayvendor=opaque', 'relayvendor=opaque']);
  assert.deepEqual(enabled.enrolment, disabled.enrolment);
  assert.deepEqual(enabled.bridge, disabled.bridge);
  assert.equal(JSON.parse(enabled.bridge.stdout).id, 'plugin-trace-task');
  const records = await recordsAt(file), spans = records.filter(record => record.type === 'span');
  assert.equal(JSON.stringify(records).includes(privateArg), false);
  const refused = spans.find(span => span.name === 'relay.cli_bridge' && span.attributes['cli.action'] === 'other');
  assert.equal(refused.status.code, 2);
  const counts = route => records.filter(record => record.type === 'metric' && record.route === route)
    .reduce(([count, errors], record) => [count + record.count, errors + record.errors], [0, 0]);
  assert.deepEqual(counts('relay.cli_bridge'), [2, 1]);
  assert.deepEqual(counts('tui.enrolment_cli'), [1, 0]);

  for (const [pluginName, carrier, route] of [['tui.enrolment_cli', enabled.enrolmentParent, 'GET /v1/info'],
    ['relay.cli_bridge', enabled.bridgeParent, 'GET /v1/tasks/:id']]) {
    const plugin = spans.find(span => span.name === pluginName && span.attributes['cli.action'] !== 'other');
    assert.equal(plugin.service, 'herdr-relay-tui');
    assert.equal(plugin.kind, SPAN_KIND.CLIENT);
    assert.equal(carrier, `00-${plugin.trace_id}-${plugin.span_id}-01`);
    const trace = spans.filter(span => span.trace_id === plugin.trace_id);
    const cli = trace.find(span => span.name === 'cli.command');
    const client = trace.find(span => span.name === route && span.kind === SPAN_KIND.CLIENT);
    const backend = trace.find(span => span.name === route && span.kind === SPAN_KIND.SERVER);
    const db = trace.find(span => span.name === 'sqlite.SELECT' && span.pid === backend.pid);
    assert.deepEqual([cli.parent_span_id, backend.parent_span_id], [plugin.span_id, client.span_id]);
    assert.equal(new Set([plugin.pid, cli.pid, backend.pid]).size, 3);
    const parents = new Map(trace.map(span => [span.span_id, span.parent_span_id]));
    const ancestors = span => {
      const ids = [];
      for (let parent = span.parent_span_id; parents.has(parent) && ids.length < trace.length; parent = parents.get(parent)) ids.push(parent);
      return ids;
    };
    assert.ok(ancestors(client).includes(cli.span_id));
    assert.ok(ancestors(db).includes(backend.span_id));
    const { stdout, stderr } = await run(process.execPath, ['scripts/telemetry-report.mjs', file, '--json', '--trace', plugin.trace_id]);
    assert.equal(stderr, '');
    const report = JSON.parse(stdout);
    assert.equal(report.invalid_lines, 0);
    assert.equal(report.trace_waterfalls.length, 1);
    const waterfall = report.trace_waterfalls[0];
    assert.equal(waterfall.trace_id, plugin.trace_id);
    const reported = new Map(waterfall.spans.map(span => [span.span_id, span]));
    assert.equal(reported.size, trace.length);
    for (const span of [plugin, cli, client, backend, db]) {
      const row = reported.get(span.span_id);
      assert.deepEqual([row.pid, row.depth], [span.pid, ancestors(span).length]);
    }
  }
});

test('OpenCode snapshot reports pagination counts without retaining messages or prompts', async t => {
  const file = await fixture(t);
  process.env.RELAY_TELEMETRY_FILE = file;
  await initTelemetry({ serviceName: 'herdr-relay-server-plugin' });
  const identity = { sessionId: 'snapshot-session', projectId: 'snapshot-project', directory: '/workspace', createdAt: 1 };
  const session = { id: identity.sessionId, projectID: identity.projectId, location: { directory: identity.directory }, time: { created: identity.createdAt } };
  const secretPrompt = 'private-snapshot-prompt', secretOutput = 'private-snapshot-output';
  const first = { id: 'first', type: 'user', text: secretPrompt };
  const second = { id: 'second', type: 'assistant', content: [{ type: 'text', text: secretOutput }] };
  const native = new NativeOpenCodeV2({ session: { get: async () => session, active: async () => ({}), inbox: { list: async () => [] },
    prompt: async input => { assert.equal(input.text, secretPrompt); return 'queued'; } },
    message: { list: async ({ cursor }) => cursor ? { data: [second], cursor: {} } : { data: [first], cursor: { next: 'next' } } } }, identity);
  assert.deepEqual(await native.snapshot(), { messages: [first, second], truncated: false, inbox: [], idle: true });
  assert.equal(await native.send({ messageId: 'third', prompt: secretPrompt }), 'queued');
  await shutdownTelemetry();
  const records = await recordsAt(file), snapshot = records.find(span => span.name === 'opencode.session_snapshot');
  assert.deepEqual([snapshot.kind, snapshot.attributes], [SPAN_KIND.CLIENT, { page_count: 2, item_count: 2 }]);
  const verifies = records.filter(span => span.name === 'opencode.session_verify' && span.parent_span_id === snapshot.span_id);
  assert.equal(verifies.length, 2);
  const pseudonym = redactAttributes({ 'session.id': identity.sessionId })['session.id'];
  assert.match(pseudonym, /^sid_[a-f0-9]{16}$/);
  assert.ok(verifies.every(span => span.trace_id === snapshot.trace_id && span.attributes['session.id'] === pseudonym));
  assert.ok(records.some(span => span.name === 'opencode.session_prompt'));
  for (const secret of [secretPrompt, secretOutput]) assert.equal(JSON.stringify(records).includes(secret), false);
});

test('unrelated SQLite and operation metrics do not suppress HTTP span RED fallback', async t => {
  const file = await fixture(t);
  await mkdir(dirname(file));
  const service = 'relay-backend';
  const span = { type: 'span', trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16), service, kind: 1,
    name: 'GET /v1/info', attributes: { 'db.query_count': 4 }, duration_ms: 3, start_ms: 1000, end_ms: 1003 };
  const db = { type: 'metric', name: 'db', service, route: 'SELECT', count: 1, errors: 0, start_ms: 1000, end_ms: 2000 };
  await writeFile(file, `${JSON.stringify(span)}\n${JSON.stringify(db)}\n`, { mode: 0o600 });
  const report = async () => JSON.parse((await run(process.execPath, ['scripts/telemetry-report.mjs', file, '--json'])).stdout);
  const first = await report();
  assert.deepEqual(first.red_metrics.map(row => [row.route, row.count, row.source]), [['/v1/info', 1, 'span']]);
  assert.equal(first.sqlite.query_count, 1);
  assert.deepEqual(first.warnings, []);
  // Neither operation overflow nor HTTP metrics for a different route account for this request.
  const other = { ...db, name: 'operation', route: '__overflow__', count: 2, overflow: true };
  const http = { ...db, name: 'relay.http.server.duration', route: '/v1/events', count: 3, p50: 4, p95: 5, p99: 6, max: 6 };
  await appendFile(file, `${JSON.stringify(other)}\n${JSON.stringify(http)}\n`);
  assert.deepEqual((await report()).red_metrics.find(row => row.route === '/v1/info').source, 'span');
  await appendFile(file, `${JSON.stringify({ ...http, route: '/v1/info' })}\n`);
  const exact = (await report()).red_metrics.filter(row => row.route === '/v1/info');
  assert.deepEqual(exact.map(row => [row.count, row.source, row.avg_db_queries, row.max_db_queries]), [[3, 'metric', 4, 4]]);
});

test('parent-based sampling honours upstream sampled and unsampled decisions', async t => {
  const file = await fixture(t, { OTEL_TRACES_SAMPLER_ARG: '0' });
  process.env.RELAY_TELEMETRY_FILE = file;
  await initTelemetry();
  const context = flags => extractContext(new Headers({ traceparent: `00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-${flags}` }));
  withSpanSync('relay.remote.sampled', { parentContext: context('01') }, span => assert.equal(span.isRecording(), true));
  await shutdownTelemetry();
  process.env.OTEL_TRACES_SAMPLER_ARG = '1';
  await initTelemetry();
  withSpanSync('relay.remote.unsampled', { parentContext: context('00') }, span => assert.equal(span.isRecording(), false));
  await shutdownTelemetry();
  assert.deepEqual((await recordsAt(file)).map(record => [record.name, record.parent_span_id]), [['relay.remote.sampled', 'bbbbbbbbbbbbbbbb']]);
});

test('keeps exact metric totals when trace sampling is off and bounds retained samples', async t => {
  const file = await fixture(t, { OTEL_TRACES_SAMPLER_ARG: '0' });
  process.env.RELAY_TELEMETRY_FILE = file;
  await initTelemetry({ serviceName: 'relay-node' });
  withSpanSync('unsampled', {}, span => assert.equal(span.isRecording(), false));
  for (let i = 1; i <= 4200; i++) recordOperationMetric({ name: 'daemon.tick', durationMs: i, status: i % 2 === 0 ? 'error' : 'ok' });
  await shutdownTelemetry();
  const records = await recordsAt(file);
  assert.equal(records.length, 1);
  const [metric] = records;
  assert.equal(metric.type, 'metric');
  assert.deepEqual([metric.count, metric.errors, metric.sample_count, metric.max, metric.avg], [4200, 2100, 4096, 4200, 2100.5]);
  const { stdout } = await run(process.execPath, ['scripts/telemetry-report.mjs', file, '--json']);
  assert.equal(JSON.parse(stdout).red_metrics[0].sampled_percentiles, true);
});
