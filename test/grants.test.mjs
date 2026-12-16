import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendStore } from '../src/backend-store.mjs';
import { bootstrapNode } from '../src/node-bootstrap.mjs';
import { issueGrantApprovalSession } from '../src/grants.mjs';
import { agentDeletionPreview } from '../src/agent-lifecycle.mjs';

function fixture(t) {
  const store = new BackendStore(':memory:'); t.after(() => store.close());
  const owner = store.authenticate(store.bootstrap().token), actors = {}, operators = {};
  const command = (actor, key, action, payload) => store.command(actor, { key, action, payload });
  for (const id of ['source', 'destination']) {
    const bundle = bootstrapNode(store, owner, { key: id, id, name: id, mode: 'roots', roots: ['/work'], maxAgents: 25 });
    actors[id] = store.authenticate(bundle.nodeToken); operators[id] = store.authenticate(bundle.operatorToken);
  }
  command(operators.source, 'agent', 'agent.enrol', { id: 'mason', name: 'Mason', nodeId: 'source', directory: '/work/project' });
  command(operators.source, 'attach', 'agent.attach', { id: 'mason', expectedBindingRevision: 0, conversationId: 'ses_mason', directory: '/work/project', bindingId: 'mason-binding' });
  const uiSession = issueGrantApprovalSession(store, operators.source, { terminalId: 'human-terminal' });
  const ui = store.authenticate(uiSession.token);
  const prepare = (id, extra = {}) => command(actors.source, `prepare-${id}`, 'interactive.request', { id, nodeId: 'destination', requesterAgentId: 'mason',
    sourceConversationId: 'ses_mason', sourceBindingRevision: 1, directory: `/work/${id}`, name: id, createDirectory: true, ...extra });
  return { store, owner, actors, operators, ui, uiSession, command, prepare };
}

test('trusted-root requests auto-approve without Grants UI trips and reuse the trusted grant', t => {
  const f = fixture(t);
  const first = f.prepare('analysis');
  assert.equal(first.state, 'requested');
  assert.equal(first.permissionRequest, undefined);
  assert.equal(f.store.all('grant_request').length, 0);
  const grant = f.store.get('provision_grant', first.grantId);
  assert.equal(grant.autoTrustedRoot, true);
  assert.equal(grant.managed, true);
  assert.equal(grant.maxAgents, 25);
  const second = f.prepare('another');
  assert.equal(second.state, 'requested');
  assert.equal(second.grantId, first.grantId);
  assert.equal(f.store.all('provision_grant').length, 1);
});

test('folders outside trusted node roots and maxAgents above node ceiling are still refused', t => {
  const f = fixture(t);
  assert.throws(() => f.prepare('outside', { directory: '/outside/repo' }), { code: 'grant_scope_outside_node' });
  assert.throws(() => f.prepare('over-cap', { permissionScope: { maxAgents: 26 } }), { code: 'invalid_grant_scope' });
  assert.equal(f.store.all('provision_request').length, 0);
});

test('deleting an unused agent revokes only its automatic trusted-root grant', t => {
  const f = fixture(t);
  const request = f.prepare('analysis');
  const automatic = f.store.get('provision_grant', request.grantId);
  const explicit = f.store.save('provision_grant', { ...automatic, id: 'explicit', autoTrustedRoot: false });
  const unrelated = f.store.save('provision_grant', { ...automatic, id: 'unrelated', requesterAgentId: 'other' });
  const agent = f.store.get('agent', 'mason');
  const remove = () => f.command(f.owner, 'delete', 'agent.delete', { id: agent.id, expectedRevision: agent.revision, reason: 'Remove unused agent' });
  assert.deepEqual(agentDeletionPreview(f.store, agent).blockers, [
    { kind: 'provision_grant', ids: [explicit.id] }, { kind: 'pending_preparations', ids: [request.id] },
  ]);
  assert.throws(remove, { code: 'agent_in_use' });
  f.store.changed('provision_grant', explicit, { state: 'revoked' });
  f.store.changed('provision_request', request, { state: 'cancelled' });
  assert.equal(agentDeletionPreview(f.store, agent).eligible, true);
  assert.ok(remove().deletedAt);
  assert.equal(f.store.get('provision_grant', automatic.id).state, 'revoked');
  assert.equal(f.store.get('provision_grant', unrelated.id).state, 'active');
});

test('human can still create and revoke explicit standing grants; non-owners cannot mint approval sessions', t => {
  const f = fixture(t);
  assert.throws(() => issueGrantApprovalSession(f.store, f.actors.source, { terminalId: 'agent' }), { code: 'forbidden' });
  assert.throws(() => f.command(f.ui, 'unrelated', 'node.enrol', { id: 'bad', name: 'Bad' }), { code: 'forbidden' });
  const grant = f.command(f.ui, 'create-standing', 'grant.create', { id: 'standing', requesterAgentId: 'mason', nodeId: 'destination',
    scope: { mode: 'roots', roots: ['/work'], profiles: ['build'], allowNewEnrolments: true, allowCreateDirectories: true, allowReplacement: false, allowDispatch: true, maxAgents: 25, reviewPolicy: 'none' } });
  assert.equal(grant.state, 'active');
  const revoked = f.command(f.ui, 'revoke-standing', 'grant.revoke', { id: grant.id, kind: 'interactive', expectedRevision: 1 });
  assert.equal(revoked.state, 'revoked');
});
