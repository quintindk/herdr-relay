import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { registerCliBridge, runRelayCli, cliBridgeOutput } from '../cli-bridge.mjs';
import { startBackend } from '../../../src/backend-service.mjs';
import { nativeBackendClient } from '../../../src/backend-client.mjs';
import { createNodeBundle, joinNode } from '../../../src/native-onboarding.mjs';
import { nativeAdministrationGroups } from '../../../src/native-cli-surface.mjs';

function fixture() {
  const f = { tools: [], calls: [], lookups: [], messages: [{ id: 'human', type: 'user', text: 'Create the task and send it to the other agent.', time: { created: 1 } },
    { id: 'assistant', type: 'assistant', content: [] }], session: { location: { directory: '/workspace' } },
    worker: { sessionId: 'session', agentId: 'source', bindingId: 'binding', bindingRevision: 1 } };
  f.ctx = { options: { workerDirectory: '/node' }, location: { directory: '/workspace' },
    session: { get: async () => f.session, context: async () => f.messages }, permission: { assert: async () => { await f.onPermission?.(); } } };
  registerCliBridge({ add: tool => f.tools.push(tool) }, f.ctx, { connection: () => f.worker, workerContextPath: () => '/node/worker.json',
    request: async (...args) => {
      f.lookups.push(args);
      if (f.currentError) throw f.currentError;
      assert.ok(f.current, 'No accepted execution was supplied'); return f.current;
    },
    runCli: async input => { f.calls.push(input); return { exitCode: 0, stdout: '{}', stderr: '', effectsUncertain: false }; } });
  f.invoke = input => f.tools.find(tool => tool.name === 'relay_cli').execute(input, { sessionID: 'session', messageID: 'assistant', agent: 'build', id: 'tool' });
  return f;
}

test('interactive CLI bridge needs a human request, not an active Relay execution', async () => {
  const f = fixture();
  await f.invoke({ args: ['native', 'task', 'create', '--key', 'task-once', '--file', '{payload}'], payload: { title: 'Requested task' } });
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].operatorContextFile, '/node/operator.json'); assert.equal(f.calls[0].sessionId, 'session');
  const exact = fixture(); exact.ctx.options = { workerContextFile: '/node/worker.json' };
  await exact.invoke({ args: ['native', 'task', 'list'] });
  assert.equal(exact.calls[0].operatorContextFile, '/node/operator.json');
});

test('relay_cli rejects secret commands before permission prompts or child execution', async () => {
  const f = fixture();
  f.onPermission = () => assert.fail('Secret commands must not reach a permission prompt');
  const dependencies = { run: () => assert.fail('Secret commands must not start a child process') };
  for (const args of [['native', 'secret', 'list'], ['secrets', 'status']]) {
    const error = { code: 'secret_cli_forbidden', status: 403 };
    await assert.rejects(f.invoke({ args }), error);
    await assert.rejects(runRelayCli({ args }, dependencies), error);
  }
  assert.equal(f.calls.length, 0);
});

test('relay_cli inspects inline and file command envelopes and executes only inspected bytes', async t => {
  const directory = mkdtempSync('/tmp/opencode/relay-bridge-secret-test-');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const operatorContextFile = join(directory, 'operator.json');
  const forbidden = { code: 'secret_cli_forbidden', status: 403, message: 'Secret policy administration is terminal-only' };
  const dependencies = { run: () => assert.fail('Refused command must not start a child process') };
  const command = payload => ({ key: 'test-policy', action: 'agent.lifecycle', payload: { id: 'agent', ...payload } });
  const setting = command({ secretsPolicy: { inject: ['*'] } }), clearing = command({ secretsPolicy: null });
  const bridge = (args, payload, deps = dependencies) => runRelayCli({ args, directory, operatorContextFile, payload }, deps);
  const file = join(directory, 'command.json');
  for (const payload of [setting, clearing]) {
    await assert.rejects(bridge(['native', 'command', '--file', '{payload}', '--context', '{operator}'], payload), forbidden);
    await assert.rejects(bridge(['native', '--file={payload}', '--', 'command'], payload), forbidden);
    writeFileSync(file, JSON.stringify(payload));
    for (const args of [['native', 'command', '--file', 'command.json'], ['native', 'command', `--file=${file}`],
      ['native', '--file', file, 'command'], ['native', '--file', file, '--', 'command']]) {
      await assert.rejects(bridge(args), forbidden);
    }
  }
  await assert.rejects(bridge(['native', 'command', '--file', 'missing.json']), { code: 'invalid_request', status: 400 });
  await assert.rejects(bridge(['native', 'command', '--', '--file', file]), { code: 'invalid_request', status: 400 });
  writeFileSync(file, 'invalid JSON');
  await assert.rejects(bridge(['native', 'command', `--file=${file}`]), { code: 'invalid_request', status: 400 });

  const ordinary = command({ pinned: true });
  for (const input of [{ arg: '{payload}', payload: ordinary }, { arg: 'command.json' }]) {
    writeFileSync(file, JSON.stringify(ordinary));
    let checkedFile;
    const run = async (_command, argv) => {
      checkedFile = argv[argv.indexOf('--file') + 1];
      assert.notEqual(checkedFile, file);
      writeFileSync(file, JSON.stringify(setting));
      assert.deepEqual(JSON.parse(readFileSync(checkedFile, 'utf8')), ordinary);
      return { stdout: '{}' };
    };
    const result = await bridge(['native', 'command', '--file', input.arg], input.payload, { run });
    assert.equal(result.exitCode, 0);
    assert.equal(existsSync(checkedFile), false);
  }
});

test('a current human may explicitly select worker context for an ordinary read without execution provenance', async () => {
  let environment;
  const result = await runRelayCli({ args: ['native', 'agent', 'inspect', 'peer', '--context', '{worker}'], directory: '/workspace',
    operatorContextFile: '/node/operator.json', workerContextFile: '/node/worker.json', sessionId: 'session' }, { run: async (_command, _args, options) => {
    environment = options.env; return { stdout: '{}' };
  } });
  assert.equal(environment.RELAY_CLI_READ_ONLY, '1'); assert.equal(environment.RELAY_CLI_EXECUTION_ID, '');
  assert.equal(result.authority, 'enrolled_read_only'); assert.equal(result.context, 'worker'); assert.equal(result.operatorContextUsed, false);
  let assigned;
  await runRelayCli({ args: ['native', 'task', 'inspect', 'task', '--context', '{worker}'], directory: '/workspace',
    workerContextFile: '/node/worker.json', stateDirectory: '/node', executionSource: { executionId: 'execution', runId: 'run', id: 'source' } }, { run: async (_command, _args, options) => {
    assigned = options.env; return { stdout: '{}' };
  } });
  assert.equal(assigned.RELAY_CLI_READ_ONLY, ''); assert.equal(assigned.RELAY_CLI_EXECUTION_ID, 'execution');
  assert.equal(assigned.RELAY_CLI_WORKSPACE_DIR, '/workspace'); assert.equal(assigned.RELAY_CLI_STATE_DIR, '/node');
  assert.equal(environment.RELAY_CLI_WORKSPACE_DIR, ''); assert.equal(environment.RELAY_CLI_STATE_DIR, '');
});

test('credential and node config placeholders never resolve as attachment source or output paths', async () => {
  const config = { directory: '/workspace', workerContextFile: '/node/worker.json', operatorContextFile: '/node/operator.json', nodeConfigFile: '/node/node.json' };
  const fail = { run: () => assert.fail('Refused arguments must not start a child process') };
  for (const placeholder of ['{worker}', '{operator}', '{node-config}']) {
    for (const args of [['native', 'task', 'attach', 'REL-1', '--file', placeholder], ['native', 'task', 'download', 'REL-1', 'att-id', '--output', placeholder]]) {
      await assert.rejects(runRelayCli({ ...config, args }, fail), { code: 'cli_context_mismatch' });
      await assert.rejects(runRelayCli({ ...config, executionSource: { id: 'source' }, args }, fail), { code: 'cli_context_mismatch' });
      await assert.rejects(runRelayCli({ ...config, agentReadSource: { id: 'notice' }, args }, fail), { code: 'cli_context_mismatch' });
    }
  }
  for (const scope of [{ executionSource: { id: 'source' } }, { agentReadSource: { id: 'notice' } }]) {
    await assert.rejects(runRelayCli({ ...config, ...scope, args: ['native', 'task', 'attachments', 'REL-1', '--config', '{node-config}'] }, fail),
      { code: 'cli_context_unavailable' });
    await assert.rejects(runRelayCli({ ...config, ...scope, args: ['native', 'task', 'attachments', 'REL-1', '--context', '/node/operator.json'] }, fail),
      { code: 'cli_context_mismatch' });
  }
  await assert.rejects(runRelayCli({ ...config, args: ['native', 'task', 'download', '--', '--context', '{worker}'] }, fail), { code: 'cli_context_mismatch' });
  const args = ['native', 'task', 'download', '--output', 'attachment.bin', '--', 'REL-1', '--context'];
  await runRelayCli({ ...config, args }, { run: async (_command, argv) => {
    assert.deepEqual(argv.slice(1), args);
    return { stdout: '{}' };
  } });
});

test('instruction loads and exact shell completions preserve human CLI provenance without granting authority to notifications', async () => {
  const f = fixture();
  f.messages.splice(1, 0, { id: 'instructions', type: 'synthetic', metadata: { instruction: { paths: ['/workspace/AGENTS.md'] } } });
  await f.invoke({ args: ['native', 'task', 'list'] }); assert.equal(f.calls.length, 1);
  f.messages.splice(-1, 0, { id: 'tool-turn', type: 'assistant', content: [{ type: 'tool', name: 'shell',
    state: { status: 'completed', content: [{ type: 'text', text: 'Command moved to background (shell ID: sh_owned)' }] } }] },
    { id: 'completion', type: 'synthetic', metadata: { source: 'shell', shellID: 'sh_owned', state: 'completed' } });
  await f.invoke({ args: ['native', 'task', 'list'] }); assert.equal(f.calls.length, 2);
  f.messages.splice(-1, 0, { id: 'unrelated', type: 'synthetic', metadata: { source: 'shell', shellID: 'sh_foreign', state: 'completed' } });
  await f.invoke({ args: ['native', 'task', 'list'] }); assert.equal(f.calls.length, 3);
  assert.equal(f.calls.at(-1).operatorContextFile, '/node/operator.json');
  await f.invoke({ args: ['native', 'task', 'create'] }); assert.equal(f.calls.length, 4);
});

test('owned background completions across human follow-ups preserve the latest human source, not the earlier request', async () => {
  for (const name of ['shell', 'subagent']) {
    const f = fixture(), id = name === 'shell' ? 'sh_owned' : 'ses_owned', field = name === 'shell' ? 'shellID' : 'sessionID';
    f.messages.splice(1, 0, { id: 'started', type: 'assistant', content: [{ type: 'tool', name,
      state: { status: 'completed', metadata: { [field]: id }, content: [{ type: 'text', text: `Background worker ${id}` }] } }] },
    { id: 'first-idle', type: 'idle', outcome: 'succeeded' },
    { id: 'follow-up', type: 'user', text: 'Continue the saved correction only', time: { created: 2 } },
    { id: 'completion', type: 'synthetic', metadata: { source: name, [name === 'shell' ? 'shellID' : 'childID']: id, state: 'completed' } });
    const response = await f.invoke({ args: ['native', 'task', 'create'] });
    assert.equal(JSON.parse(response.content).sourceMessageId, 'follow-up');
    assert.equal(f.calls.length, 1); assert.equal(f.calls[0].operatorContextFile, '/node/operator.json');
  }
});

test('native agent switches and Plan reminders preserve human or execution CLI provenance without granting authority alone', async () => {
  const empty = fixture();
  empty.messages = [{ id: 'agent-only', type: 'agent-switched', agent: 'plan', time: { created: 1 } }, { id: 'assistant', type: 'assistant', content: [] }];
  await assert.rejects(empty.invoke({ args: ['native', 'task', 'create'] }), /Current human input/);
  const f = fixture();
  const planLeave = '<system-reminder>\nYou are NO LONGER in Plan mode. The previous Plan restrictions no longer apply. Any Plan mode instructions from earlier in this conversation are no longer active.\n</system-reminder>';
  f.messages.splice(1, 0,
    { id: 'started', type: 'assistant', content: [{ type: 'tool', name: 'subagent', state: { status: 'completed', metadata: { sessionID: 'ses_owned' }, content: [] } }] },
    { id: 'to-plan', type: 'agent-switched', agent: 'plan', previous: 'build', time: { created: 2 } },
    { id: 'to-build', type: 'agent-switched', agent: 'build', previous: 'plan', time: { created: 3 } },
    { id: 'follow-up', type: 'user', text: 'Continue in build mode', time: { created: 4 } },
    { id: 'plan-leave', type: 'synthetic', time: { created: 5 }, text: planLeave },
    { id: 'completion', type: 'synthetic', metadata: { source: 'subagent', childID: 'ses_owned', state: 'completed' } });
  const humanResult = await f.invoke({ args: ['native', 'task', 'create'] });
  assert.equal(JSON.parse(humanResult.content).sourceMessageId, 'follow-up');
  const assigned = fixture();
  assigned.messages = [
    { id: 'assigned', type: 'user', text: 'Assigned review', time: { created: 1 }, metadata: { herdrRelayInvocation: 'assigned' } },
    { id: 'mid-turn-switch', type: 'agent-switched', agent: 'build', time: { created: 2 } },
    { id: 'assistant', type: 'assistant', content: [] },
  ];
  assigned.current = { execution: { id: 'execution', runId: 'run', state: 'accepted', cancellationRequested: false }, sourceMessageId: 'assigned' };
  const execResult = await assigned.invoke({ args: ['native', 'task', 'comment', '--key', 'c1', '--file', '{payload}'], payload: { taskId: 'task', body: 'Note' } });
  assert.equal(JSON.parse(execResult.content).sourceMessageId, 'assigned');
  assert.equal(assigned.calls[0].operatorContextFile, undefined);
});

test('native model control does not supersede the latest human input', async () => {
  const f = fixture(), selection = { id: 'model', type: 'model-switched', time: { created: 2 },
    model: { providerID: 'fixture', id: 'second' }, previous: { providerID: 'fixture', id: 'first' } };
  f.session.model = selection.model;
  f.messages.splice(1, 0, { id: 'started', type: 'assistant', content: [{ type: 'tool', name: 'subagent',
    state: { status: 'completed', metadata: { sessionID: 'ses_owned' }, content: [] } }] }, selection,
  { id: 'completion', type: 'synthetic', metadata: { source: 'subagent', childID: 'ses_owned', state: 'completed' } });
  const prior = await f.invoke({ args: ['native', 'task', 'create'] });
  assert.equal(JSON.parse(prior.content).sourceMessageId, 'human');
  f.messages.splice(-2, 0, { id: 'follow-up', type: 'user', text: 'Continue this task with the selected model', time: { created: 3 } });
  const result = await f.invoke({ args: ['native', 'task', 'create'] });
  assert.equal(JSON.parse(result.content).sourceMessageId, 'follow-up');
});

test('an accepted Relay prompt never inherits an earlier human operator context through instruction loads', async () => {
  const f = fixture();
  f.current = { execution: null };
  f.messages.splice(-1, 0, { id: 'relay-run', type: 'user', text: 'Assigned task', metadata: { herdrRelayInvocation: 'relay-run' } },
    { id: 'instruction', type: 'synthetic', metadata: { instruction: { paths: ['/workspace/AGENTS.md'] } } });
  await assert.rejects(f.invoke({ args: ['native', 'task', 'create'] }), /No matching active execution/); assert.equal(f.calls.length, 0);
});

test('CLI can run before OpenCode adds the assistant message to the transcript', async () => {
  const f = fixture();
  f.messages.pop();
  f.messages.push({ id: 'notice', type: 'user', parts: [{ type: 'text', text: 'New Plan wording', synthetic: true }] });
  const response = await f.invoke({ args: ['native', 'task', 'create'] });
  assert.equal(JSON.parse(response.content).sourceMessageId, 'human');
  assert.equal(f.calls[0].operatorContextFile, '/node/operator.json');
});

test('a matching accepted execution uses worker CLI context and cannot become an operator or lifecycle request', async () => {
  const f = fixture();
  f.messages[0] = { id: 'assigned', type: 'user', text: 'Comment on the assigned task', time: { created: 1 }, metadata: { herdrRelayInvocation: 'assigned' } };
  f.current = { execution: { id: 'execution', runId: 'run', state: 'accepted', cancellationRequested: false }, sourceMessageId: 'assigned' };
  await f.invoke({ args: ['native', 'task', 'comment', '--key', 'comment', '--file', '{payload}'], payload: { taskId: 'task', body: 'Progress' } });
  assert.equal(f.calls[0].operatorContextFile, undefined); assert.equal(f.calls[0].executionSource.executionId, 'execution');
  assert.equal(f.calls[0].workerContextFile, '/node/worker.json');
  const list = await f.invoke({ args: ['native', 'task', 'attachments', 'REL-1'] });
  assert.equal(JSON.parse(list.content).authority, 'execution');
  assert.equal(f.calls.at(-1).executionSource.id, 'assigned'); assert.equal(f.calls.at(-1).agentReadSource, undefined);
  assert.equal(f.calls.at(-1).nodeConfigFile, undefined); assert.equal(f.calls.at(-1).stateDirectory, '/node');
  await assert.rejects(runRelayCli({ args: ['backend', 'install'], directory: '/workspace', executionSource: f.calls[0].executionSource },
    { run: () => assert.fail('Lifecycle commands must never execute') }), { code: 'execution_cli_scope' });
  f.current.sourceMessageId = 'other';
  await assert.rejects(f.invoke({ args: ['native', 'task', 'comment'] }), { code: 'execution_source_required' });
});

test('native interrupted-stream continuation preserves the actual human or assigned CLI source without acquiring authority', async () => {
  for (const assigned of [false, true]) {
    const f = fixture();
    if (assigned) {
      f.messages[0].metadata = { herdrRelayInvocation: 'human' };
      f.current = { execution: { id: 'execution', runId: 'run', state: 'accepted', cancellationRequested: false }, sourceMessageId: 'human' };
    }
    f.messages.splice(1, 0, { id: 'failed', type: 'assistant', time: { created: 2, completed: 3 }, finish: 'error',
      error: { type: 'provider.unknown', message: 'Fixture interruption' }, content: [] },
    { id: 'continuation', type: 'synthetic', time: { created: 4 },
      text: 'The previous response was interrupted. Continue from where you left off without repeating completed content.' });
    const result = await f.invoke({ args: ['native', 'task', 'comment'] });
    assert.equal(JSON.parse(result.content).sourceMessageId, 'human');
    assert.equal(f.calls[0].operatorContextFile, assigned ? undefined : '/node/operator.json');
    assert.equal(f.calls[0].executionSource?.executionId, assigned ? 'execution' : undefined);
    f.messages[2].metadata = { source: 'peer' };
    await f.invoke({ args: ['native', 'task', 'comment'] });
    assert.equal(f.calls.length, 2);
  }
});

test('approval notices can reconcile execution/preparation reads without a human phrase, active execution or operator credential', async () => {
  const f = fixture();
  f.messages[0] = { id: 'permission-notice', type: 'user', text: 'Recorded approval evidence, not a human instruction',
    metadata: { herdrRelayInvocation: 'permission-notice', herdrRelayNotice: 'permission' } };
  for (const args of [['native', 'execution', 'inspect', 'missing'], ['native', 'task', 'resolve', 'REL-285'], ['native', 'interactive', 'inspect', 'prepared'],
    ['native', 'task', 'attachments', 'REL-1']]) {
    await f.invoke({ args });
    assert.equal(f.calls.at(-1).agentReadSource.authority, 'agent_read'); assert.equal(f.calls.at(-1).operatorContextFile, undefined);
    assert.equal(f.calls.at(-1).executionSource, undefined);
    assert.equal(f.calls.at(-1).nodeConfigFile, undefined); assert.equal(f.calls.at(-1).stateDirectory, '/node');
  }
  await assert.rejects(runRelayCli({ args: ['native', 'execution', 'request'], directory: '/workspace', agentReadSource: { authority: 'agent_read' } },
    { run: () => assert.fail('Read-only notice must never dispatch') }), { code: 'agent_cli_read_only' });
  await assert.rejects(f.invoke({ args: ['native', 'task', 'create'] }), { code: 'execution_source_required', status: 403 });
  assert.equal(f.lookups.length, 0, 'Positively marked notices do not need an execution lookup');
});

test('headless CLI reads need no assignment and assigned task writes never borrow operator context', async () => {
  const f = fixture();
  f.worker.headlessSetupId = 'setup';
  f.session.metadata = { relayHeadlessSetup: 'setup' };
  await f.invoke({ args: ['native', 'task', 'list'] });
  assert.equal(f.calls[0].agentReadSource.authority, 'agent_read');
  assert.equal(f.lookups.length, 0);
  await assert.rejects(f.invoke({ args: ['native', 'task', 'edit'] }), { code: 'execution_source_required' });
  await assert.rejects(f.invoke({ args: ['native', 'command'] }), { code: 'execution_cli_scope' });
  f.messages[0].metadata = { herdrRelayInvocation: 'human' };
  f.current = { execution: { id: 'assigned', taskId: 'task', state: 'accepted', runId: 'run' }, sourceMessageId: 'human' };
  for (const action of ['edit', 'comment', 'attach']) {
    await f.invoke({ args: ['native', 'task', action] });
    assert.equal(f.calls.at(-1).executionSource.executionId, 'assigned');
  }
  assert.ok(f.calls.every(call => !call.operatorContextFile && !call.nodeConfigFile && call.workerContextFile === '/node/worker.json'));
});

test('run result wakeups use task mutation operator authority, unlike permission, question and message notices', async () => {
  const f = fixture();
  f.messages[0] = { id: 'report', type: 'user', text: 'Scheduled report', time: { created: 1 },
    metadata: { herdrRelayInvocation: 'report', herdrRelayRunResult: 'occurrence' } };
  const commands = ['create', 'edit', 'comment'].map(verb => ['native', 'task', verb]);
  for (const args of commands) {
    const result = JSON.parse((await f.invoke({ args })).content);
    assert.equal(result.authority, 'human_operator');
    assert.equal(result.sourceMessageId, 'report');
    assert.equal(f.calls.at(-1).operatorContextFile, '/node/operator.json');
    assert.equal(f.calls.at(-1).executionSource, undefined);
  }
  for (const herdrRelayNotice of ['permission', 'question', 'message']) {
    // The notice type takes precedence even if other metadata is present.
    f.messages[0].metadata.herdrRelayNotice = herdrRelayNotice;
    for (const args of commands) await assert.rejects(f.invoke({ args }), { code: 'execution_source_required', status: 403 });
    assert.equal(JSON.parse((await f.invoke({ args: ['native', 'task', 'list'] })).content).authority, 'enrolled_read_only');
    assert.equal(f.calls.at(-1).operatorContextFile, undefined);
  }
  assert.equal(f.lookups.length, 0);
  assert.equal(f.calls.length, 6);
});

test('grant administration requires fresh human input in the caller’s turn, including across tool steps', async () => {
  const f = fixture(), [earlier, caller] = f.messages;
  const wakeup = { id: 'wakeup', type: 'synthetic', text: 'Follow up on the result.' };
  const syntheticUser = { id: 'synthetic-user', type: 'user', text: wakeup.text, parts: [{ type: 'text', synthetic: true, text: wakeup.text }] };
  const nonTool = { id: 'finished', type: 'assistant', time: { created: 2, completed: 3 }, content: [{ type: 'text', text: 'Done.' }] };
  const grant = action => ({ args: ['native', 'command', '--file', '{payload}'], payload: { key: action, action, payload: { id: 'grant' } } });
  for (const previous of [
    [{ id: 'idle', type: 'idle', outcome: 'succeeded' }, wakeup],
    [{ ...nonTool, finish: 'stop' }, wakeup],
    [nonTool, wakeup],
    [syntheticUser],
  ]) {
    f.messages = [earlier, ...previous, caller];
    await assert.rejects(f.invoke(grant('grant.decide')), { code: 'human_source_required', status: 403 });
    await assert.rejects(f.invoke(grant('grant.revoke')), { code: 'human_source_required', status: 403 });
  }
  assert.equal(f.calls.length, 0);

  const fresh = { id: 'fresh', type: 'user', text: 'Approve this request and revoke its grant.', time: { created: 4 } };
  f.messages = [earlier, nonTool, wakeup, fresh, caller];
  const approved = JSON.parse((await f.invoke(grant('grant.decide'))).content);
  assert.equal(approved.sourceMessageId, fresh.id);
  f.messages.splice(-1, 0, { id: 'step', type: 'assistant', finish: 'tool-calls', time: { created: 5, completed: 6 },
    content: [{ type: 'tool', name: 'relay_cli', state: { status: 'completed' } }] });
  const revoked = JSON.parse((await f.invoke(grant('grant.revoke'))).content);
  assert.equal(revoked.sourceMessageId, fresh.id);
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every(call => call.operatorContextFile === '/node/operator.json'));
});

test('only a current human turn, including a Matrix owner, may administer grants through relay_cli', async () => {
  const f = fixture(), [human, assistant] = f.messages;
  const cli = operation => f.invoke({ args: ['headless', operation, '--context', '{operator}'] });
  const legacyMatrix = { ...human, id: 'matrix', metadata: { herdrRelayMatrixChat: true, matrixRoomId: '!room:test', matrixSender: '@owner:test' } };
  const matrix = { ...legacyMatrix, metadata: { ...legacyMatrix.metadata, matrixOwnerOriginated: true } };
  const peer = { ...matrix, metadata: { ...matrix.metadata, matrixSender: '@agent:test', matrixOwnerOriginated: false, source: 'relay_matrix_peer' } };
  const wakeup = { id: 'wake', type: 'synthetic', text: 'Follow up.' };
  const notice = metadata => ({ ...human, id: 'notice', metadata: { herdrRelayInvocation: 'notice', ...metadata } });
  for (const trail of [
    [legacyMatrix],
    [peer],
    [wakeup],
    [{ id: 'idle', type: 'idle' }],
    [{ id: 'idle', type: 'idle' }, wakeup],
    [notice({ herdrRelayNotice: 'message' })],
    [notice({ herdrRelayRunResult: 'occurrence' })],
  ]) {
    f.messages = [human, ...trail, assistant];
    for (const operation of ['grant', 'revoke']) {
      await assert.rejects(cli(operation), { code: 'human_source_required', status: 403 });
    }
  }
  assert.equal(f.calls.length, 0);
  f.messages = [human, peer, assistant];
  const read = JSON.parse((await f.invoke({ args: ['native', 'task', 'list'] })).content);
  assert.equal(read.authority, 'enrolled_read_only');
  assert.equal(f.calls.at(-1).operatorContextFile, undefined);
  for (const ownerInput of [human, matrix]) {
    f.messages = [wakeup, ownerInput, assistant];
    for (const operation of ['grant', 'revoke']) {
      const result = JSON.parse((await cli(operation)).content);
      assert.equal(result.sourceMessageId, ownerInput.id);
      assert.equal(f.calls.at(-1).operatorContextFile, '/node/operator.json');
    }
  }
});

test('attachment reads never fall back to enrolled read-only scope on an untagged Relay invocation', async () => {
  const accepted = { execution: { id: 'execution', runId: 'run', state: 'accepted', cancellationRequested: false }, sourceMessageId: 'assigned' };
  for (const code of ['lookup_failed', 'reconciliation_failed', 'work_ambiguous']) {
    const f = fixture();
    f.messages[0] = { id: 'assigned', type: 'user', metadata: { herdrRelayInvocation: 'assigned' } };
    f.currentError = Object.assign(new Error(code), { code });
    await assert.rejects(f.invoke({ args: ['native', 'task', 'attachments', 'REL-1'] }), error => error === f.currentError);
    assert.equal(f.lookups[0][2], '/work/current'); assert.equal(f.calls.length, 0);
  }
  for (const current of [{ ...accepted, blocked: true }, { ...accepted, execution: { ...accepted.execution, cancellationRequested: true } },
    { ...accepted, sourceMessageId: 'another-assignment' }, { ...accepted, execution: { ...accepted.execution, state: 'completed' } }]) {
    const f = fixture();
    f.messages[0] = { id: 'assigned', type: 'user', metadata: { herdrRelayInvocation: 'assigned' } };
    f.current = current;
    await assert.rejects(f.invoke({ args: ['native', 'task', 'attachments', 'REL-1'] }), { code: 'execution_source_required', status: 403 });
    assert.equal(f.lookups[0][2], '/work/current'); assert.equal(f.calls.length, 0);
  }
});

test('headless, peer/scheduled input and stale human input cannot use the interactive operator bridge', async () => {
  for (const mode of ['headless', 'scheduled', 'peer', 'synthetic', 'newer', 'moved']) {
    const f = fixture();
    if (mode === 'headless') f.worker.headlessSetupId = 'setup';
    if (mode === 'scheduled' || mode === 'peer') f.messages[0].metadata = { herdrRelayInvocation: 'notice' };
    if (mode === 'synthetic') f.messages[0] = { id: 'synthetic', type: 'synthetic', text: 'Do things' };
    if (mode === 'newer') f.onPermission = () => { f.messages.push({ id: 'new-user', type: 'user', text: 'Stop', time: { created: 2 } }); };
    if (mode === 'moved') f.session.location.directory = '/different';
    await assert.rejects(f.invoke({ args: ['native', 'task', 'create'] })); assert.equal(f.calls.length, 0, mode);
  }
});

test('CLI coverage is a transport, not a second list of permitted operations', async () => {
  const calls = [], run = async (binary, args, options) => { calls.push({ binary, args, options }); return { stdout: '{}', stderr: '' }; };
  for (const args of [
    ['native', 'task', 'create'], ['native', 'task', 'edit'], ['native', 'task', 'comment'], ['native', 'execution', 'request'],
    ['native', 'schedule', 'create'], ['native', 'agent', 'attach'], ['native', 'work', 'read'], ['native', 'interactive', 'dispatch'],
    ['native', 'command'], ['native', 'task', 'migrate-references'], ['headless', 'grant'], ['headless', 'setup'], ['headless', 'provision'],
    ['node', 'configure-interactive'], ['node', 'join'], ['node', 'bootstrap'], ['node', 'upgrade'], ['backend', 'backup'],
    ['plugin', 'install'], ['skills', 'install'], ['doctor'], ['release', 'install'], ['upgrade', 'rollback'], ['tui', '--json'],
    ['native', 'a-future-cli-command'],
    ...nativeAdministrationGroups.map(group => [group, 'a-future-operation']),
  ]) {
    assert.equal((await runRelayCli({ args, directory: '/workspace', operatorContextFile: '/node/operator.json' }, { run })).exitCode, 0);
    assert.deepEqual(calls.at(-1).args.slice(1), args);
  }
  assert.ok(calls.every(call => !call.options.shell));
  await assert.rejects(runRelayCli({ args: ['task', 'create'], directory: '/workspace' }, { run }), { code: 'legacy_cli_not_supported' });
});

test('payload/context substitutions stay internal and uncertain effects are never retried', async t => {
  const root = mkdtempSync('/tmp/opencode/cli-bridge-unit-'); t.after(() => rmSync(root, { recursive: true, force: true }));
  const context = join(root, 'operator.json'); let calls = 0, file;
  const result = await runRelayCli({ args: ['native', 'task', 'create', '--context', '{operator}', '--file', '{payload}'], payload: { title: 'Exact payload' },
    directory: root, operatorContextFile: context }, { run: async (_binary, args) => {
    calls++; file = args.at(-1); assert.deepEqual(JSON.parse(readFileSync(file)), { title: 'Exact payload' }); assert.equal(args[args.indexOf('--context') + 1], context);
    throw Object.assign(Error('Lost reply'), { code: 'ETIMEDOUT', signal: 'SIGTERM', stdout: '{"token":"must-not-leak","id":"receipt"}' });
  } });
  t.after(() => rmSync(dirname(file), { recursive: true, force: true }));
  assert.equal(calls, 1); assert.equal(result.effectsUncertain, true); assert.equal(result.retainedPayloadFile, file);
  assert.equal(JSON.parse(result.stdout).token, '[redacted]');
  await assert.rejects(runRelayCli({ args: ['native', 'task', 'list', '--context', '/other/owner.json'], directory: root, operatorContextFile: context }), { code: 'cli_context_mismatch' });
  assert.doesNotMatch(cliBridgeOutput('{"password":"secret","nested":{"clientSecret":"secret"}}'), /secret/);
});

test('woken coordinator runs actual CLI task mutations with the scoped operator, which can also request peer execution', async t => {
  const root = mkdtempSync('/tmp/opencode/cli-bridge-live-'), backend = await startBackend({ database: join(root, 'backend.sqlite') });
  t.after(async () => { await backend.close(); rmSync(root, { recursive: true, force: true }); });
  const owner = nativeBackendClient({ url: backend.origin, token: backend.store.bootstrap().token });
  const bundleFile = join(root, 'bundle.json'), configFile = join(root, 'node.json');
  await createNodeBundle({ api: owner, output: bundleFile, key: 'node', name: 'Bridge node', url: backend.origin, mode: 'localUser' });
  const joined = await joinNode({ bundleFile, configFile });
  await owner('POST', '/v1/commands', { key: 'peer-node', action: 'node.enrol', payload: { id: 'peer-node', name: 'Other node' } });
  for (const id of ['source', 'target']) await owner('POST', '/v1/commands', { key: id, action: 'agent.enrol',
    payload: { id, nodeId: id === 'source' ? joined.nodeId : 'peer-node', name: id, directory: root } });
  const run = input => runRelayCli({ ...input, directory: root, sessionId: 'ses_source', operatorContextFile: join(root, 'operator.json'), nodeConfigFile: configFile });
  const f = fixture(), tools = new Map();
  f.worker.sessionId = 'ses_source';
  f.ctx.location.directory = f.session.location.directory = root;
  f.ctx.options.workerDirectory = root;
  f.messages[0] = { id: 'report', type: 'user', text: 'Scheduled report', metadata: { herdrRelayInvocation: 'report', herdrRelayRunResult: 'occurrence' } };
  registerCliBridge({ add: tool => tools.set(tool.name, tool) }, f.ctx, { connection: () => f.worker,
    workerContextPath: () => join(root, 'worker.json'), request: () => assert.fail('Run results do not need an active execution') });
  const invoke = async input => JSON.parse((await tools.get('relay_cli').execute(input,
    { sessionID: 'ses_source', messageID: 'assistant', agent: 'build', id: 'tool' })).content);
  const mutate = async (verb, key, payload) => {
    const result = await invoke({ args: ['native', 'task', verb, '--key', key, '--file', '{payload}'], payload });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.authority, 'human_operator');
    return JSON.parse(result.stdout);
  };
  const initial = { id: 'task', title: 'Review scheduled work' };
  const first = await mutate('create', 'report-task', initial);
  assert.equal(first.reference, 'REL-1');
  assert.equal((await mutate('create', 'report-task', initial)).id, first.id);
  const edited = await mutate('edit', 'report-edit', { id: 'task', expectedRevision: first.revision, changes: { title: 'Reviewed scheduled work' } });
  assert.equal(edited.title, 'Reviewed scheduled work');
  const note = await mutate('comment', 'report-comment', { id: 'note', taskId: 'task', body: 'Result reviewed' });
  assert.equal(note.body, 'Result reviewed');
  const inlineComment = await invoke({ args: ['native', 'command', '--context', '{operator}', '--file', '{payload}'],
    payload: { key: 'inline-note', action: 'comment.create', payload: { id: 'inline-note', taskId: 'task', body: 'Inline follow-up' } } });
  assert.equal(inlineComment.exitCode, 0, inlineComment.stderr);
  const pinned = await run({ args: ['native', 'command', '--file', '{payload}', '--context', '{operator}'],
    payload: { key: 'pin-source', action: 'agent.lifecycle', payload: { id: 'source', pinned: true } } });
  assert.equal(pinned.exitCode, 0, pinned.stderr);
  assert.equal(backend.store.get('agent', 'source').pinned, true);
  await assert.rejects(invoke({ args: ['native', 'command', '--file', '{payload}', '--file', 'other.json'],
    payload: { key: 'inline-note', action: 'comment.create' } }), { code: 'human_source_required', status: 403 });
  const request = await invoke({ args: ['native', 'execution', 'request', '--key', 'send-to-peer', '--file', '{payload}'],
    payload: { id: 'execution', taskId: 'task', taskRevision: edited.revision, targetAgentId: 'target', originAgentId: 'source', originConversation: 'ses_source', instructions: 'Perform the requested task.', reviewPolicy: 'human' } });
  assert.equal(request.exitCode, 0, request.stderr);
  const execution = JSON.parse(request.stdout);
  assert.equal(execution.targetAgentId, 'target'); assert.equal(execution.originConversation, 'ses_source'); assert.equal(execution.parentExecutionId, undefined);
  assert.equal(execution.targetNodeId, 'peer-node');
  assert.equal((await owner('GET', '/v1/tasks')).items.length, 1); assert.equal((await owner('GET', '/v1/executions')).items.length, 1);
  await owner('POST', '/v1/commands', { key: 'attach', action: 'agent.attach', payload: { id: 'source', expectedBindingRevision: 0,
    conversationId: 'ses_source', directory: root, bindingId: 'binding' } });
  const pending = { id: 'pending', revision: 1, kind: 'interactive', state: 'awaiting_approval', requestHash: 'pending-hash',
    nodeId: joined.nodeId, requesterAgentId: 'source', directory: root,
    scope: { roots: [root] }, operation: { id: 'pending', nodeId: joined.nodeId, requesterAgentId: 'source', directory: root, name: 'Pending agent' } };
  backend.store.save('grant_request', pending);
  const command = (key, action, payload) => ({ args: ['native', 'command', '--file', '{payload}'], payload: { key, action, payload } });
  const approve = command('approve', 'grant.decide', { id: pending.id, expectedRevision: pending.revision, requestHash: pending.requestHash, decision: 'approve_once' });
  const revoke = id => command('revoke', 'grant.revoke', { id, expectedRevision: 1, kind: 'interactive' });
  for (const input of [approve, revoke('pending'), { args: ['native', 'command', '--file=opaque.json'] },
    { args: ['headless', 'revoke'] }, { args: ['native', 'interactive', 'grant'] }, { args: ['native', 'task-reference', 'grant'] }])
    await assert.rejects(invoke(input), { code: 'human_source_required', status: 403 });
  assert.equal(backend.store.get('grant_request', pending.id).state, 'awaiting_approval');
  const [notice, assistant] = f.messages;
  f.messages[0] = { id: 'human', type: 'user', text: 'Approve the request and revoke its grant.', time: { created: 1 } };
  const human = f.messages[0];
  f.messages = [notice, assistant, human];
  await assert.rejects(invoke(approve), { code: 'human_source_required', status: 403 });
  f.messages = [notice, human];
  await assert.rejects(invoke(approve), { code: 'human_source_required', status: 403 });
  f.messages = [notice, human, assistant];
  const approved = await invoke(approve); assert.equal(approved.exitCode, 0, approved.stderr);
  const grantId = JSON.parse(approved.stdout).grantId;
  assert.equal(backend.store.get('provision_grant', grantId).state, 'active');
  const revoked = await invoke(revoke(grantId)); assert.equal(revoked.exitCode, 0, revoked.stderr);
  assert.equal(backend.store.get('provision_grant', grantId).state, 'revoked');
  const refused = await run({ args: ['native', 'command', '--context', '{operator}', '--file', '{payload}'],
    payload: { key: 'no-root', action: 'node.enrol', payload: { id: 'not-authorised', name: 'No root access' } } });
  assert.notEqual(refused.exitCode, 0); assert.match(refused.stderr, /forbidden|Backend-root/);
});
