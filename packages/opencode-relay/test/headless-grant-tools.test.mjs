import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHeadlessGrantTools } from '../headless-grant-tools.mjs';

test('plugin grant methods use the existing agent connector, not CLI or owner context', async () => {
  const tools = [], calls = [], worker = { sessionId: 'session', agentId: 'coordinator', token: 'fixture' };
  const messages = [{ id: 'human', type: 'user', text: 'Manage this grant', time: { created: 1 } }, { id: 'assistant', type: 'assistant' }];
  const context = { sessionID: 'session', messageID: 'assistant' };
  registerHeadlessGrantTools({ add: tool => tools.push(tool) }, { options: {}, location: { directory: '/workspace' }, session: {
    get: async () => ({ location: { directory: '/workspace' } }), context: async () => messages,
  } }, {
    connection: (_options, sessionId) => { assert.equal(sessionId, 'session'); return worker; },
    request: async (...args) => { calls.push(args); return { state: 'recorded', receipt: { state: 'active' } }; },
  });
  const grant = tools.find(tool => tool.name === 'relay_headless_grant');
  assert.equal(grant.input.properties.payload.required.includes('requesterAgentId'), false);
  assert.equal(grant.input.properties.payload.required.includes('nodeId'), false);
  const input = { key: 'once', payload: { id: 'grant' } };
  await grant.execute(input, context);
  assert.deepEqual(calls[0], [worker, 'POST', '/agent/headless-grant', input]);
  await tools.find(tool => tool.name === 'relay_headless_revoke').execute({ key: 'revoke', payload: { id: 'grant', expectedRevision: 1 } }, context);
  assert.equal(calls[1][2], '/agent/headless-revoke');
});

test('grant registration exposes no manual connection-rebind tool or compatibility alias', () => {
  const tools = [];
  registerHeadlessGrantTools({ add: tool => tools.push(tool) }, { options: {} });
  assert.deepEqual(tools.map(tool => tool.name), ['relay_headless_grant', 'relay_headless_revoke']);
});

const human = { id: 'human', type: 'user', text: 'Start the delegated work.', time: { created: 1 } };
const assistant = { id: 'assistant', type: 'assistant' };
const matrix = { herdrRelayMatrixChat: true, matrixRoomId: '!room:test', matrixSender: '@owner:test' };
const matrixOwner = { ...human, metadata: { ...matrix, matrixOwnerOriginated: true } };
const background = '<background-result kind="subagent">Delegated work completed.</background-result>';
const wake = { id: 'wake', type: 'synthetic', text: background };
const markedWake = { ...wake, metadata: { source: 'subagent' } };
const delegate = (id, result) => [
  { id: `tool-${id}`, type: 'assistant', finish: 'tool-calls', content: [{ type: 'tool', name: 'subagent' }] },
  { id: `finished-${id}`, type: 'assistant', finish: 'stop', time: { created: 2, completed: 3 } },
  { id: `idle-${id}`, type: 'idle', outcome: 'succeeded' },
  { ...result, id: `wake-${id}` },
];

function fixture(messages) {
  const context = { sessionID: 'session', messageID: 'assistant' };
  const worker = { sessionId: 'session', agentId: 'coordinator', token: 'fixture' };
  const ctx = { options: {}, location: { directory: '/workspace' }, session: {
    get: async () => ({ location: { directory: '/workspace' } }), context: async () => messages,
  } };
  const tools = [], calls = [], response = { state: 'recorded' };
  registerHeadlessGrantTools({ add: tool => tools.push(tool) }, ctx, {
    connection: (_options, sessionId) => { assert.equal(sessionId, context.sessionID); return worker; },
    request: async (...args) => { calls.push(args); return response; },
  });
  return { calls, worker, response, invoke: (operation, input) =>
    tools.find(tool => tool.name === `relay_headless_${operation}`).execute(input, context) };
}

const grant = { payload: { id: 'grant' } };
const revoke = { key: 'revoke-once', payload: { id: 'grant', expectedRevision: 1 } };

for (const [label, messages] of [
  ['direct human turn', [human, assistant]],
  ['source-marked subagent wake-up', [human, ...delegate(1, { ...markedWake, text: 'Delegated work completed.' }), assistant]],
  ['text-only subagent wake-up before the host appends the assistant', [human, ...delegate(1, wake)]],
  ['chained subagent wake-ups', [human, ...delegate(1, markedWake), ...delegate(2, wake), assistant]],
  ['Matrix owner turn with a wake-up', [matrixOwner, ...delegate(1, markedWake), assistant]],
  ['synthetic user wake-up', [human, ...delegate(1, { type: 'user', synthetic: true, text: background }), assistant]],
  ['metadata-marked synthetic user wake-up', [human, ...delegate(1, { type: 'user', metadata: { synthetic: true }, text: background }), assistant]],
  ['synthetic text-part wake-up', [human, ...delegate(1, { type: 'user', parts: [{ type: 'text', text: background, synthetic: true }] }), assistant]],
]) {
  test(`grant and revoke accept: ${label}`, async () => {
    const { calls, worker, response, invoke } = fixture(messages);
    for (const [operation, input] of [['grant', grant], ['revoke', revoke]]) {
      assert.deepEqual(JSON.parse((await invoke(operation, input)).content), response);
    }
    assert.equal(calls.length, 2);
    const key = calls[0][3].key;
    assert.match(key, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
    assert.deepEqual(calls, [
      [worker, 'POST', '/agent/headless-grant', { ...grant, key }],
      [worker, 'POST', '/agent/headless-revoke', revoke],
    ]);
  });
}

for (const [label, message] of [
  ['legacy unmarked Matrix turn', { ...human, metadata: matrix }],
  ['Matrix peer hop', { ...human, metadata: { ...matrix, matrixOwnerOriginated: false, source: 'relay_matrix_peer' } }],
  ['Matrix peer with a forged owner marker', { ...human, metadata: { ...matrixOwner.metadata, source: 'relay_matrix_peer' } }],
  ['Relay peer notice', { ...human, metadata: { herdrRelayNotice: 'message' } }],
  ['Relay run-result notice', { ...human, metadata: { herdrRelayNotice: 'run_result', herdrRelayRunResult: 'occurrence' } }],
  ['unrelated synthetic prompt', { ...wake, text: 'Unrelated request' }],
  ['unrelated synthetic user prompt', { ...human, synthetic: true }],
]) {
  test(`grant and revoke reject despite a subsequent wake-up: ${label}`, async () => {
    const { calls, invoke } = fixture([human, { ...message, id: 'other' }, ...delegate(1, wake), assistant]);
    await assert.rejects(invoke('grant', grant), { code: 'human_source_required', status: 403 });
    await assert.rejects(invoke('revoke', revoke), { code: 'human_source_required', status: 403 });
    assert.deepEqual(calls, []);
  });
}
