import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { startBackend } from '../src/backend-service.mjs';
import { BackendStore } from '../src/backend-store.mjs';
import { bootstrapNode } from '../src/node-bootstrap.mjs';
import { slugifyAgentUsername, validateMatrixUsername } from '../src/matrix-identity.mjs';

const owner = { type: 'user', id: 'owner' };

function fixture(t, options) {
  const store = new BackendStore(':memory:', options);
  t.after(() => store.close());
  let key = 0;
  const command = (action, payload, actor = owner) => store.command(actor, { key: `test-${++key}`, action, payload });
  const joined = bootstrapNode(store, owner, { key: 'join', id: 'node', name: 'Fixture node', mode: 'roots', roots: ['/trusted'] });
  const operator = store.authenticate(joined.operatorToken);
  const node = store.authenticate(joined.nodeToken);
  const enrol = (id, options = {}, actor) => command('agent.enrol', { id, nodeId: 'node', name: id, directory: `/trusted/${id}`, ...options }, actor);
  const remote = (agent, enabled, options = {}, actor) => command('agent.remote', { id: agent.id, expectedRevision: agent.revision, enabled, ...options }, actor);
  return { store, command, operator, node, enrol, remote };
}

test('Matrix slugs are bounded and inside the appservice namespace', () => {
  assert.equal(slugifyAgentUsername('  Lisa__Van Houten!  '), 'lisa-van-houten');
  assert.equal(slugifyAgentUsername(`${'a'.repeat(63)} example`), 'a'.repeat(63));
  assert.equal(validateMatrixUsername('lisa.van_houten'), 'lisa.van_houten');
  for (const invalid of ['', 'A', 'lisa/van', 'lisa=van', 'inbox', 'relay-gateway', 'quintin', 'a'.repeat(65)]) {
    assert.throws(() => validateMatrixUsername(invalid), { code: 'invalid_matrix_username' });
  }
  assert.throws(() => slugifyAgentUsername(' ! '), { code: 'invalid_matrix_username' });
});

test('agent enrol defaults to local and persists explicit Matrix opt-in in schema 2', t => {
  const { store, enrol } = fixture(t);
  const local = enrol('local');
  assert.equal(local.remote, false);
  assert.equal(local.matrixUsername, null);
  const generated = enrol('remote', { name: 'Lisa Simpson', remote: true });
  assert.equal(generated.remote, true);
  assert.equal(generated.matrixUsername, 'lisa-simpson');
  const custom = enrol('custom', { remote: true, matrixUsername: 'lisa.s' });
  assert.equal(store.get('agent', custom.id).matrixUsername, 'lisa.s');
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 2);
  assert.equal(store.snapshot().protocol, 'relay/0.2');
  assert.throws(() => enrol('wrongType', { remote: 'true' }), { code: 'invalid_request' });
  assert.throws(() => enrol('noOptIn', { matrixUsername: 'no-opt-in' }), { code: 'invalid_request' });
  assert.throws(() => enrol('reserved', { remote: true, matrixUsername: 'inbox' }), { code: 'invalid_matrix_username' });
});

test('remote enable and disable enforce revision and live username uniqueness', t => {
  const { command, enrol, remote, store } = fixture(t);
  const lisa = enrol('lisa'), bart = enrol('bart');
  const enabled = remote(lisa, true, { username: 'simpson' });
  assert.equal(enabled.remote, true);
  assert.equal(enabled.revision, lisa.revision + 1);
  assert.equal(enabled.matrixUsername, 'simpson');
  assert.throws(() => remote(lisa, false), { code: 'stale_revision', status: 409 });
  assert.throws(() => remote(bart, true, { username: 'simpson' }), { code: 'matrix_username_taken', status: 409 });
  assert.throws(() => enrol('duplicate', { remote: true, matrixUsername: 'simpson' }), { code: 'matrix_username_taken', status: 409 });
  assert.throws(() => remote(bart, true, { username: 'quintin' }), { code: 'invalid_matrix_username' });
  const disabled = remote(enabled, false);
  assert.equal(disabled.remote, false);
  assert.equal(disabled.matrixUsername, 'simpson');
  const reused = remote(bart, true, { username: 'simpson' });
  assert.throws(() => remote(disabled, true), { code: 'matrix_username_taken' });
  const deleted = command('agent.delete', { id: reused.id, expectedRevision: reused.revision, reason: 'Fixture deletion' });
  assert.throws(() => remote(deleted, false), { code: 'agent_deleted', status: 410 });
  const reenabled = remote(disabled, true);
  assert.deepEqual(store.get('agent', lisa.id), reenabled);
  assert.equal(reenabled.matrixUsername, 'simpson');
});

test('joined operators may change remote opt-in inside trusted roots, but node credentials cannot', t => {
  const { enrol, remote, node, operator } = fixture(t);
  const allowed = enrol('allowed', { remote: true }, operator);
  assert.throws(() => remote(allowed, false, {}, node), { code: 'forbidden' });
  assert.equal(remote(allowed, false, {}, operator).remote, false);
  const elsewhere = enrol('outside', { directory: '/other/workspace' });
  assert.throws(() => remote(elsewhere, true, {}, operator), { code: 'operator_scope_mismatch', status: 403 });
  assert.equal(remote(elsewhere, true).remote, true);
});

test('backend events are emitted after commit, never for replays or rollbacks', async t => {
  const seen = [], asyncSeen = [];
  const { store, enrol } = fixture(t, { onEvent: event => seen.push(event) });
  const agent = enrol('agent');
  const command = { key: 'enable-remote', action: 'agent.remote', payload: { id: agent.id, expectedRevision: agent.revision, enabled: true } };
  const states = [];
  const unsubscribe = store.addEventListener(event => {
    states.push({ activeTransaction: store.inTransaction, remote: store.get('agent', event.entityId).remote });
    event.data.remote = false;
    throw new Error('Subscriber failure must not alter the receipt or other subscribers');
  });
  store.addEventListener(async event => {
    await Promise.resolve();
    asyncSeen.push(event);
    throw new Error('Rejected listener promises must not escape');
  });
  assert.throws(() => store.transaction(() => {
    store.command(owner, command);
    assert.equal(seen.at(-1).type, 'agent.enrol');
    throw new Error('Rollback fixture');
  }), /Rollback fixture/);
  assert.equal(store.get('agent', agent.id).remote, false);
  assert.equal(store.events().items.some(event => event.type === 'agent.remote'), false);
  assert.deepEqual(states, []);
  const result = store.command(owner, command);
  assert.deepEqual(store.command(owner, command), result);
  assert.equal(result.remote, true);
  assert.deepEqual(states, [{ activeTransaction: false, remote: true }]);
  assert.equal(unsubscribe(), true);
  assert.equal(seen.filter(event => event.type === 'agent.remote').length, 1);
  assert.deepEqual(seen.at(-1).data, result);
  await Promise.resolve();
  assert.deepEqual(asyncSeen, [seen.at(-1)]);
});

test('remote CLI replays the exact keyed receipt without emitting a duplicate event', async t => {
  const root = mkdtempSync(join(process.env.RELAY_TEST_SCRATCH ?? '/tmp/opencode', 'relay-remote-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const backend = await startBackend({ database: ':memory:' });
  t.after(() => backend.close());
  const context = join(root, 'context.json');
  writeFileSync(context, JSON.stringify({ url: backend.origin, token: backend.store.bootstrap().token }), { mode: 0o600 });
  backend.store.command(owner, { key: 'node', action: 'node.enrol', payload: { id: 'node', name: 'Fixture node' } });
  backend.store.command(owner, { key: 'agent', action: 'agent.enrol', payload: { id: 'agent', nodeId: 'node', name: 'Fixture Agent', directory: root } });
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const run = (mode, ...args) => promisify(execFile)(process.execPath,
    [cli, 'native', 'agent', 'remote', mode, 'agent', '--context', context, ...args]);
  const events = () => backend.store.events().items.filter(event => event.type === 'agent.remote');
  const assertRefused = (error, code, status) => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    const refusal = JSON.parse(error.stderr);
    assert.equal(refusal.code, code);
    assert.equal(refusal.status, status);
    return true;
  };

  const first = JSON.parse((await run('enable', '--key', 'abc')).stdout);
  assert.equal(first.revision, 2);
  assert.equal(first.remote, true);
  await assert.rejects(run('enable', '--revision', '0'), error => assertRefused(error, 'invalid_request', 400));
  assert.equal(events().length, 1);
  assert.deepEqual(events()[0].data, first);

  const renamed = backend.store.command(owner, { key: 'rename', action: 'agent.rename', payload: { id: 'agent', expectedNameRevision: 0, name: 'Renamed' } });
  assert.equal(renamed.revision, 3);
  assert.deepEqual(JSON.parse((await run('enable', '--key', 'abc')).stdout), first);
  await assert.rejects(run('disable', '--key', 'abc'), error => assertRefused(error, 'operation_conflict', 409));
  await assert.rejects(run('enable', '--revision', '1'), error => assertRefused(error, 'stale_revision', 409));
  assert.equal(events().length, 1);
});
