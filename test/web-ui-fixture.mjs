import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { startBackend } from '../src/backend-service.mjs';
import { bootstrapNode } from '../src/node-bootstrap.mjs';
import { interactiveRepairPreview } from '../src/interactive-repair.mjs';
import { startWebConsole } from '../src/web-server.mjs';

export async function webUiFixture({ dangerous = false, activeTask = false, pendingRepair = false, largeAttachments = false, taskIdentityCollision = false, matrixGateway = false } = {}) {
  const host = 'relay-ui.example.com';
  const backend = await startBackend({ database: ':memory:', webPort: matrixGateway ? null : 0, webAllowedHosts: [host] });
  try {
    const { store } = backend;
    const { token } = store.bootstrap(), owner = store.authenticate(token);
    const join = (id, name) => {
      const bundle = bootstrapNode(store, owner, { key: id, id, name, mode: 'localUser' });
      return store.authenticate(bundle.nodeToken);
    };
    const node = join('local', 'workstation-za'), remote = join('remote', 'homelab-01');
    let seq = 0;
    const cmd = (action, payload, actor = owner) => store.command(actor, { key: `ui-fixture-${++seq}`, action, payload });
    for (const [actor, machine] of [[node, hostname()], [remote, 'homelab-01']]) {
      cmd('node.heartbeat', { id: actor.id, machine: { hostname: machine, platform: 'linux' } }, actor);
    }
    const enrol = (id, name, onNode, directory, availability) => {
      cmd('agent.enrol', { id, name, nodeId: onNode.id, directory });
      const agent = cmd('agent.attach', { id, expectedBindingRevision: 0, directory, bindingId: `binding-${id}`, conversationId: `ses_${id}` });
      return cmd('agent.advertise', { id, expectedRevision: agent.revision, availability, conversationId: agent.conversationId, bindingRevision: agent.bindingRevision }, onNode);
    };
    const milhouse = enrol('milhouse', 'Milhouse', node, '/work/herdr-relay', 'busy');
    enrol('ralph', 'Ralph', node, '/work/relay-node', 'busy');
    enrol('bart', 'Bart', remote, '/work/infra-ops', 'available');
    cmd('agent.register', { id: 'triage-bot', nodeId: remote.id, name: 'triage-bot', directory: '/work/triage', mode: 'headless' }, remote);
    if (taskIdentityCollision) {
      cmd('task.create', { id: 'simple', title: 'First task' });
      cmd('task.create', { id: 'REL-1', title: 'Second task' });
    }
    const xss = '<script>alert(1)</script> </script> & " \' <img src=x>\u2028line separator\u2029paragraph separator';
    const parent = cmd('task.create', { id: 'console-task', title: dangerous ? `Serve Relay ${xss}` : 'Serve Relay web SPA as alternative to TUI',
      description: `${dangerous ? xss : 'Give operators a browser board without changing the native API.'}\n\n- Keep task hierarchy visible.\n- Stream state changes to the human board.\n\n${dangerous ? 'Full text, not a preview. '.repeat(110) + 'End of body.' : 'Native agent workflows remain available over the separate API listener.'}` });
    const child = cmd('task.create', { id: 'fixture-child', title: 'Loopback web server and live board stream', parentId: parent.id });
    cmd('task.create', { id: 'fixture-child-ui', title: 'Keyboard-first tree, fleet rail and inspector', parentId: parent.id });
    cmd('task.create', { id: 'fixture-done', title: 'Finish installer wiring', status: 'done' });
    const questionTask = cmd('task.create', { id: 'fixture-question-task', title: 'Sync Herdr workspace label on rename' });
    const reviewTask = cmd('task.create', { id: 'fixture-review-task', title: 'Review the headless morning brief' });
    const backlog = cmd('task.create', { id: 'fixture-backlog', title: 'Strip legacy compliance prose from wakeups', status: 'backlog' });
    const blockPreparation = ({ id = 'fixture-blocked-preparation', name = 'Repair lab' } = {}) => {
      const directory = `/work/repair-lab/${id}`;
      const permissionScope = { mode: 'roots', roots: [directory], allowNewEnrolments: true, allowCreateDirectories: true, maxAgents: 3 };
      const grant = cmd('grant.create', { id: `original-grant-${id}`, nodeId: remote.id, requesterAgentId: milhouse.id, scope: permissionScope });
      const preparation = cmd('interactive.request', { id, name, nodeId: remote.id,
        requesterAgentId: milhouse.id, sourceConversationId: milhouse.conversationId, sourceBindingRevision: milhouse.bindingRevision,
        directory, createDirectory: true, grantId: grant.id, permissionScope }, node);
      const blocked = cmd('interactive.progress', { id: preparation.id, expectedRevision: preparation.revision, state: 'blocked', reason: 'agent_limit' }, remote);
      cmd('interactive.repair_checkpoint', { id: blocked.id, expectedRevision: blocked.revision, checkpoint: { protocol: 1, safe: true, phase: 'directory', unresolved: [] } }, remote);
      return { preparation, permissionScope };
    };
    let repair;
    if (pendingRepair) {
      const { preparation, permissionScope } = blockPreparation();
      const preview = interactiveRepairPreview(store, owner, { id: preparation.id, scope: { ...permissionScope, maxAgents: 8 } });
      repair = cmd('grant.repair_request', { id: 'fixture-repair-request', preparationId: preparation.id, expectedRevision: preview.expectedRevision,
        scope: preview.scope, previewHash: preview.previewHash });
    }
    const comment = cmd('comment.create', { id: 'fixture-comment', taskId: parent.id,
      body: dangerous ? xss : 'Verified that the native API still rejects browser Origin headers. The console uses a separate listener.' });
    cmd('comment.create', { id: 'fixture-comment-two', taskId: parent.id, body: 'Keep the default view as compact as the terminal board.' });
    const attach = async (name, mimeType, bytes) => {
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const put = await fetch(`${backend.origin}/v1/blobs/${sha256}`, { method: 'PUT', headers: { Authorization: `Bearer ${token}` }, body: bytes });
      assert.equal(put.status, 200, await put.text());
      return cmd('task.attach', { taskId: parent.id, name, mimeType, sha256, size: bytes.length });
    };
    const bytes = Buffer.from('Relay verification attachment\nRésumé\n');
    const attachment = await attach('verification.txt', 'text/plain', bytes);
    if (largeAttachments) {
      await attach('browser-evidence.bin', 'application/octet-stream', Buffer.alloc(1024 ** 2));
      await attach('maximum-size-verification-attachment.bin', 'application/octet-stream', Buffer.alloc(64 * 1024 ** 2));
    }
    if (activeTask) {
      const active = cmd('execution.request', { id: 'fixture-active-execution', taskId: parent.id, taskRevision: parent.revision,
        targetAgentId: milhouse.id, instructions: 'Verify the browser board against persisted Relay state.', reviewPolicy: 'none' });
      cmd('execution.admit', { id: active.id, expectedRevision: active.revision, bindingId: 'binding-milhouse', runId: 'console-run' }, node);
    }
    const askExecution = cmd('execution.request', { id: 'fixture-question-execution', taskId: questionTask.id, taskRevision: questionTask.revision,
      targetAgentId: 'ralph', instructions: 'Check what to rename', reviewPolicy: 'none' });
    const ask = cmd('execution.admit', { id: askExecution.id, expectedRevision: askExecution.revision, bindingId: 'binding-ralph', runId: 'question-run' }, node);
    const question = cmd('question.ask', { id: 'fixture-question', executionId: ask.id, expectedRevision: ask.revision, prompt: 'Should automatic rename overwrite a custom Herdr tab title?' }, node);
    const reviewExecution = cmd('execution.request', { id: 'fixture-review-execution', taskId: reviewTask.id, taskRevision: reviewTask.revision,
      targetAgentId: 'bart', instructions: 'Prepare concise brief', reviewPolicy: 'human' });
    const review = cmd('execution.admit', { id: reviewExecution.id, expectedRevision: reviewExecution.revision, bindingId: 'binding-bart', runId: 'review-run' }, remote);
    const reviewQuestion = cmd('question.ask', { id: 'fixture-review-question', executionId: review.id, expectedRevision: review.revision,
      prompt: 'Include the fleet summary?', blocking: false }, remote);
    cmd('question.answer', { id: reviewQuestion.id, expectedRevision: reviewQuestion.revision, body: 'Include the fleet summary.' });
    const submitted = cmd('execution.submit', { id: review.id, expectedRevision: review.revision, candidate: 'fixture-candidate', summary: 'Morning brief is ready to review.', evidence: 'Fixture terminal receipt' }, remote);
    const completeReview = () => cmd('execution.review', { id: submitted.id, expectedRevision: submitted.revision,
      candidate: submitted.result.candidate, decision: 'accept', reason: 'The fleet summary is complete.' });
    const incoming = cmd('owner_message.send', { id: 'fixture-owner-message', senderAgentId: milhouse.id, sourceConversationId: 'ses_milhouse', sourceBindingRevision: 1,
      subject: 'Fleet maintenance report', body: dangerous ? xss : 'Two peer reviews are ready. No failing checks.' }, node);
    cmd('message.send', { id: 'fixture-peer-message', senderAgentId: 'ralph', sourceConversationId: 'ses_ralph', sourceBindingRevision: 1,
      recipientAgentId: milhouse.id, body: 'Peer note: test the agent workbench too.' }, node);
    cmd('message.send', { id: 'fixture-direct-message', recipientAgentId: milhouse.id, body: 'Owner note: share the verification results.' });
    const schedule = cmd('schedule.install', { id: 'morning-check', expectedRevision: 0, definition: {
      nodeId: node.id, targetAgentId: milhouse.id, intent: 'job', instructions: 'Report any failing checks.', cron: '0 9 * * 1-5',
      timezone: 'Africa/Johannesburg', enabled: true, reviewPolicy: 'none',
    } });
    let { webOrigin } = backend;
    if (matrixGateway) {
      const web = await startWebConsole({ store, streamHub: backend.streamHub, webAllowedHosts: [host], matrixGateway });
      const close = backend.close;
      backend.close = async () => { try { await web.close(); } finally { await close(); } };
      webOrigin = web.origin;
    }
    return { backend, webOrigin, host, store, cmd, token, node, remote, parent, child, backlog, question, review, reviewTask, completeReview,
      attachment, bytes, comment, incoming, schedule, xss, milhouse, repair, blockPreparation };
  } catch (error) { await backend.close(); throw error; }
}
