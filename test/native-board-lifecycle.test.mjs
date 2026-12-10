import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startBackend } from '../src/backend-service.mjs';
import { nativeBackendClient } from '../src/backend-client.mjs';
import { bootstrapNode } from '../src/node-bootstrap.mjs';
import { nativeBoard } from '../src/native-board.mjs';

test('native board exposes Matrix state and toggles through the enrolled operator context', async t => {
  const backend = await startBackend({ database: ':memory:' });
  t.after(() => backend.close());
  const { store } = backend, owner = store.authenticate(store.bootstrap().token);
  const bundle = bootstrapNode(store, owner, { key: 'node', id: 'node', name: 'Node', mode: 'roots', roots: ['/work'] });
  const node = store.authenticate(bundle.nodeToken);
  const command = (key, action, payload, actor = owner) => store.command(actor, { key, action, payload });
  command('enrol', 'agent.enrol', { id: 'interactive', name: 'Remote worker', nodeId: 'node', directory: '/work/interactive' });
  command('out-of-scope', 'agent.enrol', { id: 'outside', name: 'Outside', nodeId: 'node', directory: '/outside' });
  command('register', 'agent.register', { id: 'headless', name: 'Headless', mode: 'headless', nodeId: 'node', directory: '/work/headless' }, node);
  const api = nativeBackendClient({ url: backend.origin, token: bundle.operatorToken });
  const board = nativeBoard(api);
  const read = async () => (await board.read()).agents.find(agent => agent.id === 'interactive');
  assert.equal((await board.read()).info.features.matrixGateway, false);
  assert.equal((await read()).remote, false);
  assert.equal((await read()).matrixUsername, null);
  const enable = { agentId: 'interactive', enabled: true, key: 'enable' };
  const on = await board.setAgentRemote(enable);
  assert.equal(on.remote, true);
  assert.deepEqual(await board.setAgentRemote(enable), on);
  assert.equal((await read()).remote, true);
  assert.equal((await read()).matrixUsername, 'remote-worker');
  const off = await board.setAgentRemote({ ...enable, key: 'disable', enabled: false });
  assert.equal(off.remote, false);
  assert.equal((await read()).remote, false);
  assert.equal((await read()).matrixUsername, 'remote-worker');
  await assert.rejects(board.setAgentRemote({ ...enable, agentId: 'headless' }), { code: 'invalid_agent_mode' });
  await assert.rejects(board.setAgentRemote({ ...enable, agentId: 'outside' }), { code: 'operator_scope_mismatch' });
  const nodeBoard = nativeBoard(nativeBackendClient({ url: backend.origin, token: bundle.nodeToken }));
  await assert.rejects(nodeBoard.setAgentRemote(enable), { code: 'forbidden' });
  command('delete', 'agent.delete', { id: 'interactive', expectedRevision: off.revision, reason: 'Retired fixture' });
  await assert.rejects(board.setAgentRemote({ ...enable, key: 'enable-deleted' }), { code: 'agent_deleted', status: 410 });
});

test('native board and CLI toggle exact dot-segment agent IDs', async t => {
  const backend = await startBackend({ database: ':memory:' });
  const root = mkdtempSync('/tmp/opencode/relay-board-matrix-');
  t.after(async () => { await backend.close(); rmSync(root, { recursive: true, force: true }); });
  const { store } = backend, { token } = store.bootstrap(), owner = store.authenticate(token);
  const bundle = bootstrapNode(store, owner, { key: 'node', id: 'node', name: 'Node', mode: 'roots', roots: ['/work'] });
  const context = join(root, 'operator.json');
  writeFileSync(context, JSON.stringify({ url: backend.origin, token: bundle.operatorToken }), { mode: 0o600 });
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const run = promisify(execFile);
  const client = nativeBackendClient({ url: backend.origin, token: bundle.operatorToken });
  const board = nativeBoard((method, path, ...args) => client(method,
    path.startsWith('/v1/agents?') ? path.replace('limit=100', 'limit=1') : path, ...args));
  for (const [id, slug] of [['.', 'single-dot'], ['..', 'double-dot']]) {
    store.command(owner, { key: `enrol-${slug}`, action: 'agent.enrol', payload: { id, nodeId: 'node', name: slug, directory: `/work/${slug}` } });
  }
  for (const id of ['.', '..']) {
    for (const enabled of [true, false]) {
      const receipt = await board.setAgentRemote({ agentId: id, enabled });
      assert.equal(receipt.id, id); assert.equal(receipt.remote, enabled);
      assert.equal(store.get('agent', id).remote, enabled);
    }
    for (const action of ['enable', 'disable']) {
      const { stdout } = await run(process.execPath, [cli, 'native', 'agent', 'remote', action, id, '--context', context]);
      const receipt = JSON.parse(stdout);
      assert.equal(receipt.id, id); assert.equal(receipt.remote, action === 'enable');
      assert.equal(store.get('agent', id).remote, action === 'enable');
    }
  }
});
