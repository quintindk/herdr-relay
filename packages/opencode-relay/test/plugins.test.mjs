import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import server from '../server.mjs';

test('server cleanup disposes both registrations once and setup failure releases transform', async () => {
  let transformDisposed = 0, rpcDisposed = 0;
  const context = {
    options: {},
    tool: { transform: async () => ({ dispose: async () => { transformDisposed++; } }) },
    rpc: { register: async () => ({ dispose: async () => { rpcDisposed++; } }) },
  };
  const close = await server.setup(context);
  await close();
  await close();
  assert.equal(transformDisposed, 1);
  assert.equal(rpcDisposed, 2);
  context.rpc.register = async () => { throw new Error('registration failed'); };
  await assert.rejects(server.setup(context), /registration failed/);
  assert.equal(transformDisposed, 2);
});

test('runtime status does not mislabel the entire interactive chat as read-only', async () => {
  const tools = [];
  const close = await server.setup({ options: { humanProposals: true }, app: { version: '2.1.2' },
    tool: { transform: async callback => { callback({ add: tool => tools.push(tool) }); return { dispose() {} }; } },
    rpc: { register: async () => ({ dispose() {} }) } });
  try {
    assert.deepEqual(tools.map(tool => tool.name), ['relay_status']);
    const value = JSON.parse((await tools.find(tool => tool.name === 'relay_status').execute({}, { sessionID: 'session' })).content);
    assert.equal(value.statusOnly, true); assert.equal(Object.hasOwn(value, 'mode'), false);
  } finally { await close(); }
});

test('interactive scope and repair tools describe the node ceiling and enforce separate preview/request schemas', async () => {
  const tools = [];
  const close = await server.setup({ options: { workerContextFile: '/fixture/worker.json' }, app: { version: '2.2.5' },
    tool: { transform: async callback => { callback({ add: tool => tools.push(tool) }); return { dispose() {} }; } },
    rpc: { register: async () => ({ dispose() {} }) } });
  try {
    const prepare = tools.find(tool => tool.name === 'relay_interactive_prepare');
    const scope = prepare.input.properties.payload.properties.permissionScope;
    assert.equal(scope.additionalProperties, false); assert.match(scope.properties.maxAgents.description, /Node-wide enrolment ceiling, not the number/);
    assert.equal(scope.properties.maxAgents.maximum, 100);
    const repair = tools.find(tool => tool.name === 'relay_interactive_repair');
    assert.equal(repair.options.codemode, false); assert.equal(repair.input.additionalProperties, false);
    assert.equal(repair.input.properties.payload, undefined, 'The unified repair tool uses operation plus exact preview fields');
    assert.deepEqual(repair.input.oneOf[1].required, ['preparationId', 'expectedRevision', 'previewHash', 'scope']);
    assert.match(repair.description, /permission repair/i);
  } finally { await close(); }
});

test('keyed tools generate UUIDs and preserve caller keys; only provisioned chats get a topic hint', async t => {
  const root = mkdtempSync('/tmp/opencode/relay-plugin-tools-'), socketPath = join(root, 'node.sock');
  const workerContextFile = join(root, 'worker.json'), requests = [];
  let provisioned = false;
  const node = createServer(async (req, res) => {
    const data = [];
    for await (const chunk of req) data.push(chunk);
    const input = JSON.parse(Buffer.concat(data));
    requests.push({ path: req.url, input });
    if (req.url === '/agent/memory-boot-context') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ code: 'not_found' }));
    }
    const result = req.url === '/work/current' ? { execution: { id: 'execution', runId: 'run' } } :
      req.url === '/agent/interactive-context' ? (provisioned ? { requestId: 'provision', topic: '' } : { topic: null }) : {};
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(result));
  }).listen(socketPath);
  t.after(async () => { await new Promise(resolve => node.close(resolve)); rmSync(root, { force: true, recursive: true }); });
  await once(node, 'listening');
  writeFileSync(workerContextFile, JSON.stringify({ socketPath, sessionId: 'session', bindingId: 'binding', token: 'fixture' }), { mode: 0o600 });
  const tools = new Map(), hooks = new Map();
  const location = { directory: root };
  const close = await server.setup({ options: { workerContextFile }, location,
    session: { get: async () => ({ location }), context: async () => [
      { id: 'human', type: 'user', text: 'Revoke the grant.', time: { created: 1 } }, { id: 'assistant', type: 'assistant' },
    ], hook: async (name, fn) => { hooks.set(name, fn); return { dispose() {} }; } },
    tool: { transform: async fn => { fn({ add: tool => tools.set(tool.name, tool) }); return { dispose() {} }; } },
    rpc: { register: async () => ({ dispose() {} }) } });
  t.after(close);
  for (const tool of tools.values()) {
    // These are Bitwarden lookup keys, not optional Relay idempotency keys.
    assert.equal(tool.input.required?.includes('key') ?? false, ['relay_secret_browser_fill', 'relay_secret_get'].includes(tool.name), tool.name);
  }
  const context = { sessionID: 'session', messageID: 'assistant' }, invoke = (name, input) => tools.get(name).execute(input, context);
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  await invoke('relay_owner_message', { body: 'Ready' });
  assert.match(requests.at(-1).input.key, uuid);
  await invoke('relay_headless_revoke', { payload: { id: 'grant', expectedRevision: 1 } });
  assert.match(requests.at(-1).input.key, uuid);
  await invoke('relay_work_ask', { key: 'original-key', prompt: 'Which result?' });
  assert.equal(requests.at(-1).input.key, 'original-key');
  await invoke('relay_headless_task', { operation: 'task.create', source: { namespace: 'job', externalId: 'new' }, payload: { title: 'Result' } });
  assert.match(requests.at(-1).input.key, uuid);
  assert.equal(requests.at(-1).input.payload.key, requests.at(-1).input.key);
  for (const [sessionID, hasProvision, shouldHint] of [['unrelated', false, false], ['session', false, false], ['session', true, true]]) {
    provisioned = hasProvision;
    const event = { sessionID, system: [] };
    await hooks.get('context')(event);
    assert.equal(event.system.some(part => part.text.includes('relay_interactive_context')), shouldHint);
  }
});
