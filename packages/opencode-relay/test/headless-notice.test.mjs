import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import plugin from '../server.mjs';
import { BackendStore } from '../../../src/backend-store.mjs';
import { NodeJournal } from '../../../src/node-journal.mjs';
import { startNodeService } from '../../../src/node-service.mjs';
import { tickAgentNotices } from '../../../src/node-notices.mjs';
import { headlessNoticeTools } from '../../../src/headless-permissions.mjs';

test('the plugin context hook handles idle managed notice turns and enables peer replies without MCP or shell', async t => {
  const root = mkdtempSync('/tmp/opencode/headless-notice-'), store = new BackendStore(':memory:');
  const owner = store.authenticate(store.bootstrap().token);
  const cmd = (actor, key, action, payload) => store.command(actor, { key, action, payload });
  cmd(owner, 'node', 'node.enrol', { id: 'node', name: 'Node' });
  const node = store.authenticate(store.enrolCredential(owner, 'node', 'node-token').token);
  cmd(owner, 'peer', 'agent.enrol', { id: 'peer', nodeId: 'node', name: 'Peer', directory: root });
  cmd(owner, 'attach', 'agent.attach', { id: 'peer', directory: root, expectedBindingRevision: 0, conversationId: 'ses_peer', bindingId: 'binding-peer' });
  const worker = { agentId: 'headless', headlessSetupId: 'setup', sessionId: 'ses_worker', socketPath: join(root, 'node.sock'), token: 'fixture-worker' };
  const model = { providerID: 'fixture', id: 'model' }, bindingId = 'binding-worker';
  const setup = { id: worker.headlessSetupId, agentId: worker.agentId, sessionId: worker.sessionId, directory: root, bindingId, state: 'ready' };
  const activeBinding = { id: bindingId, agentId: worker.agentId, headlessSetupId: setup.id, identity: { sessionId: worker.sessionId } };
  const grant = { model, permissions: { mcp: true, shell: true } };
  store.save('agent', { id: worker.agentId, nodeId: node.id, ownerId: owner.id, name: 'Headless', mode: 'headless', headlessSetupId: setup.id,
    conversationId: worker.sessionId, bindingId, revision: 1 });
  const journal = new NodeJournal(':memory:', { nodeId: node.id, instanceId: store.instance });
  const api = async (method, path, body) => {
    if (method === 'POST' && path === '/v1/commands') return store.command(node, body);
    if (path === `/v1/headless_setups/${setup.id}/authority`) return { setup, grant };
    if (method === 'GET' && path === `/v1/memories/boot-context?agentId=${worker.agentId}`) {
      return { effectiveMemoryInject: 'pinned', block: '- Shared memory' };
    }
    if (path.startsWith('/v1/messages/')) return store.get('message', path.split('/').at(-1));
    assert.fail(`Unexpected API request: ${method} ${path}`);
  };
  const service = await startNodeService({ journal, api, socketPath: worker.socketPath, workers: [worker],
    resolveActiveBinding: id => id === worker.agentId ? activeBinding : null, getBackendFeatures: () => ({ agentMessageReplies: true }) });
  t.after(async () => { await service.close(); journal.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const contextFile = join(root, 'worker.json'); writeFileSync(contextFile, JSON.stringify(worker), { mode: 0o600 });
  const tools = new Map(), hooks = new Map(), permissions = [];
  const hook = async (name, fn) => { hooks.set(name, fn); return { dispose() {} }; };
  const close = await plugin.setup({ options: { workerContextFile: contextFile }, location: { directory: root },
    session: { hook, update: async input => permissions.push(input.permissions), get: async () => ({ id: worker.sessionId, location: { directory: root }, model }) },
    tool: { hook, transform: async fn => { fn({ add: tool => tools.set(tool.name, tool) }); return { dispose() {} }; } },
    provider: { get: async () => ({ data: { integrationID: 'provider' } }) }, model: { list: async () => ({ data: [model] }) },
    integration: { connection: { active: async () => ({ type: 'env' }) } }, rpc: { register: async () => ({ dispose() {} }) },
  });
  t.after(close);
  const peer = cmd(node, 'peer-message', 'message.send', { id: 'incoming', senderAgentId: 'peer', recipientAgentId: worker.agentId,
    body: 'Please reply once.', replyPolicy: 'once', sourceConversationId: 'ses_peer', sourceBindingRevision: 1 });
  const ownerMessage = cmd(owner, 'owner-message', 'message.send', { id: 'owner-incoming', recipientAgentId: worker.agentId, body: 'Owner update.' });
  journal.reconcileSnapshot(store.snapshot());
  const run = { sessionID: worker.sessionId };
  const available = ['relay_message_send', 'relay_owner_message', 'relay_agents', 'relay_cli', 'relay_interactive_spawn',
    'relay_memory_put', 'relay_memory_search', 'relay_memory_list', 'relay_memory_delete'];
  const denied = ['relay_mcp_call', 'relay_mcp_tools', 'relay_shell_call', 'relay_headless_permissions', 'relay_review_child', 'connector_fetch',
    'read', 'glob', 'grep', 'skill', 'external_directory', 'write', 'edit', 'shell', 'mcp', 'execute'];
  await tickAgentNotices(journal, api, async () => ({ ...activeBinding, observe: () => ({ state: 'finished', outcome: 'succeeded' }),
    native: { snapshot: async () => ({ idle: true, inbox: [], messages: [] }), send: async invocation => {
      const event = { ...run, system: [], model, messages: [{ id: invocation.messageId, role: 'user', content: [{ type: 'text', text: invocation.prompt }] }],
        tools: Object.fromEntries([...available, ...denied].map(id => [id, tools.get(id) ?? {}])) };
      await hooks.get('context')(event);
      assert.deepEqual(Object.keys(event.tools), available);
      assert.equal(event.system.length, 2, 'an idle notice gets memory instructions but must not start the scheduled job');
      assert.match(event.system[0].text, /^Operational memory:/);
      assert.deepEqual(event.system[1], { type: 'text', text: '- Shared memory' });
      assert.deepEqual(permissions.at(-1), [{ action: '*', resource: '*', effect: 'deny' },
        ...headlessNoticeTools.map(action => ({ action, resource: '*', effect: 'allow' }))]);
      if (invocation.prompt.includes(peer.body)) {
        const reply = await event.tools.relay_message_send.execute({ key: 'peer-reply', recipientAgentId: 'peer', replyToMessageId: peer.id,
          body: 'Headless reply.' }, run);
        assert.equal(JSON.parse(reply.content).state, 'recorded');
        for (const [id, input] of [['relay_mcp_tools', {}], ['relay_shell_call', { command: 'true' }], ['relay_review_child', { payload: { id: 'child', decision: 'accept' } }]])
          await assert.rejects(tools.get(id).execute(input, run), { code: 'work_ambiguous' });
      }
    } },
  }));
  assert.equal(permissions.length, 2);
  assert.equal(store.get('message', ownerMessage.id).state, 'delivered');
  const delivered = store.get('message', peer.id);
  assert.equal(delivered.state, 'delivered');
  assert.equal(store.get('message', delivered.replyMessageId).body, 'Headless reply.');
  assert.equal(store.all('execution').length, 0);
});
