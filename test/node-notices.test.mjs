import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { BackendStore } from '../src/backend-store.mjs';
import { tickAutomation } from '../src/node-automation.mjs';
import { tickNode } from '../src/node-execution.mjs';
import { DEFAULT_NOTICE_OBSERVATION_TIMEOUT_MS, NodeJournal } from '../src/node-journal.mjs';
import { tickAgentNotices } from '../src/node-notices.mjs';
import { NodeRunResultMessages } from '../src/node-run-result-messages.mjs';
import { NativeOpenCodeV2, observeV2 } from '../packages/opencode-relay/native.mjs';
import { installLocalSchedule } from '../src/node-schedules.mjs';
import { inspectDatabase } from '../src/upgrade-safety.mjs';

test('addressed question delivers one bounded initiating-agent turn and refuses resend after lost native reply', async () => {
  const journal = new NodeJournal(':memory:', { nodeId: 'desktop', instanceId: 'backend' });
  const question = { id: 'q', revision: 1, taskId: 'task', prompt: 'Which region?', status: 'open', addressedTo: { type: 'agent', id: 'initiator' } };
  journal.consume({ cursor: 'cursor', items: [{ id: 'event', type: 'question.ask', entityId: 'q', revision: 1, data: question }] });
  const sends = [];
  let idle = false;
  const binding = { id: 'binding', native: { snapshot: async () => ({ idle, messages: [], inbox: [] }),
    send: async invocation => { sends.push(invocation); throw new Error('lost reply'); } }, observe: () => ({ state: 'finished', outcome: 'succeeded' }) };
  try {
    const pending = JSON.parse(journal.db.prepare('SELECT data FROM notices').get().data);
    assert.equal(pending.kind, 'question');
    // A queued question persisted by an older node still gets a notice tag.
    const { kind, ...legacy } = pending;
    journal.db.prepare('UPDATE notices SET data=? WHERE id=?').run(JSON.stringify(legacy), legacy.id);
    await tickAgentNotices(journal, async () => question, async () => binding);
    assert.equal(sends.length, 0);
    idle = true;
    await tickAgentNotices(journal, async () => question, async () => binding);
    await tickAgentNotices(journal, async () => question, async () => binding);
    assert.equal(sends.length, 1);
    assert.equal(sends[0].noticeKind, 'question');
    assert.equal(journal.db.prepare('SELECT state FROM notices').get().state, 'settled');
  } finally { journal.close(); }
});

test('execution completion, failure, and human-addressed question push durable wakeups back to originAgentId', async () => {
  const journal = new NodeJournal(':memory:', { nodeId: 'desktop', instanceId: 'backend' });
  try {
    journal.consume({ cursor: 'c1', items: [
      { id: 'ev-done', type: 'execution.complete', entityId: 'exec-1', revision: 3, data: {
        id: 'exec-1', revision: 3, taskId: 'task-1', targetAgentId: 'worker-1', originAgentId: 'smithers',
        originNodeId: 'desktop', originConversation: 'ses_smithers', state: 'completed',
        result: { candidate: 'branch-a', summary: 'Phase 1 shipped cleanly.' },
      } },
      { id: 'ev-fail', type: 'execution.settle', entityId: 'exec-2', revision: 3, data: {
        id: 'exec-2', revision: 3, taskId: 'task-2', targetAgentId: 'worker-2', originAgentId: 'smithers',
        originNodeId: 'desktop', originConversation: 'ses_smithers', state: 'failed',
        settlement: { outcome: 'failed', evidence: 'Test suite failed.' },
      } },
      { id: 'ev-q', type: 'question.ask', entityId: 'q-human', revision: 1, data: {
        id: 'q-human', revision: 1, executionId: 'exec-3', taskId: 'task-3', requestingAgentId: 'worker-3',
        originAgentId: 'smithers', originNodeId: 'desktop', originConversation: 'ses_smithers',
        prompt: 'Approve production deploy?', status: 'open', addressedTo: { type: 'user', id: 'owner' },
      } },
      // Child executions with parentExecutionId already resume via waiting_children, not notices.
      { id: 'ev-child', type: 'execution.complete', entityId: 'exec-child', revision: 2, data: {
        id: 'exec-child', revision: 2, taskId: 'task-c', targetAgentId: 'worker-1', originAgentId: 'smithers',
        originNodeId: 'desktop', parentExecutionId: 'exec-parent', state: 'completed',
        result: { candidate: 'c', summary: 'Child done' },
      } },
    ] });
    // Snapshot reconciliation must not spam historical outcomes.
    journal.reconcileSnapshot({ instanceId: 'backend', protocol: 'relay/0.2', cursor: 'c2', collections: {
      execution: [{ id: 'exec-old', taskId: 'task-old', targetAgentId: 'worker-1', originAgentId: 'smithers',
        originNodeId: 'desktop', originConversation: 'ses_smithers', state: 'completed', revision: 5,
        result: { candidate: 'old', summary: 'Old history' } }],
    } });
    const notices = journal.db.prepare('SELECT id, data FROM notices ORDER BY rowid').all().map(r => JSON.parse(r.data));
    assert.equal(notices.length, 3);
    const sends = [];
    const binding = { id: 'smithers-binding', conversationId: 'ses_smithers',
      native: { snapshot: async () => ({ idle: true, messages: [], inbox: [] }),
        send: async invocation => { sends.push(invocation); } },
      observe: () => ({ state: 'finished', outcome: 'succeeded' }) };
    await tickAgentNotices(journal, async () => assert.fail('Outcome/question push notices need no extra GET'), async id => id === 'smithers' ? binding : null);
    assert.equal(sends.length, 3);
    assert.match(sends[0].prompt, /exec-1.*completed/);
    assert.match(sends[0].prompt, /Phase 1 shipped cleanly/);
    assert.match(sends[1].prompt, /exec-2.*failed/);
    assert.match(sends[1].prompt, /Test suite failed/);
    assert.match(sends[2].prompt, /worker-3.*Approve production deploy/s);
    const states = journal.db.prepare('SELECT state FROM notices').all().map(r => r.state);
    assert.deepEqual(states, ['settled', 'settled', 'settled']);
  } finally { journal.close(); }
});

const startedAt = Date.parse('2026-12-08T09:00:00Z');
const timeoutAt = startedAt + DEFAULT_NOTICE_OBSERVATION_TIMEOUT_MS;
const unconfirmed = { state: 'uncertain', reason: 'message_not_observed' };
const finished = { state: 'finished', outcome: 'succeeded', messageId: 'terminal' };

function outcomeNotice(journal, patch = {}) {
  const notice = { id: 'earlier', state: 'observing', kind: 'execution_outcome', agentId: 'agent',
    bindingId: 'binding', nativeConversationId: 'chat', invocation: { messageId: 'msg_earlier',
      createdAt: new Date(startedAt).toISOString() }, ...patch };
  journal.db.prepare('INSERT INTO notices VALUES (?,?,?)').run(notice.id, notice.state, JSON.stringify(notice));
  return notice;
}

test('notice delivery settles after OpenCode flushes verified passive shell output before the notice prompt', async t => {
  const journal = new NodeJournal(':memory:', { nodeId: 'node', instanceId: 'backend' });
  t.after(() => journal.close());
  outcomeNotice(journal, { state: 'pending', invocation: undefined, executionId: 'execution', outcome: 'completed' });
  const metadata = { source: 'shell', shellID: 'sh_pull', state: 'completed' };
  const messages = [{ id: 'shell', type: 'shell', shellID: metadata.shellID, status: 'exited' }];
  const inbox = [{ type: 'synthetic', payload: { text: 'Already up to date.', metadata } }];
  const identity = { sessionId: 'chat', projectId: 'project', directory: '/workspace', createdAt: 1 };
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
    message: { list: async () => ({ data: messages.slice(), cursor: {} }) },
  }, identity);
  const binding = { id: 'binding', identity, native, observe: observeV2 };
  const tick = () => tickAgentNotices(journal, async () => assert.fail('Outcome notices need no backend request'), async () => binding);
  await tick();
  const notice = JSON.parse(journal.db.prepare('SELECT data FROM notices').get().data);
  assert.deepEqual(notice.invocation.priorShellIds, [metadata.shellID]);
  assert.notEqual(notice.invocation.interactive, true);
  assert.equal(notice.state, 'settled');
  assert.equal(notice.error, null);
  assert.deepEqual(notice.observation, finished);
  await tick();
  assert.equal(sends, 1);
});

function noticeFixture(t, state = 'observing', kind) {
  const backend = kind === 'execution' ? new BackendStore(':memory:') : null;
  if (backend) t.after(() => backend.close());
  const journal = new NodeJournal(':memory:', { nodeId: 'node', instanceId: backend?.instance ?? 'backend' });
  t.after(() => journal.close());
  outcomeNotice(journal, { state, error: state === 'uncertain' ? 'native_delivery_uncertain' : null });
  const sends = [], snapshot = { idle: true, inbox: [], messages: [] };
  const f = { backend, journal, sends, snapshot, clock: startedAt, observation: unconfirmed };
  const binding = { id: 'binding', agentId: 'agent', identity: { sessionId: 'chat' },
    native: { snapshot: async () => snapshot, send: async invocation => { sends.push(invocation); return { id: invocation.messageId }; } },
    observe: (_snapshot, invocation) => invocation.messageId === 'msg_earlier' ? f.observation : finished };
  f.resolve = async () => binding;
  f.tick = () => tickAgentNotices(journal, async () => assert.fail('Outcome notices need no backend request'), f.resolve, { clock: () => f.clock });
  f.notice = (id = 'earlier') => JSON.parse(journal.db.prepare('SELECT data FROM notices WHERE id=?').get(id).data);
  return f;
}

test('an unconfirmed execution outcome only expires after the timeout and when the chat is idle with an empty inbox', async t => {
  const f = noticeFixture(t);
  f.clock = timeoutAt - 1;
  await f.tick();
  assert.equal(f.notice().state, 'observing');
  f.clock = timeoutAt + 1;
  f.snapshot.idle = false;
  await f.tick();
  assert.equal(f.notice().state, 'observing');
  f.snapshot.idle = true;
  f.snapshot.inbox = [{ id: 'queued' }];
  await f.tick();
  assert.equal(f.notice().state, 'observing');
  f.snapshot.inbox = [];
  await f.tick();
  assert.equal(f.notice().state, 'expired');
  assert.equal(f.notice().error, 'native_observation_timeout');
  assert.deepEqual(f.notice().observation, unconfirmed);
  await f.tick();
  assert.deepEqual(f.sends, []);
});

test('an uncertain execution outcome that lands returns to observing even after the timeout', async t => {
  const f = noticeFixture(t, 'uncertain');
  f.clock = timeoutAt + 1;
  f.observation = { state: 'observed' };
  await f.tick();
  assert.equal(f.notice().state, 'observing');
  assert.equal(f.notice().error, null);
  f.observation = finished;
  await f.tick();
  assert.equal(f.notice().state, 'settled');
  assert.deepEqual(f.sends, []);
});

const admissions = {
  notice(_t, f) {
    outcomeNotice(f.journal, { id: 'later', state: 'pending', invocation: undefined, executionId: 'later' });
    return f.tick;
  },
  execution(_t, f) {
    const { backend } = f;
    const owner = backend.authenticate(backend.bootstrap().token);
    const cmd = (actor, key, action, payload) => backend.command(actor, { key, action, payload });
    cmd(owner, 'node', 'node.enrol', { id: 'node', name: 'Node' });
    const node = backend.authenticate(backend.enrolCredential(owner, 'node', 'credential').token);
    cmd(node, 'agent', 'agent.register', { id: 'agent', nodeId: 'node', name: 'Agent', mode: 'headless' });
    cmd(owner, 'task', 'task.create', { id: 'task', title: 'Work' });
    cmd(owner, 'request', 'execution.request', { id: 'later', taskId: 'task', taskRevision: 1, targetAgentId: 'agent', instructions: 'Do work' });
    const api = async (method, path, body) => {
      if (method === 'POST') return backend.command(node, body);
      if (path === '/v1/snapshot') return backend.snapshot();
      if (path.startsWith('/v1/executions/')) return backend.get('execution', path.split('/').at(-1));
      if (path.startsWith('/v1/tasks/')) return backend.get('task', path.split('/').at(-1));
      return backend.events({ cursor: new URL(path, 'http://local').searchParams.get('cursor') ?? undefined });
    };
    return () => tickNode(f.journal, api, f.resolve);
  },
  schedule(_t, f) {
    installLocalSchedule(f.journal, { id: 'job', revision: 1, nodeId: 'node', targetAgentId: 'agent', enabled: true,
      at: new Date(startedAt).toISOString(), instructions: 'Run scheduled job' }, startedAt);
    return () => tickAutomation(f.journal, f.resolve, f.clock);
  },
  'run-result delivery'(_t, f) {
    const messages = new NodeRunResultMessages();
    const item = { id: 'report', scheduleId: 'job', occurrenceId: 'occurrence', outcome: 'succeeded', summary: 'Job finished',
      resultDigest: 'result', recipient: { nodeId: 'node', agentId: 'agent', bindingId: 'binding', conversationId: 'chat' } };
    const api = async () => ({ items: [item], epoch: 'epoch' });
    return () => messages.tick(f.journal, api, f.resolve);
  },
};

for (const [kind, makeAdmission] of Object.entries(admissions)) {
  test(`an observing notice fences ${kind} on its binding but expiry releases it immediately`, async t => {
    const f = noticeFixture(t, 'observing', kind);
    const admit = makeAdmission(t, f);
    await admit();
    assert.deepEqual(f.sends, []);
    f.clock = timeoutAt;
    await f.tick();
    assert.equal(f.notice().state, 'expired');
    if (kind !== 'notice') await admit(); // The next admission pass needs no extra notice tick.
    assert.equal(f.sends.length, 1);
    assert.notEqual(f.sends[0].messageId, 'msg_earlier');
  });

  test(`a terminal notice conflict never blocks ${kind} on its binding`, async t => {
    const f = noticeFixture(t, 'conflict', kind);
    await makeAdmission(t, f)();
    assert.equal(f.notice().state, 'conflict');
    assert.equal(f.sends.length, 1);
    assert.notEqual(f.sends[0].messageId, 'msg_earlier');
  });
}

test('an expired notice with a retained native invocation is not an upgrade blocker', t => {
  const root = mkdtempSync('/tmp/opencode/notice-upgrade-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'node.sqlite');
  const journal = new NodeJournal(path, { nodeId: 'node', instanceId: 'backend' });
  try {
    const notice = outcomeNotice(journal);
    assert.deepEqual(inspectDatabase(path, 'node').blockers, [{ kind: 'notice', id: notice.id, state: 'observing' }]);
    journal.db.prepare('UPDATE notices SET state=?,data=? WHERE id=?').run('expired',
      JSON.stringify({ ...notice, state: 'expired', error: 'native_observation_timeout', observation: unconfirmed }), notice.id);
    assert.deepEqual(inspectDatabase(path, 'node').blockers, []);
  } finally { journal.close(); }
});
