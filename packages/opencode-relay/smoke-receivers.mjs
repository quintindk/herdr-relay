// Isolated real native API/tools/node daemon, deterministic local model. Never
// adopts user chats, credentials, services or cron definitions.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { launchOwnedV2 } from './owned-runtime.mjs';
import { startBackend } from '../../src/backend-service.mjs';
import { nativeBackendClient } from '../../src/backend-client.mjs';
import { enrolInteractive, launchInteractive } from '../../src/native-enrol.mjs';
import { NodeJournal } from '../../src/node-journal.mjs';
import { workerConnection } from './worker-context.mjs';
import { call } from '../../src/client.mjs';
import { nativeBoard } from '../../src/native-board.mjs';
import { NativeDecisionJournal } from '../../src/native-decision-journal.mjs';
import { createNodeBundle, joinNode } from '../../src/native-onboarding.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const packageDirectory = resolve(process.env.RELAY_PACKAGE_DIRECTORY ?? join(here, '../..'));
const root = mkdtempSync('/tmp/opencode/relay-receivers-smoke-');
const workspace = join(root, 'workspace'), state = join(root, 'node');
mkdirSync(workspace); mkdirSync(state);
const binary = process.env.RELAY_V2_BINARY ?? join(here, 'node_modules/.bin/opencode2');
const legacyRecovery = process.argv.includes('--legacy-recovery');
const modelSwitch = process.argv.includes('--model-switch');
const agentSwitch = process.argv.includes('--agent-switch');
const nativeContinuation = process.argv.includes('--native-continuation');
const interruptedTasks = new Set();
const steering = process.argv.includes('--steering') || legacyRecovery || modelSwitch || agentSwitch;
assert.ok(!nativeContinuation || !steering, 'Native stream continuation uses its own fixture mode');
const firstMessage = process.argv.includes('--first-message') || steering || nativeContinuation;
const tuiOnly = process.argv.includes('--tui-only') || firstMessage;
if (firstMessage) {
  mkdirSync(join(workspace, 'nested'));
  writeFileSync(join(workspace, 'nested/AGENTS.md'), 'Fixture instruction load only. Do not expand the assigned task.');
  writeFileSync(join(workspace, 'nested/probe.txt'), 'Disposable first-message fixture.');
}
const landing = process.argv.includes('--landing');
let runtime, backend, daemon, journal, log = '', requests = 0, steeringGate;
const wait = async (label, check, timeout = 100000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (daemon && daemon.exitCode !== null) throw Error(`Daemon exited: ${log}`);
    const value = await check();
    if (value) return value;
    await delay(200);
  }
  throw Error(`Timed out: ${label}. State retained: ${root}. Node: ${log}`);
};
const model = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const input = JSON.parse(body);
  const last = input.messages.findLastIndex(m => m.role === 'user' && (!firstMessage || /Relay (execution|local occurrence) /.test(JSON.stringify(m.content))));
  let tools = input.messages.slice(last + 1).filter(m => m.role === 'tool');
  const source = JSON.stringify(input.messages[last]?.content) ?? '';
  const taskId = /Read task [^\n]+ \(([^)]+)\),/.exec(source.replaceAll('\\n', '\n'))?.[1];
  const latestUser = input.messages.findLastIndex(m => m.role === 'user' && !JSON.stringify(m.content).includes('<system-reminder>'));
  const human = JSON.stringify(input.messages[latestUser]?.content);
  const recovering = legacyRecovery && human.includes('RECOVER_OWNERSHIP_FIXTURE');
  const closing = steering && human.includes('CLOSE_OLD_FIXTURE'), powerBi = steering && human.includes('POWER_BI_STEERING_FIXTURE');
  if (closing || powerBi || recovering) tools = input.messages.slice(latestUser + 1).filter(m => m.role === 'tool');
  if (steering && taskId && !closing && !powerBi && !recovering && tools.length === 1 && steeringGate && !steeringGate.ready) {
    steeringGate.ready = true; await steeringGate.wait;
  }
  const steps = steering && taskId ? recovering ? ['relay_interactive_reconcile', 'relay_interactive_reconcile', 'relay_work_read'] : closing ? ['relay_cli', 'relay_work_read', 'relay_work_submit'] : powerBi ? ['relay_work_read'] : ['relay_work_read', 'read', 'relay_work_read'] :
    firstMessage && taskId ? ['relay_work_read', 'read', 'relay_work_read', 'relay_cli', 'relay_work_submit'] : ['relay_work_read', 'relay_work_submit'];
  if (nativeContinuation && taskId && tools.length === 3 && !interruptedTasks.has(taskId)) {
    interruptedTasks.add(taskId); requests++;
    // Let the real OpenCode runner create its recovery control. Do not inject a
    // synthetic message through the API or handcraft a successful native receipt.
    res.setHeader('content-type', 'text/event-stream');
    res.end(`data: ${JSON.stringify({ id: `interrupted-${requests}`, created: 1, model: 'fixture', object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'Fixture stream interrupted before scoped CLI progress.' }, finish_reason: null }] })}\n\n`);
    return;
  }
  const name = steps[tools.length];
  const tool = name && input.tools?.find(t => t.function?.name.endsWith(name) && (name !== 'read' || !t.function.name.includes('relay_')));
  assert.ok(!name || tool, `Missing actual native fixture tool: ${name}`);
  const previewHash = value => {
    if (typeof value === 'string') { try { return previewHash(JSON.parse(value)); } catch { return; } }
    if (value && typeof value === 'object') return value.previewHash ?? Object.values(value).map(previewHash).find(Boolean);
  };
  const args = name === 'relay_interactive_reconcile' ? { operation: tools.length === 0 ? 'preview' : 'apply', executionId: /Relay execution ([A-Za-z0-9_]+)/.exec(source)[1],
    ...(tools.length === 1 ? { key: `recover-${taskId}`, previewHash: previewHash(tools[0]) } : {}) } :
    name === 'relay_cli' && closing ? { args: ['native', 'task', 'complete', `old-${taskId}`, '--revision', '1', '--key', `close-${taskId}`] } :
    name === 'relay_cli' ? { args: ['native', 'task', 'comment', '--key', 'first-comment', '--file', '{payload}'],
    payload: { id: `comment-${taskId}`, taskId, body: 'Execution-scoped CLI comment after automatic instruction loading.' } } :
    name === 'relay_work_submit' ? { key: 'submit', candidate: 'receiver-fixture', summary: 'Persistent receiver native-tool smoke passed.' } :
    name === 'read' ? { path: join(workspace, 'nested/probe.txt') } : {};
  requests++;
  const delta = tool ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${requests}`, type: 'function', function: {
    name: tool.function.name, arguments: JSON.stringify(args),
  } }] } : { role: 'assistant', content: 'RECEIVER_SMOKE_OK' };
  const base = { id: `chatcmpl-${requests}`, created: 1, model: 'fixture', object: 'chat.completion.chunk' };
  res.setHeader('content-type', 'text/event-stream');
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  res.end(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
});
const stopDaemon = async () => {
  if (!daemon || daemon.exitCode !== null) return;
  const exited = once(daemon, 'exit'); daemon.kill('SIGTERM');
  const timer = setTimeout(() => daemon.kill('SIGKILL'), 15000);
  try { const [code] = await exited; assert.equal(code, 0, log); }
  finally { clearTimeout(timer); daemon = null; }
};
try {
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  const launchBackend = process.env.RELAY_PACKAGE_DIRECTORY ? (await import(pathToFileURL(join(packageDirectory, 'src/backend-service.mjs')))).startBackend : startBackend;
  backend = await launchBackend({ database: join(root, 'backend.sqlite') });
  const ownerToken = backend.store.bootstrap().token;
  const owner = nativeBackendClient({ url: backend.origin, token: ownerToken });
  runtime = await launchOwnedV2({ directory: join(root, 'runtime'), executable: binary, workspace, config: {
    plugins: [{ package: join(packageDirectory, 'packages/opencode-relay'), options: { workerDirectory: state } }], model: 'receiver-fixture/fixture', compaction: { auto: false },
    providers: { 'receiver-fixture': { package: '@ai-sdk/openai-compatible', settings: {
      baseURL: `http://127.0.0.1:${model.address().port}/v1`, apiKey: 'disposable-fixture',
    }, models: { fixture: { name: 'Fixture', limit: { context: 8192, output: 256 } },
      ...(modelSwitch ? { replacement: { name: 'Replacement fixture', limit: { context: 8192, output: 256 } } } : {}) } } },
  } });
  const firstSession = await runtime.client.session.create({ location: { directory: workspace }, title: 'First receiving chat' });
  const password = JSON.parse(readFileSync(join(root, 'runtime/auth.json'))).password;
  const dependencies = { discover: async () => ({ url: runtime.descriptor.origin, auth: { type: 'basic', username: 'opencode', password } }), makeClient: () => runtime.client };
  const input = { api: owner, backend: { url: backend.origin }, configFile: join(state, 'node.json'), directory: workspace };
  if (steering) {
    const bundleFile = join(root, 'fixture-node.bundle.json');
    await createNodeBundle({ api: owner, output: bundleFile, key: 'steering-node', name: 'Steering fixture', url: backend.origin, mode: 'localUser' });
    await joinNode({ bundleFile, configFile: input.configFile });
  }
  const first = await enrolInteractive({ ...input, sessionId: firstSession.id, reserved: true, transport: 'tools', name: 'Wright fixture' }, dependencies);
  journal = new NodeJournal(join(state, 'node.sqlite'), { nodeId: first.nodeId, instanceId: backend.store.instance });
  const startDaemon = async () => {
    log = '';
    daemon = spawn(process.execPath, [join(packageDirectory, 'src/node-cli.mjs'), '--config', input.configFile], { stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [daemon.stdout, daemon.stderr]) stream.on('data', chunk => { log = (log + chunk).slice(-8000); });
    await wait('node ready', () => log.includes('"state":"running"'));
  };
  await startDaemon();
  const deliverFirstTask = async (agentId, sessionId, suffix) => {
    const before = (await runtime.client.message.list({ sessionID: sessionId, order: 'asc', limit: 100 })).data;
    assert.equal(before.filter(message => message.type === 'user').length, 0, 'No introductory or priming prompt is permitted');
    const requestsBefore = requests;
    const decisions = new NativeDecisionJournal();
    try {
      const task = await owner('POST', '/v1/commands', { key: `first-task-${suffix}`, action: 'task.create', payload: {
        id: `first-task-${suffix}`, title: 'First prompt must be the assigned task', description: 'Disposable fixture only.' } });
      const board = nativeBoard(owner, { decisionJournal: decisions });
      if (steering) {
        await owner('POST', '/v1/commands', { key: `old-${task.id}`, action: 'task.create', payload: { id: `old-${task.id}`, title: 'Separate human closure fixture' } });
        steeringGate = { ready: false };
        steeringGate.wait = new Promise(resolve => { steeringGate.release = resolve; });
      }
      const input = { taskId: task.id, expectedRevision: task.revision, key: `first-handover-${suffix}`,
        payload: { targetAgentId: agentId, instructions: 'Call relay_work_read and relay_work_submit. This task is your first prompt.' } };
      const sent = await board.dispatchTask(input);
      if (steering) {
        await wait('busy native model steering boundary', () => steeringGate.ready);
        const connection = workerConnection({ workerDirectory: state }, sessionId);
        await runtime.client.session.prompt({ sessionID: sessionId, text: 'there is a per account cost too...', delivery: 'steer' });
        steeringGate.release();
        await runtime.client.session.wait({ sessionID: sessionId });
        await wait('first corrected native terminal', () => journal.work(sent.execution.id)?.state === 'native_finished');
        assert.equal((await owner('GET', `/v1/executions/${sent.execution.id}`)).state, 'accepted');
        const firstTerminal = journal.work(sent.execution.id).observation.messageId;
        if (agentSwitch) {
          await runtime.client.session.switchAgent({ sessionID: sessionId, agent: 'plan' });
          await wait('agent selection to plan observed without conflict', () => {
            const currentWork = journal.work(sent.execution.id);
            return currentWork?.state !== 'conflict' && currentWork?.interaction?.agentSelections?.at(-1)?.agent === 'plan';
          });
          assert.equal((await owner('GET', `/v1/executions/${sent.execution.id}`)).state, 'accepted');
        }
        if (modelSwitch) {
          await runtime.client.session.switchModel({ sessionID: sessionId, model: { providerID: 'receiver-fixture', id: 'replacement' } });
          await wait('model selection acknowledgement fence', () => journal.work(sent.execution.id)?.observation?.modelChange === 'human_acknowledgement_required');
          assert.equal((await owner('GET', `/v1/executions/${sent.execution.id}`)).state, 'accepted');
        }
        if (legacyRecovery) {
          // Stop the daemon before seeding a synthetic legacy row into its SQLite
          // journal so an in-flight tick cannot overwrite state='conflict'.
          await stopDaemon();
          const work = journal.work(sent.execution.id), { interactive, interactiveModelSelection, interactiveAgentSelection, initialModel, initialAgent, ...invocation } = work.invocation;
          const messages = (await runtime.client.message.list({ sessionID: sessionId, order: 'asc', limit: 100 })).data;
          const conflictType = agentSwitch && !modelSwitch ? 'agent-switched' : modelSwitch ? 'model-switched' : 'user';
          journal.save({ ...work, interaction: undefined, invocation, state: 'conflict', observation: { state: 'conflict', reason: 'concurrent_native_input',
            inputId: conflictType === 'agent-switched' ? messages.findLast(m => m.type === 'agent-switched').id :
              conflictType === 'model-switched' ? messages.findLast(m => m.type === 'model-switched').id :
                messages.find(m => m.type === 'user' && m.text === 'there is a per account cost too...').id,
            inputType: conflictType } });
          await startDaemon();
          await runtime.client.session.prompt({ sessionID: sessionId, text: 'RECOVER_OWNERSHIP_FIXTURE: Preview and apply recovery of this existing assignment. Do not redispatch or replay it.', delivery: 'steer' });
          await runtime.client.session.wait({ sessionID: sessionId });
          await wait('explicit inspected legacy recovery', () => journal.work(sent.execution.id)?.interactiveOwnership === true && journal.work(sent.execution.id)?.state === 'native_finished');
        }
        if (agentSwitch) await runtime.client.session.switchAgent({ sessionID: sessionId, agent: 'build' });
        await runtime.client.session.prompt({ sessionID: sessionId, text: 'POWER_BI_STEERING_FIXTURE: Investigate the report too.', delivery: 'steer' });
        await runtime.client.session.wait({ sessionID: sessionId });
        await wait('post-idle steering terminal', () => journal.work(sent.execution.id)?.observation.messageId !== firstTerminal && journal.work(sent.execution.id)?.state === 'native_finished');
        assert.equal((await owner('GET', `/v1/executions/${sent.execution.id}`)).state, 'accepted');
        const current = await call(connection, 'POST', '/work/current', { sessionId });
        assert.equal(current.blocked, false);
        if (agentSwitch) {
          assert.deepEqual(current.interaction.agentSelections.map(s => s.agent), ['plan', 'build']);
          assert.equal((await runtime.client.session.get({ sessionID: sessionId })).agent, 'build');
          assert.equal(journal.work(sent.execution.id).invocation.messageId, current.sourceMessageId);
        }
        if (modelSwitch) {
          assert.equal(current.interaction.modelSelections.length, 1);
          assert.equal((await runtime.client.session.get({ sessionID: sessionId })).model.id, 'replacement');
          assert.equal(journal.work(sent.execution.id).invocation.messageId, current.sourceMessageId);
        }
        await runtime.client.session.prompt({ sessionID: sessionId, text: 'CLOSE_OLD_FIXTURE: Close the separate old fixture task, then submit the assigned task result.', delivery: 'steer' });
      }
      await wait('fresh never-prompted receiver task completion', async () => {
        const execution = await owner('GET', `/v1/executions/${sent.execution.id}`);
        assert.ok(!['failed', 'cancelled', 'rejected'].includes(execution.state), JSON.stringify(execution));
        return execution.state === 'completed';
      });
      await board.dispatchTask(input);
      const messages = (await runtime.client.message.list({ sessionID: sessionId, order: 'asc', limit: 100 })).data;
      const prompts = messages.filter(message => message.type === 'user');
      assert.equal(prompts.length, steering ? legacyRecovery ? 5 : 4 : 1); assert.ok(prompts[0].metadata?.herdrRelayInvocation);
      assert.equal(prompts.filter(prompt => prompt.metadata?.herdrRelayInvocation).length, 1, 'Steering must not redispatch or replay');
      assert.match(prompts[0].text, /first prompt/);
      assert.ok(messages.some(message => message.type === 'synthetic' && message.metadata?.instruction?.paths?.includes(join(workspace, 'nested/AGENTS.md'))),
        'The actual native file tool must load nested AGENTS instructions during the owned execution');
      if (agentSwitch) {
        assert.deepEqual(messages.filter(m => m.type === 'agent-switched').map(m => m.agent), ['plan', 'build']);
        assert.ok(messages.some(m => m.type === 'synthetic' && m.text?.includes('You are in Plan mode.')),
          'Real OpenCode plan switch must emit its Plan-mode synthetic reminder');
        assert.ok(messages.some(m => m.type === 'synthetic' && m.text?.includes('You are NO LONGER in Plan mode.')),
          'Real OpenCode build switch must emit its Plan-exit synthetic reminder');
      }
      if (nativeContinuation) {
        assert.ok(interruptedTasks.has(task.id));
        const index = messages.findIndex(message => message.type === 'synthetic' &&
          message.text === 'The previous response was interrupted. Continue from where you left off without repeating completed content.');
        assert.ok(index > 0, 'The real native runner must retain its incomplete-stream continuation');
        assert.equal(messages[index].metadata, undefined); assert.equal(messages[index - 1].type, 'assistant');
        assert.equal(messages[index - 1].finish, 'error'); assert.ok(messages[index - 1].error);
      }
      assert.equal((await owner('GET', '/v1/executions')).items.filter(execution => execution.taskId === task.id).length, 1);
      const comments = (await owner('GET', `/v1/comments?taskId=${task.id}`)).items;
      if (steering) {
        const calls = messages.filter(m => m.type === 'assistant').flatMap(m => m.content.filter(p => p.type === 'tool' && p.name === 'relay_cli'));
        assert.equal(calls.length, 1); const result = JSON.parse(calls[0].state.content[0].text);
        assert.equal(result.exitCode, 0, JSON.stringify({ result, fixture: root })); assert.equal(result.authority, 'human_operator');
        assert.equal(comments.length, 0); assert.equal((await owner('GET', `/v1/tasks/old-${task.id}`)).status, 'done');
      } else { assert.equal(comments.length, 1); assert.equal(comments[0].author.type, 'node', 'Assigned runs must not borrow human operator identity'); }
      assert.ok(requests > requestsBefore, 'The assigned task, not enrolment, starts model execution');
    } finally { decisions.close(); }
  };
  if (firstMessage) {
    assert.equal(requests, 0, 'Creating, enrolling and attaching an empty session must not run a model');
    await deliverFirstTask(first.agentId, first.sessionId, 'initial');
  }
  await owner('POST', '/v1/commands', { key: 'persistent-cron', action: 'schedule.install', payload: { id: 'persistent-cron', definition: {
    nodeId: first.nodeId, targetAgentId: first.agentId, instructions: 'Call relay_work_read then relay_work_submit. Finish immediately after submission.',
    cron: '* * * * *', enabled: !tuiOnly, reviewPolicy: 'none', timezone: 'Africa/Johannesburg',
  } } });
  const occurrence = count => wait(`published cron firing ${count}`, async () => {
    const page = await owner('GET', '/v1/occurrences');
    const items = page.items.filter(o => o.scheduleId === 'persistent-cron');
    assert.ok(items.every(o => o.state === 'completed'), JSON.stringify(items));
    return items.length >= count && items;
  });
  const initial = tuiOnly ? [] : await occurrence(1);
  if (!tuiOnly) {
    assert.equal(journal.work(initial[0].id).nativeConversationId, first.sessionId);
    console.error('PASS: first real cron firing completed through native worker tools.');
  }
  const second = await launchInteractive({ ...input, agentId: first.agentId, key: 'fresh-chat' }, dependencies);
  assert.equal(second.agentId, first.agentId); assert.equal(second.nodeId, first.nodeId); assert.equal(second.generation, 2);
  await wait('hot receiver update', async () => (await owner('GET', `/v1/agents/${first.agentId}`)).availability === 'available');
  if (firstMessage) await deliverFirstTask(first.agentId, second.sessionId, 'replacement');
  if (!tuiOnly) {
    const next = await occurrence(2);
    const replacementOccurrence = next.find(o => o.id !== initial[0].id);
    assert.equal(journal.work(replacementOccurrence.id).nativeConversationId, second.sessionId);
    assert.equal(journal.work(initial[0].id).nativeConversationId, first.sessionId);
  }
  assert.equal((await owner('GET', '/v1/schedules/persistent-cron')).revision, 1);
  const connection = workerConnection({ workerDirectory: state }, second.sessionId);
  for (const [operation, revision] of [['pause', 1], ['resume', 2], ['pause', 3]]) {
    const result = await call(connection, 'POST', `/agent/schedule-${operation}`, { key: `new-chat-${operation}-${revision}`,
      payload: { id: 'persistent-cron', expectedRevision: revision } });
    assert.equal(result.state, 'recorded');
  }
  await wait('pause applied', async () => (await owner('GET', '/v1/schedules/persistent-cron')).appliedRevision === 4);
  const oldConnection = workerConnection({ workerDirectory: state }, first.sessionId);
  await assert.rejects(call(oldConnection, 'POST', '/agent/schedule-resume', { key: 'stale-resume',
    payload: { id: 'persistent-cron', expectedRevision: 4 } }), { code: 'receiver_replaced' });
  await stopDaemon(); await startDaemon();
  await wait('restarted receiver', async () => (await call(connection, 'POST', '/agent/status', {})).receivingHere);
  if (!tuiOnly) assert.equal((await owner('GET', '/v1/occurrences')).items.length, 2);
  let keyboardCommands = false;
  if (process.argv.includes('--tui') || tuiOnly && !firstMessage) {
    const ownerFile = join(root, 'owner.json');
    const scopedOperator = process.argv.includes('--scoped-operator');
    const tuiToken = scopedOperator ? backend.store.issueCredential({ type: 'user', id: backend.store.owner,
      scope: { kind: 'node_operator', nodeId: first.nodeId, mode: 'localUser', roots: [], maxAgents: 100 } }).token : ownerToken;
    // Recover the existing isolated owner's token from the test input closure,
    // never from a user installation or a backend credential database.
    const ownerContext = { url: backend.origin, token: tuiToken };
    writeFileSync(ownerFile, JSON.stringify(ownerContext), { mode: 0o600 });
    const info = await runtime.client.server.info();
    const registration = join(root, 'service.json');
    writeFileSync(registration, JSON.stringify({ id: 'receiver-smoke', pid: info.pid, version: info.version,
      url: runtime.descriptor.origin, password }), { mode: 0o600 });
    for (const kind of ['attach', 'enrol']) {
      const session = landing ? null : await runtime.client.session.create({ location: { directory: workspace }, title: `Human ${kind} fixture` });
      const directory = join(root, `tui-${kind}`), configuration = join(directory, 'config/opencode');
      mkdirSync(configuration, { recursive: true });
      const evidenceFile = join(directory, 'evidence.jsonl');
      const newChatTrigger = join(directory, 'new-chat');
      const driverPackage = join(directory, 'new-chat-plugin');
      mkdirSync(driverPackage);
      writeFileSync(join(driverPackage, 'package.json'), JSON.stringify({ name: 'relay-new-chat-fixture', type: 'module',
        exports: { './tui': './tui.mjs' } }));
      writeFileSync(join(driverPackage, 'tui.mjs'), `export { default } from ${JSON.stringify(join(here, 'smoke-new-chat-tui.mjs'))};\n`);
      writeFileSync(join(configuration, 'cli.json'), JSON.stringify({ plugins: [{ package: here, options: {
        ownerContextFile: ownerFile, nativeNodeConfigFile: input.configFile, nativeServiceRegistration: registration, evidenceFile,
      } }, ...(kind === 'attach' ? [{ package: driverPackage, options: { trigger: newChatTrigger } }] : [])] }), { mode: 0o600 });
      const tui = spawn('python3', [join(here, 'pty-client.py')], { stdio: ['pipe', 'pipe', 'pipe'] });
      let diagnostics = '';
      tui.stdout.on('data', () => {}); tui.stderr.on('data', chunk => { diagnostics += chunk; });
      const matrixRemote = kind === 'enrol' && process.argv.includes('--matrix-remote');
      tui.stdin.end(JSON.stringify({ args: [binary, '--server', runtime.descriptor.origin, ...(!landing ? ['--session', session.id] : []), workspace],
        cwd: workspace, env: { PATH: process.env.PATH, HOME: directory, TERM: 'xterm-256color',
          XDG_CONFIG_HOME: join(directory, 'config'), XDG_DATA_HOME: join(directory, 'data'), XDG_STATE_HOME: join(directory, 'state'),
          OPENCODE_PASSWORD: password }, evidenceFile, [kind]: true, autoNewChat: kind === 'attach', newChatTrigger,
        columns: 180, matrixRemote, requireAttachmentSidebar: true, timeoutSeconds: 45, redact: [password, ownerToken, tuiToken] }));
      const [code] = await once(tui, 'exit');
      assert.equal(code, 0, diagnostics);
      assert.ok(existsSync(evidenceFile), diagnostics);
      const events = readFileSync(evidenceFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      assert.deepEqual(events.find(e => e.type === 'enrolment_commands_registered')?.commands, ['enrol', 'attach', 'matrix']);
      const receipt = events.find(e => e.type === 'receiver_attached');
      assert.ok(receipt, diagnostics);
      const latestReceipt = events.filter(event => event.type === 'receiver_attached').at(-1);
      assert.ok(events.some(event => event.type === 'attachment_sidebar' && event.state === 'attached' && event.sessionId === latestReceipt.sessionId),
        'The selected receiving chat must show an actual attached status in the sidebar');
      assert.ok(events.some(event => event.type === 'attachment_sidebar_rendered' && event.sessionId === latestReceipt.sessionId), 'The attachment sidebar must mount');
      if (landing) {
        const created = events.find(e => e.type === 'landing_session_created');
        assert.ok(created, diagnostics); assert.equal(receipt.sessionId, created.sessionId);
        const native = await runtime.client.session.get({ sessionID: created.sessionId });
        assert.equal(native.metadata.relayLandingSession, created.sessionId);
        assert.equal(native.location.directory, workspace);
        assert.equal((await runtime.client.message.list({ sessionID: created.sessionId, order: 'asc', limit: 100 })).data.length, 0);
      } else assert.equal(receipt.sessionId, session.id);
      if (kind === 'attach') {
        assert.equal(receipt.agentId, first.agentId); assert.equal(receipt.generation, 3);
        const automatic = events.filter(e => e.type === 'receiver_attached')[1];
        assert.ok(automatic, diagnostics);
        assert.equal(automatic.agentId, first.agentId); assert.equal(automatic.generation, 4);
        assert.notEqual(automatic.sessionId, receipt.sessionId);
        assert.equal((await owner('GET', `/v1/agents/${first.agentId}`)).conversationId, automatic.sessionId);
        await owner('POST', '/v1/commands', { key: 'auto-new-chat-probe', action: 'schedule.install', payload: { id: 'auto-new-chat', definition: {
          nodeId: first.nodeId, targetAgentId: first.agentId, instructions: 'Read and submit the fixture.',
          at: new Date(Date.now() + 2000).toISOString(), enabled: true, reviewPolicy: 'none',
        } } });
        const published = await wait('automatic new-chat schedule admission', async () =>
          (await owner('GET', '/v1/occurrences')).items.find(o => o.scheduleId === 'auto-new-chat'));
        assert.equal(journal.work(published.id).nativeConversationId, automatic.sessionId);
        assert.equal((await owner('GET', '/v1/schedules/persistent-cron')).revision, 4);
        console.error('PASS: new-chat Home/creation/selection automatically attached and received subsequent scheduled work.');
      }
      else {
        assert.notEqual(receipt.agentId, first.agentId);
        assert.ok(events.some(event => event.type === 'enrolment_remote_prompt'));
        const agent = await owner('GET', `/v1/agents/${receipt.agentId}`);
        assert.equal(agent.remote, matrixRemote);
        assert.equal(agent.matrixUsername, matrixRemote ? 'tui-fixture-agent' : null);
      }
      console.error(`PASS: /${kind} published from an actual TUI keyboard confirmation.`);
    }
    assert.equal((await owner('GET', '/v1/nodes')).items.length, 1);
    assert.equal((await owner('GET', '/v1/agents')).items.length, 2);
    keyboardCommands = true;
  }
  console.log(JSON.stringify({ passed: true, runtime: (await runtime.client.server.info()).version, realNativeTools: true,
    model: 'deterministic fixture', physicalMachines: 1, actualHuman: false, stableAgentId: first.agentId, stableNodeId: first.nodeId,
    conversations: [first.sessionId, second.sessionId], cronFirings: tuiOnly ? 0 : 2, realMinuteTicks: !tuiOnly, nodeHotAttachment: true,
    replacementChatScheduleManagement: true, staleCredentialRefused: true, restartPreservedReceiver: true,
    neverPromptedAssignmentVerified: firstMessage, firstTaskDeliveryExactlyOnce: firstMessage, instructionLoadDuringExecutionVerified: firstMessage,
    executionScopedCliCommentVerified: firstMessage && !steering, humanSteeringWithoutRedispatch: steering,
    postIdleSteeringTerminalVerified: steering, separateHumanTaskClosureVerified: steering,
    explicitHistoricalInputRecoveryVerified: legacyRecovery,
    interactiveModelSelectionVerified: modelSwitch, explicitHistoricalModelRecoveryVerified: modelSwitch && legacyRecovery,
    interactiveAgentSelectionVerified: agentSwitch, explicitHistoricalAgentRecoveryVerified: agentSwitch && legacyRecovery,
    nativeStreamContinuationVerified: nativeContinuation,
    keyboardEnrolAndAttach: keyboardCommands, automaticTuiNewChat: keyboardCommands,
    landingScreenCommands: keyboardCommands && landing, scopedHumanOperator: keyboardCommands && process.argv.includes('--scoped-operator'), state: root }, null, 2));
} finally {
  await stopDaemon(); journal?.close(); await runtime?.stop(); await backend?.close();
  model.closeAllConnections(); await new Promise(resolve => model.close(resolve));
}
