import assert from 'node:assert/strict';
import test from 'node:test';
import { NodeJournal } from '../src/node-journal.mjs';
import { tickAgentNotices } from '../src/node-notices.mjs';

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
