import assert from 'node:assert/strict';
import { BackendStore } from '../../src/backend-store.mjs';
import { NodeJournal } from '../../src/node-journal.mjs';
import { tickAutomation } from '../../src/node-automation.mjs';
import { headlessRunAuthority } from '../../src/headless-setup-contract.mjs';

export function headlessCronFixture(t) {
  const store = new BackendStore(':memory:');
  const owner = store.authenticate(store.bootstrap().token);
  const command = (actor, key, action, payload) => store.command(actor, { key, action, payload });
  command(owner, 'node', 'node.enrol', { id: 'node', name: 'Node' });
  const node = store.authenticate(store.enrolCredential(owner, 'node', 'credential').token);
  command(owner, 'coordinator', 'agent.enrol', { id: 'coordinator', nodeId: 'node', name: 'Coordinator', directory: '/work' });
  command(owner, 'attach', 'agent.attach', { id: 'coordinator', expectedBindingRevision: 0, conversationId: 'ses_coordinator', directory: '/work', bindingId: 'coordinator' });
  command(owner, 'grant', 'headless.grant', { id: 'grant', requesterAgentId: 'coordinator', nodeId: 'node', directory: '/work', name: 'Job',
    model: { providerID: 'fixture', id: 'model', integrationID: 'fixture', connectionId: 'fixture' }, permissions: { mcp: true, shell: false },
    contract: '.opencode/skills/job/SKILL.md', schedule: { id: 'job', cron: '* * * * *', timezone: 'Africa/Johannesburg', reviewPolicy: 'none' } });
  const setup = command(node, 'request', 'headless.request', { grantId: 'grant', requesterAgentId: 'coordinator', sourceConversationId: 'ses_coordinator', sourceBindingRevision: 1 });
  const agent = command(node, 'register', 'headless.register', { id: setup.id });
  command(node, 'advertise', 'agent.advertise', { id: agent.id, expectedRevision: agent.revision, availability: 'available', conversationId: setup.sessionId, bindingRevision: 1 });
  const probe = command(node, 'probe', 'headless.probe', { id: setup.id });
  store.save('execution', { ...probe, state: 'completed', result: { candidate: 'headless-readiness' } });
  command(node, 'activate', 'headless.activate', { id: setup.id, receipt: { nativeTerminalId: 'idle', permissionsToolCallId: 'permission', permissions: { mcp: true, shell: false }, accessDigest: 'fixture' } });
  const journal = new NodeJournal(':memory:', { nodeId: 'node', instanceId: store.instance });
  t.after(() => { journal.close(); store.close(); });
  const start = Date.parse('2026-10-20T06:00:00Z');
  const sent = [];
  let offline = false, lose = false;
  const api = async (method, path, body) => {
    if (offline) throw Error('Backend offline');
    if (method === 'POST') {
      if (path === '/v1/headless/read') {
        const { setup } = headlessRunAuthority(store, node, body); return { id: setup.id, sessionId: setup.sessionId };
      }
      const result = store.command(node, body);
      if (body.action === 'schedule.admit' && lose) { lose = false; throw Error('Lost committed acknowledgement'); }
      return result;
    }
    if (path === '/v1/info') return { features: { scheduledHeadlessAdmission: true } };
    const url = new URL(path, 'http://fixture');
    if (url.pathname === '/v1/events') return store.events({ cursor: url.searchParams.get('cursor') ?? undefined });
    if (url.pathname === '/v1/snapshot') return store.snapshot();
    if (url.pathname === '/v1/executions' && url.searchParams.has('limit')) return { items: store.all('execution') };
    const [, , plural, id] = url.pathname.split('/'); return store.get(plural.slice(0, -1), decodeURIComponent(id));
  };
  const binding = { id: setup.bindingId, headlessSetupId: setup.id, identity: { sessionId: setup.sessionId },
    native: { snapshot: async () => ({ idle: true, inbox: [], messages: [] }), send: async invocation => {
      const work = journal.works().find(item => item.execution.runId === invocation.runId);
      sent.push(work?.id);
      assert.ok(work, 'A native prompt must have a matching journal invocation');
      const authority = headlessRunAuthority(store, node, { executionId: work.id, runId: work.execution.runId });
      assert.equal(authority.execution.taskId, null, 'Ordinary cron runs do not create human tasks');
    } }, observe: () => ({ state: 'observed' }) };
  journal.consume(store.events());
  const tick = clock => tickAutomation(journal, async () => binding, clock, api);
  return { store, node, owner, command, journal, setup, binding, api, tick, start, sent, sends: () => sent.length,
    offline: value => { offline = value; }, lose: () => { lose = true; } };
}
