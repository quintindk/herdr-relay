import assert from 'node:assert/strict';
import test from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import React from 'react';
import { render } from 'ink-testing-library';
import { startBackend } from '../src/backend-service.mjs';
import { nativeBackendClient } from '../src/backend-client.mjs';
import { nativeBoard } from '../src/native-board.mjs';
import { nativeBoardViews } from '../src/grants-panel.mjs';
import { SecretsPanel } from '../src/secrets-panel.mjs';
import { TaskBoardInkApp } from '../src/task-board-ink.mjs';
import { createBoardTransport } from '../src/web-api.mjs';

const sentinel = 'synthetic-value-not-for-the-terminal';
const enter = '\r', esc = '\x1b', shiftTab = '\x1b[Z', home = '\x1b[H', end = '\x1b[F', pgUp = '\x1b[5~', pgDn = '\x1b[6~';
const tick = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms));
const frame = app => stripVTControlCharacters(app.lastFrame() ?? '');
async function shows(app, pattern) {
  for (let i = 0; i < 80 && !pattern.test(frame(app)); i++) await tick();
  assert.match(frame(app), pattern);
}
async function press(app, ...inputs) { for (const input of inputs) { app.stdin.write(input); await tick(); } }
function mount(t, options) {
  const app = render(React.createElement(TaskBoardInkApp, { width: 100, height: 24, interval: 60000, ...options }));
  t.after(() => {
    app.unmount();
    assert.equal(app.frames.some(frame => frame.includes(sentinel)), false, 'A secret leaked to the terminal');
  });
  return app;
}
const minimalBoard = { companies: [], agents: [], tasks: [], inbox: [], projects: [], routines: [], secretsAvailable: true };
const metadata = { id: 'login', key: 'login', projectId: 'p', projectName: 'personal', fields: ['PASSWORD', 'LOGIN_TOTP'],
  allowedOrigins: ['example.test'], totpFields: ['LOGIN_TOTP'], hasNote: true, invalidFormat: true, value: sentinel, note: sentinel };

test('Secrets drops cached rows and an open modal when the broker becomes unavailable', async t => {
  let reply = { items: Array.from({ length: 100 }, (_, i) => ({ id: `cached-id-${i}`, key: 'cached-secret-key', mode: 'read', decision: 'allowed' })), nextCursor: '1' };
  const panel = available => React.createElement(SecretsPanel, { width: 100, height: 24, interval: 60000, loaded: true,
    board: { ...minimalBoard, secretsAvailable: available }, listSecretAudit: async () => reply });
  const app = render(panel(true));
  t.after(() => app.unmount());
  await shows(app, /cached-secret-key/);
  assert.match(frame(app), /m more/);
  await press(app, enter);
  await shows(app, /Audit detail/);
  app.rerender(panel(false));
  await shows(app, /Configure secrets\.json on the backend/);
  assert.doesNotMatch(frame(app), /cached-secret-key|Audit detail|m more/);
  reply = { items: [{ id: 'fresh-id', key: 'fresh-secret-key', mode: 'read', decision: 'allowed' }], nextCursor: null };
  app.rerender(panel(true));
  await shows(app, /fresh-secret-key/);
  assert.doesNotMatch(frame(app), /cached-secret-key|Audit detail|m more/);
});

test('Configured secrets slash search filters cached metadata by key, project and field name only', async t => {
  let metadataCalls = 0;
  const app = mount(t, { initialView: 'secrets', read: async () => minimalBoard,
    listSecretAudit: async () => ({ items: [] }),
    listSecrets: async () => {
      metadataCalls++;
      return { items: [metadata, { ...metadata, id: 'alternate', key: 'alternate', projectName: 'Fleet', fields: ['ENDPOINT'] }] };
    } });
  await press(app, '2');
  await shows(app, /login · personal/);
  assert.match(frame(app), /alternate · Fleet/);
  for (const query of ['LOGIN', 'PERSONAL', 'password']) {
    await press(app, '/', query, enter);
    await shows(app, /login · personal/);
    assert.doesNotMatch(frame(app), /alternate · Fleet/);
    await press(app, esc);
    await shows(app, /alternate · Fleet/);
  }
  await press(app, '/', 'not-for-the-terminal', enter);
  await shows(app, /No matching records/);
  assert.doesNotMatch(frame(app), /login · personal|alternate · Fleet/);
  // Only metadata is fetched, regardless of filter changes.
  assert.equal(metadataCalls, 1);
});

test('Secrets is seventh; native APIs lazily list metadata and audit, filter before paging and retain the cursor', async t => {
  const providerCalls = [];
  const provider = { async listMetadata() { providerCalls.push('list'); return [metadata]; }, resolve() { throw Error('Must never resolve'); } };
  const backend = await startBackend({ database: ':memory:', secretsProvider: provider });
  t.after(() => backend.close());
  const { store, secretsAudit } = backend, { token } = store.bootstrap();
  const record = (key = 'wanted', decision = 'allowed', mode = 'read') => secretsAudit.record({ actorType: 'user', actorId: 'owner',
    key, decision, mode, project: 'personal', fields: ['PASSWORD'], origin: 'https://example.test', reason: 'verification' });
  const first = record();
  for (let i = 0; i < 100; i++) record();
  for (let i = 0; i < 102; i++) record('noise', 'denied', 'delete');
  const reqs = [], api = nativeBackendClient({ url: backend.origin, token });
  const board = nativeBoard((method, path, ...args) => {
    if (path.startsWith('/v1/secrets')) reqs.push(new URL(path, backend.origin));
    return api(method, path, ...args);
  });
  const inProcess = createBoardTransport(store, { secretsProvider: provider, secretsAudit }).board;
  assert.equal((await inProcess.read()).secretsAvailable, true);
  assert.equal((await board.read()).secretsAvailable, true);
  assert.deepEqual(reqs, []);
  assert.deepEqual(providerCalls, []);
  assert.equal((await inProcess.listSecretAudit({ limit: 1 })).items[0].key, 'noise');
  assert.deepEqual(nativeBoardViews, ['tasks', 'agents', 'inbox', 'grants', 'schedules', 'memory', 'secrets']);
  const app = mount(t, { ...board });
  await shows(app, /RELAY \/ TASKS/);
  for (const view of ['AGENTS', 'INBOX', 'GRANTS', 'SCHEDULE', 'MEMORY']) {
    await press(app, '\t');
    await shows(app, new RegExp(`RELAY / ${view}`));
    assert.deepEqual(reqs, []);
  }
  await press(app, '\t');
  await shows(app, /\[Audit\].*Secrets/);
  await shows(app, /noise · denied · delete/);
  await press(app, 'f', 't', '/', 'wanted', enter);
  await shows(app, /wanted · allowed · read/);
  await shows(app, /100 audit records · m more/);
  const last = reqs.at(-1);
  assert.equal(last.searchParams.get('decision'), 'allowed');
  assert.equal(last.searchParams.get('mode'), 'read');
  assert.equal(last.searchParams.get('key'), 'wanted');
  assert.doesNotMatch(frame(app), /noise/);
  const count = reqs.length;
  await press(app, 'G');
  assert.equal(reqs.length, count);
  await press(app, 'm');
  for (let i = 0; i < 80 && /m more/.test(frame(app)); i++) await tick();
  assert.doesNotMatch(frame(app), /m more/);
  assert.ok(reqs.at(-1).searchParams.get('cursor'));
  await press(app, 'G', enter);
  await shows(app, /Audit detail/);
  assert.match(frame(app), new RegExp(first.id));
  assert.match(frame(app), /Timestamp \(SAST\).*SAST/);
  assert.match(frame(app), /https:\/\/example.test/);
  await press(app, esc, '\x1b[C');
  await shows(app, /login · personal · TOTP · Invalid format/);
  assert.equal(reqs.at(-1).pathname, '/v1/secrets');
  assert.equal(providerCalls.length, 1);
  await press(app, enter);
  await shows(app, /Secret metadata/);
  assert.match(frame(app), /Allowed origins: example.test/);
  assert.match(frame(app), /TOTP fields: LOGIN_TOTP/);
  assert.match(frame(app), /Secret values are never shown/);
  await press(app, esc, '1');
  await shows(app, /\[Audit\]/);
  await press(app, shiftTab);
  await shows(app, /RELAY \/ MEMORY/);
  await press(app, '\t', '\t');
  await shows(app, /RELAY \/ TASKS/);
  assert.deepEqual((await inProcess.listSecrets({ project: 'p' })).items, [{ id: 'login', key: 'login', projectId: 'p', projectName: 'personal',
    fields: ['PASSWORD', 'LOGIN_TOTP'], allowedOrigins: ['example.test'], totpFields: ['LOGIN_TOTP'], hasNote: true, invalidFormat: true }]);
});

test('Secrets fits 40×18 and supports full keyboard paging in the list and detail', async t => {
  const audit = Array.from({ length: 60 }, (_, i) => ({ id: `row-id-${i}`, key: `key-${i}`, project: 'long-project-name', mode: 'read', decision: 'allowed',
    actorType: 'user', actorId: 'owner', at: '2026-12-17T06:00:00Z', fields: ['PASSWORD', 'LONG_FIELD_NAME_WITH_SOME_MORE_CHARACTERS'],
    origin: 'https://example.test', reason: 'verification', value: sentinel, payload: { PASSWORD: sentinel } }));
  const app = mount(t, { initialView: 'secrets', width: 40, height: 18, read: async () => minimalBoard, listSecretAudit: async () => ({ items: audit }) });
  await shows(app, /key-0 · allowed/);
  await press(app, pgDn);
  await shows(app, /key-2 · allowed/);
  assert.doesNotMatch(frame(app), /key-0 · allowed/);
  await press(app, pgUp, home, enter);
  await shows(app, /ID: row-id-0/);
  await press(app, end);
  await shows(app, /Decision: allowed/);
  await press(app, pgUp, home);
  await shows(app, /ID: row-id-0/);
  await press(app, esc, 'G');
  await shows(app, /key-59 · allowed/);
  await press(app, 'g');
  await shows(app, /key-0 · allowed/);
  await press(app, end);
  await shows(app, /key-59 · allowed/);
  await press(app, '\x15', '\x04', home, '\x1b[B', enter);
  await shows(app, /ID: row-id-1/);
  for (const output of app.frames.map(stripVTControlCharacters)) {
    const lines = output.trimEnd().split('\n');
    assert.ok(lines.length <= 18);
    assert.ok(lines.every(line => [...line].length <= 40));
  }
});

test('Secrets request failures are local and unconfigured Secrets makes no requests', async t => {
  let auditCalls = 0, metadataCalls = 0, enabled = true, failed = false;
  const app = mount(t, { initialView: 'secrets', read: async () => ({ ...minimalBoard, secretsAvailable: enabled }),
    listSecretAudit: async () => { auditCalls++; if (failed) throw Error(sentinel); return { items: [{ id: '1', key: 'prior', decision: 'allowed' }] }; },
    listSecrets: async () => { metadataCalls++; throw Error(sentinel); } });
  await shows(app, /prior · allowed/);
  failed = true;
  await press(app, 'r');
  await shows(app, /Secrets could not load/);
  assert.doesNotMatch(frame(app), /prior · allowed/);
  await press(app, '2');
  await shows(app, /Secrets could not load/);
  assert.equal(metadataCalls, 1);
  await press(app, '\t');
  await shows(app, /RELAY \/ TASKS.*\n.*\n.*LIVE/);
  assert.doesNotMatch(frame(app), /Secrets could not load|OFFLINE/);
  enabled = false;
  await press(app, 'r');
  await shows(app, /RELAY \/ TASKS/);
  const before = auditCalls;
  await press(app, shiftTab, '1', 'r');
  await shows(app, /Configure secrets\.json on the backend/);
  assert.equal(auditCalls, before);
});

test('Agent detail shows secrets policy or Deny all', async t => {
  const agent = { id: 'agent', companyId: 'native', name: 'Springfield Agent', nodeId: 'node', nodeName: 'Springfield', mode: 'interactive',
    locality: 'local', availability: 'present', directory: '/workspace', capabilities: [] };
  let policy = { projects: ['personal'], inject: ['login*'], read: ['login'], deny: ['login-admin'] };
  const app = mount(t, { read: async () => ({ ...minimalBoard, agents: [agent], nodes: [{ id: 'node', name: 'Springfield' }], localNode: { id: 'node', name: 'Springfield' } }),
    detailAgent: async () => ({ agent: { ...agent, secretsPolicy: policy }, tasks: [] }) });
  await shows(app, /LIVE/);
  await press(app, '\t', 'j');
  await shows(app, /Springfield Agent/);
  await press(app, enter);
  await shows(app, /Secrets policy: projects: personal · inject: login\* · read: login · deny: login-admin/);
  policy = null;
  await press(app, esc, enter);
  await shows(app, /Secrets policy: Deny all/);
});
