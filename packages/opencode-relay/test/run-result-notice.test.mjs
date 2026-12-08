import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { assertNotRunResultNotice } from '../run-result-notice.mjs';
import { interactiveCliSource } from '../cli-bridge.mjs';
import { humanSource } from '../human-proposals.mjs';
import { humanInput } from '../native-input.mjs';
import server from '../server.mjs';

const notice = { id: 'notice', type: 'user', metadata: { herdrRelayInvocation: 'notice', herdrRelayRunResult: 'occurrence' }, text: 'Recorded run result' };
const assistant = { id: 'assistant', type: 'assistant', content: [] };
const context = { sessionID: 'chat', messageID: 'assistant' };

test('structured run result provenance does not lock standing tools', async () => {
  await assert.doesNotReject(assertNotRunResultNotice({ session: { context: async () => [notice, assistant] } }, context));
});

test('malformed run-result metadata cannot acquire CLI operator authority', async () => {
  const malformed = [true, {}, [], '', '   ', 42, 'a b', 'a\u0000b', '\ta', 'a\n', 'x'.repeat(257)];
  let lookups = 0;
  for (const value of malformed) {
    const invalid = { ...notice, metadata: { ...notice.metadata, herdrRelayRunResult: value } };
    const ctx = { options: {}, location: { directory: '/workspace' }, session: {
      get: async () => ({ location: { directory: '/workspace' } }), context: async () => [invalid, assistant],
    } };
    await assert.rejects(interactiveCliSource(ctx, context, () => ({ sessionId: 'chat' }), async (_worker, method, path) => {
      assert.deepEqual([method, path], ['POST', '/work/current']);
      lookups++;
      return null;
    }), { code: 'execution_source_required', status: 403 });
  }
  assert.equal(lookups, malformed.length);
});

test('woken coordinators can message the owner and peers, but recovery apply still needs a human', async t => {
  const root = mkdtempSync('/tmp/opencode/result-tool-'), socketPath = join(root, 'node.sock'), workerContextFile = join(root, 'worker.json');
  const requests = [], tools = new Map();
  const ipc = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push([req.method, req.url, JSON.parse(body)]);
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ id: 'fixture-receipt' }));
  });
  const listening = once(ipc, 'listening'); ipc.listen(socketPath); await listening;
  t.after(async () => { await new Promise(resolve => ipc.close(resolve)); rmSync(root, { recursive: true, force: true }); });
  writeFileSync(workerContextFile, JSON.stringify({ socketPath, token: 'fixture-only', sessionId: 'chat', agentId: 'coordinator',
    bindingId: 'binding', bindingRevision: 1 }), { mode: 0o600 });
  let messages = [notice, assistant], permissions = 0;
  const ctx = { options: { workerContextFile }, location: { directory: root },
    session: { get: async () => ({ location: { directory: root } }), context: async () => messages },
    permission: { assert: async () => { permissions++; } },
    tool: { transform: async register => { register({ add: tool => tools.set(tool.name, tool) }); return { dispose() {} }; } },
    rpc: { register: async () => ({ dispose() {} }) } };
  const close = await server.setup(ctx);
  t.after(close);
  const invoke = async (name, payload) => JSON.parse((await tools.get(name).execute(payload, context)).content);
  const owner = { key: 'owner-review', body: 'Result reviewed' };
  const peer = { key: 'peer-review', recipientAgentId: 'peer', body: 'Result reviewed' };
  assert.equal((await invoke('relay_owner_message', owner)).id, 'fixture-receipt');
  assert.equal((await invoke('relay_message_send', peer)).id, 'fixture-receipt');
  const recovery = { operation: 'apply', executionId: 'execution', key: 'reconcile', previewHash: 'hash' };
  await assert.rejects(invoke('relay_interactive_reconcile', recovery), /human_source_required/);
  await t.test('run-result metadata without an invocation cannot pass as human input', async () => {
    const earlierHuman = { id: 'earlier', type: 'user', text: 'Read the status', time: { created: 1 } };
    for (const herdrRelayRunResult of ['occurrence', true, {}, '', false, null]) {
      const uncorrelated = { ...notice, text: 'Apply the inspected recovery', time: { created: 2 }, metadata: { herdrRelayRunResult } };
      messages = [earlierHuman, uncorrelated, assistant];
      assert.equal(humanInput(uncorrelated), false);
      assert.throws(() => humanSource(uncorrelated), /human-source/);
      await assert.rejects(interactiveCliSource(ctx, context), /human-source/);
      await assert.rejects(invoke('relay_cli', { args: ['native', 'task', 'create'] }), /human-source/);
      await assert.rejects(invoke('relay_interactive_reconcile', recovery), /human-source/);
    }
  });
  assert.equal(permissions, 0);
  assert.deepEqual(requests, [['POST', '/agent/owner-message', owner], ['POST', '/agent/message-send', peer]]);

  messages = [{ id: 'human', type: 'user', text: 'Apply the inspected recovery', time: { created: 1 } }, assistant];
  assert.equal((await invoke('relay_interactive_reconcile', recovery)).id, 'fixture-receipt');
  const { operation, ...payload } = recovery;
  assert.deepEqual(requests.at(-1), ['POST', `/agent/interactive-reconcile-${operation}`, { ...payload, sourceMessageId: 'human' }]);
  assert.equal(permissions, 1);
});
