import assert from 'node:assert/strict';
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
    assert.deepEqual(repair.input.oneOf[1].required, ['key', 'preparationId', 'expectedRevision', 'previewHash', 'scope']);
    assert.match(repair.description, /permission repair/i);
  } finally { await close(); }
});
