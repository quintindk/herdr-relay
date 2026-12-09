import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendStore } from '../src/backend-store.mjs';
import { NodeJournal } from '../src/node-journal.mjs';
import { NativeReceivers } from '../src/native-receivers.mjs';
import { tickNode, submitNodeResult } from '../src/node-execution.mjs';
import { NativeOpenCodeV2, observeV2 } from '../packages/opencode-relay/native.mjs';

test('node retries backend admission but never resends an uncertain native prompt', async () => {
  const backend = new BackendStore(':memory:');
  const owner = backend.authenticate(backend.bootstrap().token);
  const command = (actor, key, action, payload) => backend.command(actor, { key, action, payload });
  command(owner, 'node', 'node.enrol', { id: 'node', name: 'Node' });
  const node = backend.authenticate(backend.enrolCredential(owner, 'node', 'credential').token);
  command(node, 'agent', 'agent.register', { id: 'agent', nodeId: 'node', name: 'Agent', mode: 'headless' });
  command(owner, 'task', 'task.create', { id: 'task', title: 'Work' });
  command(owner, 'request', 'execution.request', { id: 'execution', taskId: 'task', taskRevision: 1, targetAgentId: 'agent', instructions: 'Do work' });
  const journal = new NodeJournal(':memory:', { nodeId: 'node', instanceId: backend.instance });
  let messages = [], sends = 0, lost = true;
  const api = async (method, path, body) => {
    if (method === 'GET' && path === '/v1/snapshot') return backend.snapshot();
    if (method === 'GET' && path.startsWith('/v1/executions/')) return backend.get('execution', path.split('/').at(-1));
    if (method === 'GET' && path.startsWith('/v1/tasks/')) return backend.get('task', path.split('/').at(-1));
    if (method === 'GET') return backend.events({ cursor: new URL(path, 'http://local').searchParams.get('cursor') ?? undefined });
    const result = backend.command(node, body);
    if (body.action === 'execution.admit' && lost) { lost = false; throw new Error('lost admission reply'); }
    return result;
  };
  const binding = { id: 'binding', native: { snapshot: async () => ({ idle: true, messages, inbox: [] }),
    send: async invocation => { sends++; messages = [{ id: invocation.messageId }]; throw new Error('lost native reply'); } },
  observe: () => ({ state: 'finished', outcome: 'succeeded', messageId: 'terminal' }) };
  try {
    await assert.rejects(tickNode(journal, api, async () => binding), /lost admission reply/);
    await tickNode(journal, api, async () => binding);
    assert.equal(sends, 1);
    assert.equal(journal.work('execution').state, 'uncertain');
    await tickNode(journal, async () => { throw new Error('backend offline'); }, async () => binding);
    assert.equal(sends, 1);
    assert.equal(journal.work('execution').state, 'native_finished');
    submitNodeResult(journal, 'execution', { candidate: 'sha256:result', summary: 'Done' });
    await journal.flush(api);
    assert.equal(backend.get('execution', 'execution').state, 'completed');
  } finally { journal.close(); backend.close(); }
});

test('node admits interactive work with passive TUI shell output queued and observes the flushed turn without conflict', async t => {
  const backend = new BackendStore(':memory:');
  const journal = new NodeJournal(':memory:', { nodeId: 'node', instanceId: backend.instance });
  t.after(() => { journal.close(); backend.close(); });
  const owner = backend.authenticate(backend.bootstrap().token);
  const command = (key, action, payload) => backend.command(owner, { key, action, payload });
  command('node', 'node.enrol', { id: 'node', name: 'Node' });
  const node = backend.authenticate(backend.enrolCredential(owner, 'node', 'credential').token);
  const identity = { sessionId: 'ses_chat', projectId: 'project', directory: '/workspace', createdAt: 1 };
  const receivers = new NativeReceivers(journal);
  const agent = receivers.enrol({ name: 'Agent', directory: identity.directory, transport: 'tools' });
  command('agent', 'agent.enrol', { id: agent.id, nodeId: 'node', name: agent.name, directory: identity.directory });
  const attachment = receivers.prepare({ agentId: agent.id, identity, url: 'http://127.0.0.1:4096', authFile: '/workspace/auth.json',
    expectedGeneration: 0, key: 'attach' });
  receivers.confirm(attachment, backend.command(owner, attachment.command));
  command('task', 'task.create', { id: 'task', title: 'Work' });
  const requested = command('request', 'execution.request', { id: 'execution', taskId: 'task', taskRevision: 1,
    targetAgentId: agent.id, instructions: 'Do work' });
  assert.equal(requested.state, 'requested');

  const metadata = { source: 'shell', shellID: 'sh_pull', state: 'completed' };
  const shell = { id: 'shell-message', type: 'shell', shellID: metadata.shellID, status: 'exited', command: 'git pull' };
  const messages = [shell];
  const inbox = [{ type: 'synthetic', payload: { text: 'Already up to date.', metadata } }];
  const session = { id: identity.sessionId, projectID: identity.projectId, location: { directory: identity.directory }, time: { created: identity.createdAt } };
  let sends = 0;
  const native = new NativeOpenCodeV2({
    session: { get: async () => session, active: async () => ({}), inbox: { list: async () => inbox },
      prompt: async ({ id, text, metadata: promptMetadata }) => {
        sends++;
        const [output] = inbox.splice(0);
        messages.push({ id: 'shell-output', type: 'synthetic', ...output.payload },
          { id, type: 'user', text, metadata: promptMetadata }, { id: 'terminal', type: 'idle', outcome: 'succeeded' });
      } },
    message: { list: async ({ order }) => ({ data: order === 'desc' ? messages.toReversed() : messages.slice(), cursor: {} }) },
  }, identity);
  const binding = { ...receivers.resolve(agent.id), interactive: true, native, observe: observeV2 };
  const api = async (method, path, body) => {
    if (method === 'POST') return backend.command(node, body);
    if (path === '/v1/snapshot') return backend.snapshot();
    if (path.startsWith('/v1/events')) return backend.events({ cursor: new URL(path, 'http://local').searchParams.get('cursor') ?? undefined });
    const [collection, id] = path.slice('/v1/'.length).split('/');
    return backend.get({ executions: 'execution', tasks: 'task' }[collection], id);
  };

  await tickNode(journal, api, async () => binding);
  assert.equal(backend.get('execution', 'execution').state, 'accepted');
  assert.equal(sends, 1);
  const work = journal.work('execution');
  assert.equal(work.invocation.interactive, true);
  assert.deepEqual(work.invocation.priorMessageIds, [shell.id]);
  assert.deepEqual(work.invocation.priorShellIds, [shell.shellID]);
  assert.equal(work.state, 'native_finished');
  assert.equal(work.observation.state, 'finished');
  assert.equal(work.observation.outcome, 'succeeded');
  assert.equal(work.observation.messageId, 'terminal');
  assert.deepEqual(work.observation.interaction.inputIds, []);
});

test('offline monitor expiry interrupts only an explicit owned binding and retains publication intent', async () => {
  const journal = new NodeJournal(':memory:', { nodeId: 'node', instanceId: 'backend' });
  const invocation = { runId: 'run', messageId: 'message', prompt: 'Monitor', priorMessageIds: [] };
  journal.save({ id: 'execution', state: 'observing', bindingId: 'binding', invocation,
    execution: { id: 'execution', targetNodeId: 'node', targetAgentId: 'agent', revision: 2, state: 'accepted', runId: 'run',
      cancellationRequested: false, monitor: { startsAt: '2020-01-01T00:00:00Z', endsAt: '2020-01-01T01:00:00Z', intervalSec: 1 } } });
  let interrupts = 0;
  const binding = { id: 'binding', native: { snapshot: async () => ({ messages: [], idle: false, inbox: [] }) },
    interrupt: async () => { interrupts++; }, observe: () => ({ state: 'observed' }) };
  try {
    await tickNode(journal, async () => { throw new Error('offline'); }, async () => binding);
    assert.equal(interrupts, 1);
    assert.equal(journal.work('execution').monitorExpiredLocally, true);
    assert.equal(journal.receipt('monitor-end:execution').state, 'pending');
    await tickNode(journal, async () => { throw new Error('offline'); }, async () => binding);
    assert.equal(interrupts, 1);
  } finally { journal.close(); }
});
