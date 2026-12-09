#!/usr/bin/env node
// Run against generated, disposable state only. No configured services are adopted.
import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as httpServer, request as httpRequest } from 'node:http';
import { createServer as unixServer } from 'node:net';
import { cpus, release } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { OpenCode } from '@opencode/client';
import { registerEnrolmentCommands, runEnrolmentCli } from '../packages/opencode-relay/enrolment-commands.mjs';
import { readAttachmentStatus } from '../packages/opencode-relay/attachment-status.mjs';
import { renameHerdrWorkspace, requestHerdr } from '../packages/opencode-relay/herdr-session.mjs';
import { NativeOpenCodeV2, checkV2Version, observeV2 } from '../packages/opencode-relay/native.mjs';
import { nativeBackendClient } from '../src/backend-client.mjs';
import { startBackend } from '../src/backend-service.mjs';
import { BackendStore } from '../src/backend-store.mjs';
import { call } from '../src/client.mjs';
import { nativeBoard } from '../src/native-board.mjs';
import { attachInteractive, enrolInteractive, listEnrolments } from '../src/native-enrol.mjs';
import { NativeReceivers, receiverRefresh } from '../src/native-receivers.mjs';
import { nativeWorkerApi } from '../src/native-worker-api.mjs';
import { bootstrapNode } from '../src/node-bootstrap.mjs';
import { bindingAvailability, nodeHeartbeatPayload } from '../src/node-discovery.mjs';
import { nodeHeartbeat } from '../src/node-heartbeat.mjs';
import { tickNode } from '../src/node-execution.mjs';
import { NodeJournal } from '../src/node-journal.mjs';
import { startNodeService } from '../src/node-service.mjs';
import { digest } from '../src/protocol.mjs';
import { attachTaskFile, downloadTaskAttachment } from '../src/task-attachments-cli.mjs';
import { createOpencodeFetch, injectEnv, shutdownTelemetry, withSpan } from '../src/telemetry.mjs';
import { percentile } from '../src/telemetry-local.mjs';
import { telemetryReport } from './telemetry-report.mjs';

const scratch = '/tmp/opencode';
const script = fileURLToPath(import.meta.url);
const cliPath = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const exec = promisify(execFile);
const nodeId = 'baseline-node';
const secondNode = 'baseline-node-remote';
const stamp = '2025-11-01T10:00:00.000Z';
const model = { providerID: 'fixture', id: 'fixture' };
const nativePassword = 'local-benchmark-only';
const json = JSON.stringify;
const entity = (id, fields, revision = 1) => ({ id, revision, createdAt: stamp, updatedAt: stamp, ...fields });
const identifier = (prefix, index) => `${prefix}-${String(index).padStart(6, '0')}`;
const sizes = { realistic: {
  tasks: 450, executions: 1250, occurrences: 1200, comments: 900, references: 335, messages: 116, agents: 50, schedules: 10,
  notifications: 100, ownerMessages: 50, questions: 15, grantRequests: 10, grantDecisions: 7, provisionRequests: 11,
  enrolments: 30, bindings: 120, attachments: 140, work: 1000, localOccurrences: 983, executionHistory: 998,
  outbox: 2400, cached: 1400, notices: 105,
}, small: {
  tasks: 24, executions: 35, occurrences: 16, comments: 20, references: 12, messages: 5, agents: 6, schedules: 2,
  notifications: 4, ownerMessages: 4, questions: 2, grantRequests: 2, grantDecisions: 1, provisionRequests: 2,
  enrolments: 4, bindings: 8, attachments: 10, work: 24, localOccurrences: 12, executionHistory: 20,
  outbox: 40, cached: 40, notices: 8,
} };
sizes.empty = Object.fromEntries(Object.keys(sizes.realistic).map(kind => [kind, 0]));

const usage = 'Usage: node scripts/benchmark-baseline.mjs [--scale empty|small|realistic] [--history-rows N] [--wan-rtt-ms N (realistic only)] [--output /tmp/opencode/baseline-report.json] [--telemetry /tmp/opencode/baseline-telemetry.ndjson] [--concurrency]';
function parse(args) {
  const options = { scale: 'realistic', output: join(scratch, 'baseline-report.json'), telemetry: join(scratch, 'baseline-telemetry.ndjson'), concurrency: false };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--concurrency') { options.concurrency = true; continue; }
    if (!['--scale', '--history-rows', '--wan-rtt-ms', '--output', '--telemetry'].includes(flag) || !args[i + 1] || args[i + 1].startsWith('--')) throw Error(usage);
    options[flag.slice(2)] = args[++i];
  }
  assert.ok(Object.hasOwn(sizes, options.scale), usage);
  const rows = options['history-rows'] ?? ({ empty: '0', small: '1000', realistic: '100000' })[options.scale];
  assert.ok(/^\d+$/.test(rows) && Number.isSafeInteger(+rows) && (options.scale !== 'empty' || (+rows === 0 && !options.concurrency)), usage);
  options.historyRows = +rows;
  delete options['history-rows'];
  const rtt = options['wan-rtt-ms'];
  assert.ok(rtt === undefined || options.scale === 'realistic' && /^\d+$/.test(rtt) && Number.isSafeInteger(+rtt) && +rtt > 0 && +rtt < 15000, usage);
  options.wanRttMs = +(rtt ?? 0);
  delete options['wan-rtt-ms'];
  for (const [key, extension] of [['output', '.json'], ['telemetry', '.ndjson']]) {
    options[key] = resolve(options[key]);
    assert.ok(dirname(options[key]) === scratch && basename(options[key]).endsWith(extension), usage);
  }
  return options;
}

function isolatedEnvironment(root, telemetry, bin) {
  const env = {
    PATH: `${bin}:/usr/bin:/bin`, HOME: join(root, 'home'), USER: 'relay-baseline', LOGNAME: 'relay-baseline', TMPDIR: join(root, 'tmp'),
    XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'),
    XDG_CACHE_HOME: join(root, 'cache'), XDG_RUNTIME_DIR: join(root, 'run'),
    RELAY_NODE: process.execPath, RELAY_TELEMETRY_FILE: telemetry, RELAY_SLOW_QUERY_MS: '5', OTEL_TRACES_SAMPLER_ARG: '1',
  };
  for (const key of ['HOME', 'TMPDIR', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR']) mkdirSync(env[key]);
  // The CLI may fall back to the installer if the readiness probe fails. Even then
  // there is no inherited session bus and no systemctl can reach the real user.
  writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\necho "Benchmark forbids systemctl" >&2\nexit 126\n', { mode: 0o700 });
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, env);
  process.chdir(root);
}

function seedBackend(dbPath, count, historyRows, workspace, identityFor) {
  const store = new BackendStore(dbPath);
  try {
    const owner = store.authenticate(store.bootstrap().token);
    const credentials = bootstrapNode(store, owner, { id: nodeId, key: 'baseline-bootstrap', name: 'Baseline node', mode: 'localUser', maxAgents: 100 });
    const node = store.authenticate(credentials.nodeToken);
    const machine = { hostname: 'baseline-host', platform: process.platform };
    if (count.agents) {
      store.command(node, { key: 'machine-seed', action: 'node.heartbeat', payload: { id: nodeId, machine } });
      bootstrapNode(store, owner, { key: 'remote-node', id: secondNode, name: 'Baseline remote node', mode: 'localUser' });
    }
    const rows = {};
    const add = (kind, n, make) => { rows[kind] = Array.from({ length: n }, (_, i) => make(identifier(kind, i), i)); };
    add('task', count.tasks, (id, i) => entity(id, { title: `Benchmark task ${i}`, description: 'Synthetic workspace task. '.repeat(12),
      status: i < 3 ? 'in_progress' : ['todo', 'done', 'backlog'][i % 3], priority: 'medium', labels: ['benchmark'], dependencies: [], parentId: null, responsibleUserId: 'owner' }));
    add('agent', count.agents, (id, i) => entity(id, { nodeId: i < count.enrolments ? nodeId : secondNode,
      name: `Benchmark agent ${i}`, mode: 'interactive', directory: workspace, capabilities: [], availability: i < 3 ? 'busy' : 'available',
      ...(i < count.enrolments && { standingGrant: true, bindingRevision: count.bindings / count.enrolments,
        bindingId: identifier('binding', count.bindings - count.enrolments + i), conversationId: identityFor(count.bindings - count.enrolments + i).sessionId }) }, 2));
    add('execution', count.executions, (id, i) => {
      const local = i < count.work, agent = rows.agent[i < 3 ? i : local ? i % count.enrolments : count.enrolments + i % (count.agents - count.enrolments)];
      return entity(id, { taskId: rows.task[i % count.tasks].id, taskRevision: 1, targetAgentId: agent.id, targetNodeId: agent.nodeId,
        targetConversationId: agent.conversationId ?? null, bindingId: agent.bindingId, runId: identifier('run', i),
        instructions: 'Inspect the fixture task and record a bounded result. '.repeat(4), state: i < 3 ? 'accepted' : 'completed',
        reviewPolicy: 'none', responsibleUserId: 'owner', cancellationRequested: false,
        ...(i >= 3 && { result: { candidate: identifier('candidate', i), summary: 'Synthetic completed result. '.repeat(8), sequence: i } }) }, 3);
    });
    add('schedule', count.schedules, (id, i) => entity(id, { appliedRevision: 1, definition: { nodeId, targetAgentId: rows.agent[i % count.enrolments].id,
      cron: '17 7 * * 1-5', timezone: 'Africa/Johannesburg', instructions: 'Inspect the fixture', enabled: true, reviewPolicy: 'none' } }));
    add('occurrence', count.occurrences, (id, i) => {
      const schedule = rows.schedule[i % count.schedules];
      return entity(id, { scheduleId: schedule.id, nodeId, state: 'completed', definitionRevision: 1, definition: schedule.definition,
        intendedAt: new Date(Date.parse(stamp) - i * 86400000).toISOString(), summary: 'Synthetic completed scheduled check.', candidate: id, evidence: id });
    });
    const taskId = i => rows.task[i % count.tasks].id;
    const sender = i => ({ agentId: rows.agent[i % count.agents].id, nodeId: rows.agent[i % count.agents].nodeId, name: rows.agent[i % count.agents].name });
    add('comment', count.comments, (id, i) => entity(id, { taskId: taskId(i), author: { type: 'user', id: 'owner' }, body: 'Synthetic task discussion. '.repeat(12) }));
    add('reference', count.references, (id, i) => entity(id, { taskId: taskId(i), reference: { namespace: 'fixture', externalId: id } }));
    add('notification', count.notifications, (id, i) => entity(id, { nodeId, userId: 'owner', kind: 'reminder', state: i % 8 ? 'acknowledged' : 'pending', message: 'Synthetic reminder' }));
    add('owner_message', count.ownerMessages, (id, i) => entity(id, { userId: 'owner', state: i % 4 ? 'read' : 'unread', subject: 'Fixture status', body: 'Synthetic owner Inbox entry', sender: sender(i) }));
    add('message', count.messages, (id, i) => entity(id, { state: 'delivered', body: 'Synthetic peer message', sender: sender(i), recipient: sender(i + 1), replyPolicy: 'none' }));
    add('question', count.questions, (id, i) => entity(id, { taskId: taskId(i), executionId: rows.execution[i].id, status: 'closed', blocking: false, addressedTo: { type: 'user', id: 'owner' }, prompt: 'Synthetic clarification' }));
    add('grant_request', count.grantRequests, (id, i) => entity(id, { state: 'rejected', kind: 'interactive', requesterAgentId: rows.agent[i].id, requesterNodeId: nodeId }));
    add('grant_decision', count.grantDecisions, (id, i) => entity(id, { requestId: rows.grant_request[i].id, grantKind: 'interactive', outcome: 'rejected',
      reason: 'Synthetic settled decision', decidedBy: { userId: 'owner' }, decidedAt: stamp }));
    add('provision_request', count.provisionRequests, (id, i) => entity(id, { state: 'cancelled', nodeId, directory: workspace, requesterAgentId: rows.agent[i].id }));

    const events = store.db.prepare('INSERT INTO changes(id,at,data) VALUES (?,?,?)');
    const receipts = store.db.prepare('INSERT INTO receipts VALUES (?,?,?,?)');
    const agents = rows.agent, schedule = rows.schedule;
    const historyEvent = i => {
      const kind = ['task', 'comment', 'execution', 'occurrence'][i % 4];
      const base = rows[kind][Math.floor(i / 4) % rows[kind].length];
      const data = { ...base, revision: 1 + Math.floor(i / (4 * rows[kind].length)) };
      return { id: identifier('change', i), type: { task: 'task.update', comment: 'comment.create', execution: 'execution.settle', occurrence: 'schedule.publish' }[kind],
        entityId: data.id, revision: data.revision, at: stamp, actor: { type: 'user', id: 'owner' }, data };
    };
    store.transaction(() => {
      for (const [kind, entities] of Object.entries(rows)) rows[kind] = entities.map(value => store.save(kind, value));
      for (let i = 0; i < historyRows; i++) {
        const event = historyEvent(i);
        events.run(event.id, stamp, json(event));
        receipts.run(i % 3 ? 'user:owner' : `node:${nodeId}`, event.id, digest(event.id), json(event.data));
      }
      // Installations at the back of history deliberately expose the unindexed
      // scheduleRevision walk. Present the exact placement alongside results.
      for (const value of schedule) {
        const id = `install-${value.id}`;
        events.run(id, stamp, json({ id, type: 'schedule.install', entityId: value.id, revision: value.revision, at: stamp, data: value }));
      }
    });
    rows.node = store.all('node');
    const tableCounts = Object.fromEntries(['entities', 'changes', 'receipts'].map(table => [table, store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n]));
    return { rows, agents, credentials, machine, instanceId: store.instance, highWater: store.highWaterSeq(), tableCounts, historyEvent };
  } finally { store.close(); }
}

function seedJournal(journal, count, historyRows, seed, workspace, nativeUrl, authFile, identityFor, invocations) {
  const receivers = new NativeReceivers(journal);
  const db = journal.db;
  const insert = table => db.prepare(`INSERT INTO ${table} VALUES (${({ inbox: '?,?', outbox: '?,?,?,?', work: '?,?,?', schedules: '?,?', occurrences: '?,?,?,?',
    notices: '?,?,?', execution_history: '?,?', cached_entities: '?,?,?', settings: '?,?' })[table]})`);
  const { rows } = seed;
  journal.transaction(() => {
    const settings = insert('settings');
    const bindingRows = [];
    for (let i = 0; i < count.bindings; i++) {
      const agent = rows.agent[i % count.enrolments];
      const binding = { id: identifier('binding', i), agentId: agent.id, name: agent.name, mode: 'interactive', harness: 'opencode-v2',
        reserved: true, workerTransport: 'tools', url: nativeUrl, authFile, identity: identityFor(i), receiverGeneration: 1 + Math.floor(i / count.enrolments) };
      bindingRows.push(binding);
      settings.run(`native-binding:${binding.id}`, json(binding));
    }
    for (let i = 0; i < count.enrolments; i++) {
      const agent = rows.agent[i];
      settings.run(`enrolment:${agent.id}`, json({ id: agent.id, directory: workspace, name: agent.name, transport: 'tools', autoAttach: true, scheduleManagement: true }));
      settings.run(`receiver:${agent.id}`, json({ state: 'active', bindingId: agent.bindingId, generation: agent.bindingRevision }));
    }
    for (let i = 0; i < count.attachments; i++) {
      const key = identifier('historical-attachment', i), binding = bindingRows[i % count.bindings];
      const expectedGeneration = binding.receiverGeneration - 1;
      settings.run(`attachment:${key}`, json({ key, expectedGeneration, state: i < count.bindings ? 'recorded' : 'existing', binding,
        digest: digest({ agentId: binding.agentId, identity: binding.identity, url: nativeUrl, authFile, expectedGeneration }) }));
    }
    settings.run('cursor', jsonCursor(seed.instanceId, seed.highWater));
    const inbox = insert('inbox'), outbox = insert('outbox'), work = insert('work'), archive = insert('execution_history'), cache = insert('cached_entities');
    for (let i = 0; i < historyRows; i++) {
      const event = seed.historyEvent(i);
      inbox.run(event.id, json(event));
    }
    for (let i = 0; i < count.outbox; i++) {
      const key = identifier('outbox', i), task = rows.task[i % count.tasks];
      const command = { key, action: 'task.update', payload: { id: task.id, expectedRevision: 1, changes: { description: task.description } } };
      outbox.run(key, digest(command), 'recorded', json({ command, state: 'recorded', receipt: task }));
    }
    const works = rows.execution.slice(0, count.work).map((execution, i) => {
      const invocation = i < 3 ? invocations.get(execution.targetConversationId).invocation : undefined;
      const value = { id: execution.id, state: invocation ? 'observing' : 'settled', execution,
        bindingId: execution.bindingId, nativeConversationId: execution.targetConversationId, invocation };
      work.run(value.id, value.state, json(value));
      return value;
    });
    for (let i = 0; i < count.executionHistory; i++) archive.run(identifier('archive', i), json(works[i % works.length]));
    for (const [kind, value] of Object.entries(rows).filter(([kind]) => ['task', 'comment', 'agent', 'node'].includes(kind))
      .flatMap(([kind, values]) => values.map(value => [kind, value])).slice(0, count.cached)) cache.run(kind, value.id, json({ entity: value, fetchedAt: stamp }));
    const schedules = insert('schedules'), occurrences = insert('occurrences'), notices = insert('notices');
    for (const value of rows.schedule) schedules.run(value.id, json({ id: value.id, definition: { ...value.definition, revision: value.revision } }));
    for (const value of rows.occurrence.slice(0, count.localOccurrences)) occurrences.run(value.id, value.scheduleId, value.state, json(value));
    for (let i = 0; i < count.notices; i++) {
      const id = identifier('notice', i);
      notices.run(id, 'settled', json({ id, kind: 'message', state: 'settled', agentId: rows.agent[i % count.enrolments].id }));
    }
  });
  assert.equal(receivers.list('enrolment').length, count.enrolments);
  return Object.fromEntries(['inbox', 'outbox', 'work', 'schedules', 'occurrences', 'notices', 'execution_history', 'cached_entities', 'settings']
    .map(table => [table, db.prepare(`SELECT count(*) n FROM ${table}`).get().n]));
}

function jsonCursor(instance, after) { return Buffer.from(json({ instance, after })).toString('base64url'); }

async function listen(server, ...args) { const ready = once(server, 'listening'); server.listen(...args); await ready; }
const closeServer = server => new Promise((done, reject) => { server.close(error => error ? reject(error) : done()); server.closeAllConnections?.(); });

// Delay one full RTT per request, without touching backend execution or tracing.
// Keep the proxy on the same path for both local and delayed samples.
function wanProxy(origin, rttMs) {
  const target = new URL(origin);
  let enabled = false, active = 0, calls = 0, maxConcurrent = 0, errors = 0;
  const server = httpServer(async (req, res) => {
    if (enabled) {
      calls++;
      maxConcurrent = Math.max(maxConcurrent, ++active);
      res.once('close', () => active--);
      await delay(rttMs);
      if (res.destroyed) return;
    }
    const upstream = httpRequest(target, { method: req.method, path: req.url, headers: req.headers }, response => {
      res.writeHead(response.statusCode, response.headers);
      response.on('error', error => res.destroy(error));
      response.pipe(res);
    });
    upstream.on('error', () => { errors++; res.writeHead(502).end(); });
    res.once('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  return { server, async measure(fn) {
    assert.equal(active, 0, 'Overlapping WAN samples');
    calls = maxConcurrent = errors = 0;
    enabled = true;
    try { return { value: await fn(), proxy: { calls, maxConcurrent, errors } }; }
    finally { enabled = false; }
  } };
}

function nativeStub(sessions, invocations, countRequest) {
  const read = async req => { let body = ''; for await (const part of req) body += part; return JSON.parse(body); };
  const messages = Array.from({ length: 50 }, (_, i) => i % 2 === 0
    ? { id: identifier('msg_fixture', i), type: 'user', text: 'Synthetic conversation input. '.repeat(14), time: { created: i + 1 } }
    : { id: identifier('msg_fixture', i), type: 'assistant', content: [{ type: 'text', text: 'Synthetic assistant response. '.repeat(22) }], time: { created: i + 1, completed: i + 2 }, model });
  const server = httpServer(async (req, res) => {
    const answer = (status, data) => {
      const body = json(data);
      countRequest(status, Buffer.byteLength(body));
      res.writeHead(status, { 'content-type': 'application/json' }).end(body);
    };
    try {
      const path = new URL(req.url, 'http://127.0.0.1').pathname;
      if (req.headers.authorization !== `Basic ${Buffer.from(`opencode:${nativePassword}`).toString('base64')}`) return answer(401, { message: 'Fixture auth required' });
      if (path === '/api/info') return answer(200, { version: '2.5.0', pid: process.pid });
      if (path === '/api/session/active') return answer(200, { data: Object.fromEntries([...invocations.keys()].map(id => [id, 'running'])) });
      if (path === '/api/session' && req.method === 'POST') {
        const input = await read(req);
        const session = { ...input, projectID: 'project_fixture', time: { created: sessions.size + 1 } };
        sessions.set(session.id, session);
        return answer(200, { data: session });
      }
      const [, id, resource] = /^\/api\/session\/([^/]+)(?:\/(inbox|message|prompt))?$/.exec(path) ?? [];
      const session = sessions.get(id);
      if (session && !resource) return answer(200, { data: session });
      if (session && resource === 'inbox') return answer(200, { data: [] });
      if (session && resource === 'message') return answer(200, { data: [...messages, ...(invocations.get(id)?.messages ?? [])], cursor: { next: null } });
      if (session && resource === 'prompt' && req.method === 'POST') {
        const input = await read(req);
        invocations.set(id, { messages: [{ id: input.id, type: 'user', text: input.text, metadata: input.metadata, time: { created: 1000 } }] });
        return answer(200, { data: { id: input.id } });
      }
      answer(404, { message: 'Unknown fixture route or session' });
    } catch (error) { answer(500, { message: error.message }); }
  });
  return { server, priorIds: messages.map(message => message.id) };
}

function herdrStub(workspace, countRequest) {
  let label = 'Benchmark', selected;
  const server = unixServer(socket => {
    let input = '';
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.on('data', chunk => {
      input += chunk;
      if (!input.includes('\n')) return;
      const { id, method, params } = JSON.parse(input.split('\n')[0]);
      let result;
      if (method === 'workspace.rename') { label = params.label; result = {}; }
      if (method === 'pane.report_agent_session') { selected = params.agent_session_id; result = {}; }
      if (method === 'session.snapshot') result = { snapshot: { panes: [{ pane_id: 'pane', workspace_id: 'workspace', tab_id: 'tab', cwd: workspace }],
        workspaces: [{ workspace_id: 'workspace', label }], agents: selected ? [{ pane_id: 'pane', agent: 'opencode', agent_session: { kind: 'id', value: selected } }] : [] } };
      const body = `${json({ id, ...(result ? { result } : { error: { message: 'Unknown Herdr fixture method' } }) })}\n`;
      countRequest(result ? 200 : 404, Buffer.byteLength(body));
      socket.end(body);
    });
  });
  return server;
}

// Standalone backend process gives traces separate service/PID attribution and
// prevents the driver's CPU time from running in the backend request event loop.
async function backendChild(dbPath) {
  const root = process.cwd();
  assert.ok(process.send && dirname(root) === scratch && basename(root).startsWith('relay-baseline-') &&
    process.env.HOME === join(root, 'home') && dbPath === join(root, 'backend.sqlite') && realpathSync(dbPath) === dbPath);
  const backend = await startBackend({ database: dbPath });
  let closing;
  const close = () => closing ??= (async () => {
    try { await backend.close(); } finally { await shutdownTelemetry(); if (process.connected) process.disconnect(); }
  })();
  process.on('message', message => { if (message === 'close') void close(); });
  process.on('disconnect', close);
  process.on('SIGTERM', close);
  process.send({ origin: backend.origin });
}

const summary = values => {
  const ordered = [...values].sort((a, b) => a - b);
  return { count: ordered.length, p50: percentile(ordered, 0.5), p95: percentile(ordered, 0.95), p99: percentile(ordered, 0.99), max: ordered.at(-1) ?? null };
};
const sum = values => values.reduce((total, value) => total + value, 0);

async function collectWorkflows(telemetry, workloads) {
  const samples = new Map(Object.entries(workloads).flatMap(([name, runs]) => runs.map(sample => [sample.traceId, { name, sample }])));
  const collections = new Map(), routes = new Map(), traces = new Map();
  for await (const line of createInterface({ input: createReadStream(telemetry), crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line);
    if (entry.type !== 'span' || !samples.has(entry.trace_id)) continue;
    const { name, sample } = samples.get(entry.trace_id), a = entry.attributes ?? {};
    if (!traces.has(entry.trace_id)) traces.set(entry.trace_id, []);
    traces.get(entry.trace_id).push(entry);
    if (entry.kind === 1 && a['http.route']) {
      const route = a['http.route'], transport = route.startsWith('/v1/') ? 'backend' : 'nodeSock';
      const status = a['http.response.status_code'], failed = status >= 400 || entry.status?.code === 2;
      sample[`${transport}Requests`]++;
      sample[`${transport}Bytes`] += a['http.response.body.size'] ?? 0;
      if (failed) sample.httpErrors++;
      if (!routes.has(name)) routes.set(name, new Map());
      const workloadRoutes = routes.get(name), action = a['relay.command_action'];
      const key = json([entry.name, action]);
      if (!workloadRoutes.has(key)) workloadRoutes.set(key, { service: entry.service, route, method: a['http.request.method'], action, errors: 0,
        durations: [], bytes: [], requestBytes: [], queries: [], repeats: [], statuses: {} });
      const routeStats = workloadRoutes.get(key);
      routeStats.durations.push(entry.duration_ms);
      routeStats.bytes.push(a['http.response.body.size'] ?? 0);
      routeStats.requestBytes.push(a['http.request.body.size'] ?? 0);
      routeStats.statuses[status ?? 'unknown'] = (routeStats.statuses[status ?? 'unknown'] ?? 0) + 1;
      routeStats.errors += Number(failed);
      if (sample.board) {
        const value = sample.collections[route] ??= { count: 0, bytes: 0, serviceMs: 0, maxRequestMs: 0 };
        value.count++;
        value.bytes += a['http.response.body.size'] ?? 0;
        value.serviceMs += entry.duration_ms;
        value.maxRequestMs = Math.max(value.maxRequestMs, entry.duration_ms);
      }
    }
    if (sample.board && entry.name === 'board.load_collection' && a.kind) {
      const route = `/v1/${a.kind}`;
      if (!collections.has(route)) collections.set(route, []);
      collections.get(route).push(entry.duration_ms);
    }
  }
  // The instrumentation counts statements on their nearest span. Roll the
  // exclusive counts up to the closest server request, stopping at a nested
  // backend server so the node proxy does not take credit for upstream SQL.
  for (const [traceId, spans] of traces) {
    const { name, sample } = samples.get(traceId), byId = new Map(spans.map(span => [span.span_id, span]));
    const serverSql = new Map(spans.filter(span => span.kind === 1 && span.attributes?.['http.route']).map(span => [span.span_id, { count: 0, repeats: 0 }]));
    sample.dbQueries = sum(spans.map(span => span.attributes?.['db.query_count'] ?? 0));
    sample.dbMaxQueryRepeats = Math.max(0, ...spans.map(span => span.attributes?.['db.max_query_repeats'] ?? 0));
    sample.slowSqlSpans = spans.filter(span => span.attributes?.['db.slow'] === true).length;
    for (const span of spans) {
      const count = span.attributes?.['db.query_count'] ?? 0;
      if (!count) continue;
      let ancestor = span;
      while (ancestor && !serverSql.has(ancestor.span_id)) ancestor = byId.get(ancestor.parent_span_id);
      if (!ancestor) continue;
      const group = serverSql.get(ancestor.span_id);
      group.count += count;
      group.repeats = Math.max(group.repeats, span.attributes['db.max_query_repeats'] ?? 0);
    }
    for (const [id, sql] of serverSql) {
      const span = byId.get(id), key = json([span.name, span.attributes['relay.command_action']]);
      const routeStats = routes.get(name).get(key);
      routeStats.queries.push(sql.count);
      routeStats.repeats.push(sql.repeats);
    }
  }
  const counters = ['backendRequests', 'backendBytes', 'nodeSockRequests', 'nodeSockBytes', 'opencodeRequests', 'opencodeBytes', 'herdrRequests', 'herdrBytes', 'httpErrors', 'stubErrors', 'subprocesses'];
  const results = Object.fromEntries(Object.entries(workloads).map(([name, runs]) => [name, {
    latencyMs: summary(runs.map(run => run.ms)),
    totals: Object.fromEntries(counters.map(key => [key, sum(runs.map(run => run[key]))])),
    perIteration: Object.fromEntries(counters.map(key => [key, summary(runs.map(run => run[key]))])),
    slowestTraceId: runs.reduce((max, sample) => sample.ms > max.ms ? sample : max).traceId,
    sqlite: { queries: summary(runs.map(run => run.dbQueries)), slowSpans: sum(runs.map(run => run.slowSqlSpans)),
      maxQueryRepeats: Math.max(...runs.map(run => run.dbMaxQueryRepeats)), nPlusOneFlaggedIterations: runs.filter(run => run.dbMaxQueryRepeats >= 3).length },
    routes: [...(routes.get(name)?.values() ?? [])].map(({ durations, bytes, requestBytes, queries, repeats, ...route }) => ({ ...route,
      latencyMs: summary(durations), responseBytes: summary(bytes), requestBytes: summary(requestBytes), dbQueries: summary(queries),
      dbMaxQueryRepeats: Math.max(...repeats), nPlusOneFlags: repeats.filter(n => n >= 3).length, errorRate: route.errors / durations.length,
    })).sort((left, right) => right.latencyMs.p95 - left.latencyMs.p95),
    samples: runs,
  }]));
  const board = workloads['board.read'];
  results['board.read'].slowestCollections = [...collections.entries()].map(([route, durations]) => ({ route, latencyMs: summary(durations),
    requests: sum(board.map(run => run.collections[route]?.count ?? 0)), responseBytes: sum(board.map(run => run.collections[route]?.bytes ?? 0)) }))
    .sort((left, right) => right.latencyMs.p95 - left.latencyMs.p95);
  return results;
}

async function run(options) {
  const started = performance.now();
  mkdirSync(scratch, { recursive: true });
  assert.equal(realpathSync(scratch), scratch, 'Scratch directory must not be a symlink');
  process.umask(0o077);
  const root = mkdtempSync(join(scratch, 'relay-baseline-'));
  const telemetry = join(root, 'telemetry.ndjson'), dbPath = join(root, 'backend.sqlite'), directory = join(root, 'workspace');
  const state = join(root, 'node'), bin = join(root, 'bin'), nodeDb = join(state, 'node.sqlite'), configFile = join(state, 'node.json');
  const contextFile = join(root, 'operator.json'), socketPath = join(state, 'node.sock'), herdrSocket = join(root, 'herdr.sock');
  const authFile = join(state, 'opencode-auth.json'), serviceRegistration = join(root, 'opencode-service.json');
  const empty = options.scale === 'empty';
  const count = sizes[options.scale], fast = options.scale === 'realistic' ? 20 : 10, flow = 5, coldCli = 10;
  const observing = Math.min(3, count.work);
  const sessions = new Map(), invocations = new Map(), workers = [], workerFiles = {}, workloads = {};
  const stats = { opencodeRequests: 0, opencodeBytes: 0, herdrRequests: 0, herdrBytes: 0, stubErrors: 0, subprocesses: 0 };
  const requestCounter = transport => (status, bytes) => {
    stats[`${transport}Requests`]++;
    stats[`${transport}Bytes`] += bytes;
    if (status >= 400) stats.stubErrors++;
  };
  let child, childExited, service, journal, journalIdentity, stub, herdr, proxy, abort;
  const interrupt = signal => { abort = signal; };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  const checkAbort = () => { if (abort) throw Error(`Interrupted by ${abort}`); };
  const repeat = async (name, n, invoke, setup, inspect) => {
    process.stderr.write(`${name} × ${n}\n`);
    assert.ok(!workloads[name], `Duplicate benchmark workflow: ${name}`);
    const samples = workloads[name] = [];
    for (let i = 0; i < n; i++) {
      checkAbort();
      const input = await setup?.(i);
      const before = { ...stats };
      let traceId;
      const t0 = performance.now();
      let result;
      try {
        result = await withSpan(`relay.benchmark.${name}`, {}, span => {
          traceId = span.spanContext().traceId;
          return invoke(i, input);
        });
      } catch (error) { throw Error(`${name} iteration ${i + 1}: ${error.message}`, { cause: error }); }
      const ms = performance.now() - t0;
      const board = name === 'board.read';
      const sample = { ms, traceId, backendRequests: 0, backendBytes: 0, nodeSockRequests: 0, nodeSockBytes: 0, httpErrors: 0,
        ...Object.fromEntries(Object.keys(stats).map(key => [key, stats[key] - before[key]])), ...(board && { board, collections: {} }) };
      samples.push(sample);
      await inspect?.(result, i, input, sample);
    }
  };
  const stopBackend = async () => {
    if (!child) return;
    if (child.connected) child.send('close');
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    try {
      const [code, signal] = await childExited;
      assert.ok(code === 0 && !signal, `Backend fixture exited with ${code ?? signal}`);
    } finally { clearTimeout(timer); child = null; }
  };
  const identityFor = i => ({ sessionId: identifier('ses_fixture', i), projectId: 'project_fixture', directory, createdAt: i + 1 });
  const addSession = i => {
    const identity = identityFor(i);
    sessions.set(identity.sessionId, { id: identity.sessionId, projectID: identity.projectId, location: { directory }, time: { created: identity.createdAt }, model });
    return identity.sessionId;
  };
  try {
    for (const path of [directory, state, bin]) mkdirSync(path);
    isolatedEnvironment(root, telemetry, bin);
    stub = nativeStub(sessions, invocations, requestCounter('opencode'));
    herdr = herdrStub(directory, requestCounter('herdr'));
    await Promise.all([listen(stub.server, 0, '127.0.0.1'), listen(herdr, herdrSocket)]);
    const nativeUrl = `http://127.0.0.1:${stub.server.address().port}`;
    writeFileSync(authFile, json({ password: nativePassword }));
    writeFileSync(serviceRegistration, json({ id: 'baseline-stub', url: nativeUrl, pid: process.pid, version: '2.5.0', password: nativePassword }));
    Object.assign(process.env, { HERDR_ENV: '1', HERDR_SOCKET_PATH: herdrSocket, HERDR_PANE_ID: 'pane', HERDR_WORKSPACE_ID: 'workspace', HERDR_TAB_ID: 'tab' });
    for (let i = 0; i < count.bindings; i++) addSession(i);
    for (let i = 0; i < observing; i++) {
      const sessionId = identityFor(count.bindings - count.enrolments + i).sessionId;
      const invocation = { messageId: identifier('msg_invocation', i), prompt: 'Synthetic in-progress benchmark assignment.', interactive: true, priorMessageIds: stub.priorIds };
      invocations.set(sessionId, { invocation, messages: [{ id: invocation.messageId, type: 'user', text: invocation.prompt,
        metadata: { herdrRelayInvocation: invocation.messageId }, time: { created: 1000 } }] });
    }
    const seedStarted = performance.now();
    const seed = seedBackend(dbPath, count, options.historyRows, directory, identityFor);
    const { rows, agents, instanceId } = seed;
    journalIdentity = { nodeId, instanceId };
    journal = new NodeJournal(nodeDb, journalIdentity);
    const nodeTableCounts = seedJournal(journal, count, options.historyRows, seed, directory, nativeUrl, authFile, identityFor, invocations);
    const seedMs = performance.now() - seedStarted;
    checkAbort();
    child = fork(script, ['--isolated-backend-child', dbPath], { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    childExited = once(child, 'exit');
    const backendOrigin = await Promise.race([once(child, 'message').then(([message]) => message.origin),
      childExited.then(([code, signal]) => { throw Error(`Backend failed to start: ${code ?? signal}`); })]);
    assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(backendOrigin));
    let origin = backendOrigin;
    if (options.wanRttMs) {
      proxy = wanProxy(backendOrigin, options.wanRttMs);
      await listen(proxy.server, 0, '127.0.0.1');
      origin = `http://127.0.0.1:${proxy.server.address().port}`;
    }
    const repeatWan = (name, n, invoke, setup, inspect) => repeat(name, n, (i, input) => proxy.measure(() => invoke(i, input)), setup,
      async ({ value, proxy: counts }, i, input, sample) => {
        assert.equal(counts.errors, 0, `${name} proxy errors`);
        sample.wan = counts;
        await inspect(value, i, input, counts);
      });
    const operator = { url: origin, token: seed.credentials.operatorToken };
    const api = nativeBackendClient(operator), nodeApi = nativeBackendClient({ url: origin, token: seed.credentials.nodeToken });
    writeFileSync(contextFile, json({ ...operator, nodeId, instanceId, scope: seed.credentials.operatorCredential.scope }));
    writeFileSync(configFile, json({ identityVersion: 2, nodeId, stateDirectory: state, backend: { url: origin, token: seed.credentials.nodeToken }, bindings: [] }));
    const receivers = new NativeReceivers(journal), bindingCache = new Map();
    const makeNativeClient = (url, password) => OpenCode.make({ baseUrl: url,
      headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` }, fetch: createOpencodeFetch({ timeoutMs: 15000 }) });
    const loadBinding = entry => withSpan('node.benchmark_load_binding', {}, async () => {
      const { password } = JSON.parse(readFileSync(entry.authFile, 'utf8'));
      const client = makeNativeClient(entry.url, password);
      checkV2Version((await client.server.info()).version);
      const native = new NativeOpenCodeV2(client, entry.identity);
      // This fixture verifies historical sessions too. The real daemon does
      // not require saved historical receiver generations to be unarchived.
      await native.verify();
      return { ...entry, interactive: true, native, observe: observeV2 };
    });
    const makeRefresh = (cache, current) => receiverRefresh({ receivers, bindings: current, historicalBindings: cache,
      nativeEndpoints: new Map(), loadBinding: async entry => cache.set(entry.id, await loadBinding(entry)),
      publishWorkerIndex: () => {}, reportError: error => { throw error; } });
    const publishWorker = binding => {
      const { sessionId } = binding.identity, { dev, ino } = statSync(directory);
      const worker = { socketPath, agentId: binding.agentId, sessionId, bindingId: binding.id, bindingRevision: binding.receiverGeneration,
        directory, directoryIdentity: { dev, ino }, mode: 'interactive', token: `fixture-${digest([binding.id, sessionId])}` };
      const file = join(state, `${sessionId}.json`);
      if (!workerFiles[sessionId]) workers.push(worker);
      workerFiles[sessionId] = file;
      writeFileSync(file, json(worker));
      return worker;
    };
    const saveWorkerIndex = () => writeFileSync(join(state, 'worker-index.json'), json({ nodeId, sessions: workerFiles }));
    const activate = async receipt => {
      const entry = receivers.resolve(receipt.agentId);
      assert.equal(entry.id, receipt.bindingId);
      if (!bindingCache.has(entry.id)) bindingCache.set(entry.id, await loadBinding(entry));
      publishWorker(entry);
      saveWorkerIndex();
    };
    const activeWorker = empty ? null : publishWorker(receivers.resolve(agents[0].id));
    for (const agent of agents.slice(1, count.enrolments)) publishWorker(receivers.resolve(agent.id));
    saveWorkerIndex();
    service = await startNodeService({ journal, socketPath, workers, api: nodeApi, resolveBinding: async (_id, work) => bindingCache.get(work.bindingId) });
    const nativeClient = makeNativeClient(nativeUrl, nativePassword);
    const command = (client, action, payload, key) => client('POST', '/v1/commands', { key, action, payload });
    const cli = args => { stats.subprocesses++; return runEnrolmentCli(args); };
    const common = ['--context', contextFile, '--config', configFile];
    const ensure = async sessionId => {
      const result = await cli(['node', 'ensure', '--config', configFile, '--session', sessionId]);
      assert.equal(result.state, 'running');
    };
    const info = await api('GET', '/v1/info');
    assert.equal(info.instanceId, instanceId);
    const tail = jsonCursor(instanceId, seed.highWater), catchupCursor = jsonCursor(instanceId, Math.max(0, seed.highWater - 200));
    const snapshot = await api('GET', '/v1/snapshot');
    const snapshotEntities = sum(Object.values(snapshot.collections).map(items => items.length));
    assert.equal(snapshot.cursor, tail);

    const allPages = async name => {
      let cursor, total = 0;
      const seen = new Set();
      do {
        const page = await api('GET', `/v1/${name}?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        for (const item of page.items) { assert.ok(!seen.has(item.id), 'Page repeated an entity'); seen.add(item.id); }
        total += page.items.length;
        cursor = page.nextCursor;
      } while (cursor);
      return total;
    };
    await repeat('backend.info', fast, () => api('GET', '/v1/info'));
    for (const name of ['tasks', 'agents', 'executions', 'occurrences']) {
      await repeat(`backend.${name}`, fast, () => allPages(name), null, result => assert.equal(result, count[name]));
    }
    await repeat('backend.events_tail', fast, () => api('GET', `/v1/events?cursor=${tail}`), null, result => assert.equal(result.items.length, 0));
    await repeat('backend.events_catchup', fast, () => api('GET', `/v1/events?cursor=${catchupCursor}`), null,
      result => assert.equal(result.items.length, Math.min(100, seed.highWater)));
    await repeat('backend.snapshot', fast, () => api('GET', '/v1/snapshot'), null, result => assert.equal(result.collections.execution.length, count.executions));

    const board = nativeBoard(api, { localNodeId: nodeId, localInstanceId: instanceId });
    await repeat('board.read', flow, () => board.read(), null, result => assert.equal(result.tasks.length, count.tasks));
    if (proxy) await repeatWan('board.read_wan', flow, () => board.read(), null, result => assert.equal(result.tasks.length, count.tasks));
    await repeat('node.registry_open_close', fast, () => new NodeJournal(nodeDb, journalIdentity).close());
    await repeat('node.loadable_bindings', fast, () => receivers.loadableBindings(), null, result => assert.equal(result.length, count.bindings));
    await repeat('node.refresh_receivers_cold', flow, () => withSpan('node.refresh_receivers', {}, async () => {
      const result = new Map();
      await makeRefresh(new Map(), result)();
      return result;
    }), null, result => assert.equal(result.size, count.enrolments));
    const current = new Map();
    const refreshWarm = makeRefresh(bindingCache, current);
    await refreshWarm();
    await repeat('node.refresh_receivers_warm', flow, () => withSpan('node.refresh_receivers', {}, async () => {
      await refreshWarm(); return current;
    }), null, result => assert.equal(result.size, count.enrolments));
    if (activeWorker) for (const path of ['/agent/status', '/work/current', '/agent/tasks', '/agent/agents', '/agent/schedules']) {
      const body = path === '/work/current' ? { sessionId: activeWorker.sessionId } : path === '/agent/tasks' || path === '/agent/agents' ? { limit: 100 } : {};
      await repeat(`ipc.${path.slice(1).replace('/', '_')}`, fast, () => call(activeWorker, 'POST', path, body), null,
        result => { if (path === '/agent/status') assert.ok(result.receivingHere); });
    }
    await repeat('node.journal_poll_tail', fast, () => journal.poll(nodeApi));
    await repeat('node.journal_poll_replay', flow, () => journal.poll(nodeApi), () =>
      journal.db.prepare("UPDATE settings SET value=? WHERE key='cursor'").run(catchupCursor), () => assert.equal(journal.cursor(), tail));
    await repeat('node.snapshot_reconcile_first', 1, () => journal.reconcileSnapshot(snapshot));
    await repeat('node.snapshot_reconcile_repeat', flow, () => journal.reconcileSnapshot(snapshot));
    const resolveBinding = async (agentId, work) => work ? bindingCache.get(work.bindingId) : current.get(agentId);
    await repeat('node.tick_steady', flow, () => tickNode(journal, nodeApi, resolveBinding), null,
      () => assert.equal(journal.workForTick().filter(work => work.state === 'observing').length, observing));
    // Replay the daemon's 5-second presence cycle at logical 5-second steps.
    // Do not sleep between samples: duration is active work, not idle time.
    const heartbeatErrors = [];
    const heartbeat = nodeHeartbeat({ journal, api: nodeApi, receivers, bindings: current, machine: seed.machine,
      availability: async binding => {
        const availability = await bindingAvailability(binding);
        assert.notEqual(availability, 'unknown', 'Native availability stub failed');
        return availability;
      }, reportError: (phase, error) => heartbeatErrors.push(new Error(phase, { cause: error })) });
    await repeat('node.heartbeat_cycle', flow, i => withSpan('node.heartbeat_cycle', { binding_count: current.size }, () =>
      heartbeat.cycle(Date.parse(stamp) + 5000 * i, info, (_agentId, binding) => binding.identity.sessionId)), null,
    () => assert.deepEqual(heartbeatErrors, []));

    if (empty) { await finishReport({ seed, seedMs, nodeTableCounts, snapshotEntities }); return; }
    if (proxy) {
      assert.equal(current.size, 30);
      const conversationId = (_id, binding) => binding.identity.sessionId;
      // Reproduce the legacy request pattern using the same availability probe,
      // agents, backend and transport as the production P4 cycle.
      await repeatWan('node.heartbeat_legacy_wan', flow, async i => {
        await command(nodeApi, 'node.heartbeat', nodeHeartbeatPayload(nodeId, info, seed.machine), `wan-legacy-heartbeat:${i}`);
        for (const [id, binding] of current) {
          const agent = await nodeApi('GET', `/v1/agents/${encodeURIComponent(id)}`);
          const availability = await bindingAvailability(binding);
          assert.notEqual(availability, 'unknown');
          await command(nodeApi, 'agent.advertise', { id, expectedRevision: agent.revision, availability,
            conversationId: conversationId(id, binding), bindingRevision: binding.receiverGeneration }, `wan-legacy-advertise:${id}:${i}`);
        }
      }, null, (_value, _i, _input, counts) => assert.deepEqual(counts, { calls: 61, maxConcurrent: 1, errors: 0 }));
      await repeatWan('node.heartbeat_p4_wan', flow, i => heartbeat.cycle(Date.parse(stamp) + 5000 * (flow + i), info, conversationId),
        null, (_value, _i, _input, counts) => {
          assert.deepEqual(heartbeatErrors, []);
          assert.deepEqual(counts, { calls: 31, maxConcurrent: 6, errors: 0 });
        });
    }

    const availableAgent = agents[3];
    const presence = { id: availableAgent.id, expectedRevision: availableAgent.revision, availability: 'available',
      conversationId: availableAgent.conversationId, bindingRevision: availableAgent.bindingRevision };
    await repeat('command.heartbeat_unchanged', fast, i => command(nodeApi, 'node.heartbeat', { id: nodeId, machine: seed.machine }, `heartbeat-${i}`));
    await repeat('command.advertise_unchanged', fast, i => command(nodeApi, 'agent.advertise', presence, `advertise-same-${i}`), null,
      result => assert.equal(result.revision, presence.expectedRevision));
    await repeat('command.advertise_durable', fast, i => command(nodeApi, 'agent.advertise', { ...presence,
      expectedRevision: presence.expectedRevision + i, availability: i % 2 === 0 ? 'busy' : 'available' }, `advertise-update-${i}`), null,
    (result, i) => assert.equal(result.revision, presence.expectedRevision + i + 1));
    const create = (name, i) => command(api, 'task.create', { id: `${name}-${i}`, title: 'Isolated repeated benchmark task', status: 'todo' }, `${name}-${i}`);
    const createTasks = [];
    await repeat('command.task_create', fast, i => create('bench-task', i), null, task => createTasks.push(task));
    await repeat('command.task_update', fast, i => command(api, 'task.update', { id: createTasks[i].id, expectedRevision: 1,
      changes: { description: 'Revised synthetic task' } }, `update-task-${i}`));
    await repeat('command.task_complete', fast, i => command(api, 'task.update', { id: createTasks[i].id, expectedRevision: 2,
      changes: { status: 'done' } }, `complete-task-${i}`), null, task => assert.equal(task.status, 'done'));
    const executions = [];
    await repeat('command.execution_request', fast, (i, task) => command(api, 'execution.request', { id: `bench-exec-${i}`, taskId: task.id, taskRevision: task.revision,
      targetAgentId: availableAgent.id, instructions: 'Inspect the benchmark fixture', reviewPolicy: 'none' }, `request-exec-${i}`), i => create('execute-task', i),
    execution => executions.push(execution));
    await repeat('command.execution_admit', fast, i => command(nodeApi, 'execution.admit', { id: executions[i].id, expectedRevision: executions[i].revision,
      bindingId: availableAgent.bindingId, runId: `bench-run-${i}` }, `admit-exec-${i}`), null, execution => assert.equal(execution.state, 'accepted'));
    await repeat('command.agent_enrol', flow, i => command(api, 'agent.enrol', { id: `bench-enrol-${i}`, nodeId, directory, name: `Backend command enrol ${i}` }, `enrol-agent-${i}`));
    await repeat('command.agent_attach', flow, i => command(api, 'agent.attach', { id: `bench-enrol-${i}`, expectedBindingRevision: 0,
      conversationId: `ses_command_${i}`, directory, bindingId: `bench-binding-${i}` }, `attach-agent-${i}`), null,
    agent => assert.equal(agent.bindingRevision, 1));
    await repeat('command.schedule_publish', flow, i => {
      const scheduleId = rows.schedule.at(-1).id, intendedAt = new Date(Date.parse(stamp) + i * 60000).toISOString();
      return command(nodeApi, 'schedule.publish', { id: `occurrence_${digest([scheduleId, intendedAt])}`, scheduleId, definitionRevision: 1, intendedAt,
        evidence: 'Benchmark recorded fixture', candidate: `fixture-${i}`, summary: 'Fixture result' }, `schedule-publish-${i}`);
    }, null, occurrence => assert.equal(occurrence.state, 'completed'));

    await repeat('cli.version_spawn', coldCli, async () => {
      stats.subprocesses++;
      const result = await exec(process.execPath, [cliPath, '--version'], { env: injectEnv(), timeout: 30000 });
      assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+/);
    });
    await repeat('cli.plugin_enrolments_spawn', flow, () => cli(['agent', 'enrolments', ...common]), null, result => assert.equal(result.length, count.enrolments));
    const input = { api, backend: { url: origin }, configFile, directory, reserved: true, transport: 'tools', serviceRegistration };
    await repeat('enrol.in_process', flow, i => enrolInteractive({ ...input, sessionId: addSession(1000 + i), name: `In-process enrol ${i}`, key: `in-process-enrol-${i}` }),
      null, async result => { assert.equal(result.state, 'enrolled'); await activate(result); });
    const attachStatus = sessionId => readAttachmentStatus({ options: { workerDirectory: state }, session: nativeClient.session, location: { directory } }, { sessionId });
    await repeat('enrol.in_process_attach', flow, async i => {
      const previous = (await listEnrolments({ api, configFile })).find(item => item.name === `In-process enrol ${i}`);
      assert.ok(previous);
      const sessionId = addSession(2000 + i);
      const result = await attachInteractive({ ...input, sessionId, agentId: previous.id, key: `in-process-attach-${i}`, expectedGeneration: previous.receiver.generation });
      await activate(result);
      await ensure(sessionId);
      const after = await listEnrolments({ api, configFile });
      assert.equal(after.find(item => item.id === previous.id).receiver.conversationId, sessionId);
      return attachStatus(sessionId);
    }, null, result => assert.equal(result.state, 'attached'));

    await repeat('opencode.session_create', flow, i => nativeClient.session.create({ id: identifier('ses_landing', i), location: { directory }, model }),
      null, (session, i) => assert.equal(session.id, identifier('ses_landing', i)));
    await repeat('opencode.prompt', flow, i => {
      const session = sessions.get(identifier('ses_landing', i));
      return new NativeOpenCodeV2(nativeClient, { sessionId: session.id, directory, projectId: session.projectID, createdAt: session.time.created })
        .send({ messageId: identifier('msg_landing', i), prompt: 'Synthetic queued prompt' });
    });
    await repeat('herdr.report_agent_session', flow, i => requestHerdr(process.env, 'pane.report_agent_session', {
      pane_id: 'pane', agent: 'opencode', source: 'herdr:opencode', agent_session_id: identifier('ses_landing', i), session_start_source: 'select',
    }));

    // Drive the real registered slash command. Stub only the human decisions,
    // TUI storage/runtime generation and server-side worker-index publication.
    const commands = new Map(), stores = new Map();
    let selection = null, enrolName, attachAgent, initialEnrolments, records = [];
    const location = { directory };
    const tui = { options: { ownerContextFile: contextFile, nativeNodeConfigFile: configFile, nativeServiceRegistration: serviceRegistration }, location,
      client: { session: nativeClient.session, rpc: () => ({ inspect: async () => ({ generation: 'fixture-generation' }) }) },
      data: { on: () => () => {} },
      keymap: { layer: getLayer => { for (const command of getLayer().commands) commands.set(command.slash.name, command); } },
      storage: { store: (name, { initial }) => {
        if (!stores.has(name)) stores.set(name, structuredClone(initial));
        const store = stores.get(name);
        return [store, async update => update(store)];
      } },
      ui: { toast: { show() {} }, dialog: { prompt: async () => enrolName, select: async () => attachAgent,
        confirm: async ({ title }) => title !== 'Enable Matrix remote access?' } },
    };
    const stopTui = registerEnrolmentCommands(tui, {
      selectedSession: () => selection, record: entry => records.push(entry), interval: () => ({}), clear: () => {}, observeSelection: () => () => {},
      runCli: async args => {
        const pending = cli(args);
        initialEnrolments ??= pending;
        const result = await pending;
        if (args[0] === 'agent' && ['enrol', 'attach'].includes(args[1])) await activate(result);
        return result;
      }, renameWorkspace: renameHerdrWorkspace,
    });
    const cliAgents = [];
    const slash = async kind => {
      records = [];
      await commands.get(kind).run();
      const attached = records.find(entry => entry.type === 'receiver_attached');
      assert.ok(attached, `Slash command did not attach: ${records.map(entry => entry.reason ?? entry.type).join(', ')}`);
      assert.ok(records.some(entry => entry.type === 'workspace_name_synced'));
      return attached;
    };
    try {
      await initialEnrolments;
      await delay(0);
      await repeat('enrol.tui_cli', flow, async () => {
        const attached = await slash('enrol');
        cliAgents.push(attached.agentId);
        return attached;
      }, i => { selection = addSession(3000 + i); enrolName = `TUI enrol ${i}`; });
      await repeat('enrol.attach_tui_cli', flow, async () => {
        await slash('attach');
        return attachStatus(selection);
      }, i => { selection = addSession(4000 + i); attachAgent = cliAgents[i]; }, status => assert.equal(status.state, 'attached'));
      if (proxy) await repeatWan('enrol.attach_tui_cli_wan', flow, async () => {
        await slash('attach');
        return attachStatus(selection);
      }, i => { selection = addSession(5000 + i); attachAgent = cliAgents[i]; }, status => assert.equal(status.state, 'attached'));
    } finally { stopTui(); }

    const active = journal.work(rows.execution[0].id);
    assert.equal(active.state, 'observing');
    const scoped = nativeWorkerApi(activeWorker, { executionId: active.id, runId: active.execution.runId, sourceMessageId: active.invocation.messageId,
      inputRevision: active.interaction?.revision });
    for (const [transport, client, fileScope] of [['backend', api, {}], ['node_sock', scoped,
      { workspaceRoot: directory, enrolledRoot: directory, workspaceIdentity: activeWorker.directoryIdentity, excludedRoots: [state] }]]) {
      for (const mib of [1, 10]) {
        const size = mib * 1024 * 1024, inputPath = join(directory, 'source.bin'), outputPath = join(directory, 'download.bin');
        const attachments = [], taskRef = active.execution.taskId;
        const prefix = `attachment.${transport}_${mib}mib`;
        await repeat(`${prefix}_upload`, flow, (i, expected) => attachTaskFile(client, { taskRef, filePath: inputPath,
          key: `${transport}-${mib}-${i}`, ...fileScope }), i => {
          // Unique digest per trial so the blob store cannot skip the upload.
          const bytes = Buffer.alloc(size, 0xa5);
          bytes.write(`${transport}-${mib}-${i}`);
          writeFileSync(inputPath, bytes);
          return createHash('sha256').update(bytes).digest('hex');
        }, (receipt, i, expected) => {
          assert.equal(receipt.size, size); assert.equal(receipt.sha256, expected); attachments.push(receipt);
        });
        await repeat(`${prefix}_download`, flow, i => downloadTaskAttachment(client, { taskRef, attachmentId: attachments[i].id,
          outputPath, ...fileScope }), null, (receipt, i) => {
          assert.equal(statSync(outputPath).size, size);
          assert.equal(receipt.sha256, attachments[i].sha256);
          rmSync(outputPath);
        });
      }
    }

    if (options.concurrency) await repeat('backend.concurrent_10_reads_3_writes', flow, (i, currentState) => Promise.all([
      ...Array.from({ length: 10 }, () => api('GET', '/v1/tasks?limit=100')),
      command(nodeApi, 'node.heartbeat', { id: nodeId, machine: seed.machine }, `concurrent-heartbeat-${i}`),
      command(nodeApi, 'agent.advertise', { ...presence, expectedRevision: currentState.agent.revision, availability: i % 2 ? 'available' : 'busy' }, `concurrent-advertise-${i}`),
      command(api, 'task.update', { id: currentState.task.id, expectedRevision: currentState.task.revision, changes: { description: `Concurrent iteration ${i}` } }, `concurrent-update-${i}`),
    ]), async () => ({ agent: await api('GET', `/v1/agents/${availableAgent.id}`), task: await api('GET', `/v1/tasks/${createTasks[0].id}`) }));

    await finishReport({ seed, seedMs, nodeTableCounts, snapshotEntities });
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
    try {
      await Promise.allSettled([service?.close(), herdr?.listening && closeServer(herdr), stub?.server.listening && closeServer(stub.server),
        proxy?.server.listening && closeServer(proxy.server), stopBackend()]);
      journal?.close();
      await shutdownTelemetry();
    } finally { rmSync(root, { recursive: true, force: true }); }
  }

  async function finishReport({ seed, seedMs, nodeTableCounts, snapshotEntities }) {
    checkAbort();
    await stopBackend();
    await shutdownTelemetry();
    const workflows = await collectWorkflows(telemetry, workloads);
    const otel = await telemetryReport(telemetry);
    assert.equal(otel.invalid_lines, 0, 'NDJSON was incomplete');
    assert.equal(workflows['backend.snapshot'].totals.backendRequests, fast, 'Missing correlated backend responses');
    if (!empty) {
      assert.equal(workflows['ipc.agent_status'].totals.nodeSockRequests, fast, 'Missing correlated socket responses');
      assert.equal(workflows['enrol.tui_cli'].totals.nodeSockRequests, flow, 'Missing CLI-to-socket trace propagation');
    }
    if (proxy) for (const [name, runs] of Object.entries(workloads).filter(([name]) => name.endsWith('_wan'))) {
      for (const sample of runs) {
        assert.ok(sample.wan.calls > 0, `${name}: bypassed the WAN proxy`);
        assert.equal(sample.backendRequests, sample.wan.calls, `${name}: trace/proxy request count mismatch`);
      }
    }
    assert.ok(workflows['board.read'].slowestCollections.length > 0, 'Missing board collection spans');
    for (const [name, result] of Object.entries(workflows)) assert.equal(result.totals.httpErrors + result.totals.stubErrors, 0,
      `${name} returned an HTTP/RPC error: ${json(result.routes.filter(route => route.errors).map(({ route, statuses }) => ({ route, statuses })))}`);
    const legacy = workflows['node.heartbeat_legacy_wan']?.latencyMs, p4 = workflows['node.heartbeat_p4_wan']?.latencyMs;
    const report = {
      schemaVersion: 1, recordedAt: new Date().toISOString(), durationMs: performance.now() - started, seedMs,
      environment: { node: process.version, platform: process.platform, arch: process.arch, kernel: release(), cpu: cpus()[0]?.model },
      configuration: { scale: options.scale, historyRows: options.historyRows, wanRttMs: options.wanRttMs, slowQueryMs: 5, fastIterations: fast, flowIterations: flow,
        coldCliIterations: coldCli, concurrency: options.concurrency },
      fixture: { requested: count, backendTables: seed.tableCounts, nodeTables: nodeTableCounts, snapshotEntities,
        backendKinds: Object.fromEntries(Object.entries(seed.rows).map(([kind, values]) => [kind, values.length])) },
      ...(legacy && { wanHeartbeat: { p50SavedMs: legacy.p50 - p4.p50, p95SavedMs: legacy.p95 - p4.p95, p50Speedup: legacy.p50 / p4.p50 } }),
      method: [
        'Synthetic state on one machine. Backend in a separate process; node.sock and both native stubs in the driver process. No live services, models or user state.',
        'Per-workflow timing is client wall time. Subprocess counts count each spawned CLI invocation, not the backend fixture. Body bytes are server payloads, not headers or network frames.',
        'Per-workflow HTTP/socket counts come from correlated server spans. Native stub counts include service discovery; Herdr counts are RPC replies. Outside-workload setup may appear in aggregate OTel RED rows.',
        'Route dbQueries counts SQL in the server and its descendants, excluding downstream servers. The stock OTel reporter shows exclusive server-span counts only. Repeats use the maximum within one span, not a sum across different statement scopes.',
        'All CLI samples spawn new processes. Filesystem/page caches are not reset. Percentiles use nearest rank; p99 is the maximum for fewer than 100 samples.',
        'Refresh uses the production version gate and batched receiver registry with fixture binding loads. Historical bindings are verified in the cold workload; the production daemon does not typically verify old receiver generations.',
        'Heartbeat cycles call the production heartbeat and advertisement loop at logical 5-second steps, without the idle wait. Three pinned observing executions run the steady-state tick.',
        'Catch-up API reads one page. Journal replay reads up to two pages of already-consumed events. Snapshot first/repeat distinguish initial merge from replay.',
        'Schedule installation changes sit after generated history, modelling a recently installed definition on a populated store rather than a best-case early match.',
        'The board uses an operator identity and the actual read waterfall. Snapshot entity count does not include collections the API omits, such as references and owner messages.',
        'TUI command registration, CLI invocations and node readiness verification are real. Human dialogs, TUI storage/runtime identity and publishing newly loaded worker index entries are fixture-controlled.',
        'Uploads have unique digests and verify receipts; downloads stream through the actual transport, verify hashes and write to isolated disk.',
        ...(empty ? ['The empty store contains only the required node identity and credentials. No workload entities or historical rows were seeded. Workloads requiring existing entities are omitted.'] : []),
        ...(proxy ? ['Only _wan workflows inject RTT. A loopback HTTP proxy adds one full configured RTT per upstream backend request, including subprocess traffic. Native calls and local sockets are not delayed.',
          'WAN heartbeat compares the legacy sequential GET and advertise for each agent against production P4 with warmed revisions. Proxy counts and peak concurrency are asserted and backend server spans verify the calls.'] : []),
        ...(options.concurrency ? ['The optional burst measures contention/queueing at one backend process; it does not manufacture a second SQLite writer.'] : []),
      ], workflows, otel,
    };
    const stagedReport = join(root, 'report.json');
    writeFileSync(stagedReport, `${JSON.stringify(report, null, 2)}\n`);
    renameSync(telemetry, options.telemetry);
    renameSync(stagedReport, options.output);
    console.log(json({ output: options.output, telemetry: options.telemetry, workflows: Object.keys(workflows).length,
      iterations: sum(Object.values(workloads).map(samples => samples.length)), durationMs: report.durationMs, seedMs }));
  }
}

if (process.argv[2] === '--isolated-backend-child') await backendChild(process.argv[3]);
else if (process.argv[2] === '--help') console.log(usage);
else await run(parse(process.argv.slice(2)));
