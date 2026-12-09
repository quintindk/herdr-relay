import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeOpenCodeV2, observeV2, checkV2Version } from '../native.mjs';

const invocation = { messageId: 'owned', prompt: 'work', priorMessageIds: ['prior'] };
const user = { id: 'owned', type: 'user', text: 'work' };
const terminal = { id: 'terminal', type: 'idle', outcome: 'succeeded' };
const snapshot = messages => ({ messages, idle: true, inbox: [] });
const falsyProvenance = [{ herdrRelayInvocation: '' }, { notification: false }, { synthetic: null }];

test('native version admission accepts 2.x without admitting other majors or malformed versions', () => {
  for (const version of ['2.0.0', '2.1.0', '2.1.2', '2.2.0', '2.2.5', '2.99.10', '2.2.0-beta.1', '2.2.0+build.3', '2.2.0-beta.1+build.3']) assert.equal(checkV2Version(version), version);
  for (const version of ['1.18.29', '3.0.0', '12.1.2', '2', '2.x', '2.1', 'v2.1.2', '2.01.2', '2.1.2extra', '2.1.2-', '2.1.2+..', '2.1.2\n', undefined]) {
    assert.throws(() => checkV2Version(version), { code: 'unsupported_native_version' });
  }
});

test('v2 observation requires owned prompt and correlated idle evidence, not global idle alone', () => {
  assert.equal(observeV2(snapshot([terminal]), invocation).state, 'uncertain');
  assert.equal(observeV2(snapshot([user]), invocation).state, 'observed');
  assert.equal(observeV2(snapshot([{ ...user, text: 'different' }, terminal]), invocation).state, 'conflict');
  assert.deepEqual(observeV2(snapshot([user, terminal]), invocation), { state: 'finished', messageId: 'terminal', outcome: 'succeeded' });
  for (const outcome of ['failed', 'interrupted']) {
    assert.equal(observeV2(snapshot([user, { ...terminal, outcome }]), invocation).outcome, outcome);
  }
});

test('foreign input fences a turn but later input cannot erase its original terminal receipt', () => {
  const foreign = { id: 'foreign', type: 'user', text: 'other work' };
  assert.equal(observeV2(snapshot([user, foreign, terminal]), invocation).reason, 'concurrent_native_input');
  assert.equal(observeV2(snapshot([user, terminal, foreign]), invocation).state, 'finished');
  assert.equal(observeV2({ ...snapshot([user, terminal]), inbox: [{ id: 'queued' }] }, invocation).state, 'observed');
  assert.equal(observeV2({ ...snapshot([user, terminal]), idle: false }, invocation).state, 'observed');
});

test('automatic instruction loading and correlated completions do not falsely conflict a native run', () => {
  const instruction = { id: 'instruction', type: 'synthetic', metadata: { instruction: { paths: ['/work/nested/AGENTS.md'] } } };
  const tool = { id: 'tool', type: 'assistant', content: [{ type: 'tool', name: 'shell', state: { status: 'completed', content: 'shell ID sh_exact' } }] };
  const completion = { id: 'completion', type: 'synthetic', metadata: { source: 'shell', shellID: 'sh_exact', state: 'completed' } };
  assert.equal(observeV2(snapshot([user, instruction, tool, completion, terminal]), invocation).state, 'finished');
  assert.equal(observeV2(snapshot([user, instruction, { ...completion, metadata: { ...completion.metadata, shellID: 'other' } }, terminal]), invocation).state, 'conflict');
  assert.equal(observeV2(snapshot([user, { id: 'peer', type: 'synthetic', text: 'Instructions from /work/AGENTS.md' }, terminal]), invocation).state, 'conflict');
});

test('interactive observation accepts only a pre-prompt completion matched to a prior terminal TUI shell', () => {
  const shell = { id: 'shell-message', type: 'shell', shellID: 'sh_pull', status: 'exited' };
  const completion = { id: 'shell-output', type: 'synthetic', metadata: { source: 'shell', shellID: shell.shellID, state: 'completed' } };
  const interactive = { ...invocation, interactive: true, priorMessageIds: [shell.id] };
  const result = observeV2(snapshot([shell, completion, user, terminal]), interactive);
  assert.equal(result.state, 'finished');
  assert.equal(result.messageId, terminal.id);
  assert.deepEqual(result.interaction.inputIds, [], 'Shell output does not become human input');

  const concurrent = { ...shell, id: 'concurrent-shell' };
  const spoofed = { ...completion, metadata: { ...completion.metadata, shellID: 'sh_unknown' } };
  const running = { ...shell, status: 'running' };
  for (const [messages, unexpected] of [
    [[concurrent, completion, user, terminal], concurrent],
    [[shell, spoofed, user, terminal], spoofed],
    [[running, completion, user, terminal], completion],
    [[shell, user, completion, terminal], completion],
  ]) {
    assert.deepEqual(observeV2(snapshot(messages), interactive), {
      state: 'conflict', reason: 'concurrent_native_input', inputId: unexpected.id, inputType: unexpected.type,
    });
  }
});

test('native failure diagnostics retain useful stage/code without exposing provider bodies or credentials', () => {
  const missing = observeV2(snapshot([user, { ...terminal, outcome: 'failed', error: { type: 'unknown', message: 'Unknown execution' } }]), invocation);
  assert.equal(missing.failure.code, 'scheduled_execution_missing'); assert.equal(missing.failure.stage, 'context');
  const provider = observeV2(snapshot([user, { ...terminal, outcome: 'failed', error: { type: 'provider', message: 'secret-token and private response' } }]), invocation);
  assert.equal(provider.failure.code, 'provider'); assert.doesNotMatch(JSON.stringify(provider), /secret-token|private response/);
  for (const message of ['input item does not belong to this connection', 'Input item ID does not belong to this connection.']) {
    const error = { type: 'provider.auth', status: 401, message, response: { body: 'private provider body' } };
    const receipt = observeV2(snapshot([user, { ...terminal, outcome: 'failed', error }]), invocation);
    assert.equal(receipt.failure.code, 'provider_history_connection_mismatch');
    assert.doesNotMatch(JSON.stringify(receipt), /private provider body/);
  }
  const unauthorised = observeV2(snapshot([user, { ...terminal, outcome: 'failed', error: { type: 'provider.auth', status: 401, message: 'Expired login' } }]), invocation);
  assert.notEqual(unauthorised.failure.code, 'provider_history_connection_mismatch');
});

test('versioned snapshot traverses native pages and rejects changed identity', async () => {
  let pages = 0;
  const session = { id: 'session', projectID: 'project', location: { directory: '/workspace' }, time: { created: 1 } };
  const client = {
    session: { get: async () => session, active: async () => ({}), inbox: { list: async () => [] } },
    message: { list: async input => {
      pages++;
      return input.cursor ? { data: [terminal], cursor: {} } : { data: [user], cursor: { next: 'page-2' } };
    } },
  };
  const native = new NativeOpenCodeV2(client, { sessionId: 'session', projectId: 'project', directory: '/workspace', createdAt: 1 });
  assert.deepEqual(await native.snapshot(), { messages: [user, terminal], truncated: false, idle: true, inbox: [] });
  assert.equal(pages, 2);
  session.location.directory = '/replacement';
  await assert.rejects(native.snapshot(), { code: 'native_identity_mismatch' });
});

function paginatedTranscript(messages, firstPageSize = 100) {
  const identity = { sessionId: 'session', projectId: 'project', directory: '/workspace', createdAt: 1 };
  const session = { id: identity.sessionId, projectID: identity.projectId, location: { directory: identity.directory }, time: { created: identity.createdAt } };
  const calls = [];
  const native = new NativeOpenCodeV2({
    session: { get: async () => session, active: async () => ({}), inbox: { list: async () => [] } },
    message: { list: async input => {
      calls.push(input);
      const [order, offset] = input.cursor ? input.cursor.split(':') : [input.order, 0];
      const start = Number(offset), end = Math.min(messages.length, start + (start ? 100 : firstPageSize));
      const data = order === 'asc' ? messages.slice(start, end) : messages.slice(messages.length - end, messages.length - start).reverse();
      return { data, cursor: end === messages.length ? {} : { next: `${order}:${end}` } };
    } },
  }, identity);
  return { native, calls, messages };
}

test('snapshot filters only corroborated terminal TUI shell inbox items while the session is idle', async () => {
  const shells = [
    { id: 'exited', type: 'shell', shellID: 'sh_exit', status: 'exited' },
    { id: 'timeout', type: 'shell', shellID: 'sh_timeout', status: 'timeout' },
    { id: 'killed', type: 'shell', shellID: 'sh_kill', status: 'killed' },
    { id: 'running', type: 'shell', shellID: 'sh_run', status: 'running' },
    { id: 'invalid', type: 'shell', shellID: 'invalid', status: 'exited' },
  ];
  const item = (shellID, state = 'completed', extra = {}) => ({ type: 'synthetic',
    payload: { metadata: { source: 'shell', shellID, state, ...extra } } });
  const blocking = [
    { type: 'user' }, { type: 'compaction' }, { type: 'move' },
    item('sh_run'), item('sh_unknown'), item('invalid'), item('sh_exit', 'running'),
    item('sh_exit', 'completed', { source: 'subagent' }),
    item('sh_exit', 'completed', { herdrRelayInvocation: 'owned' }),
    item('sh_exit', 'completed', { notification: true }),
    item('sh_exit', 'completed', { synthetic: true }),
    ...falsyProvenance.map(metadata => item('sh_exit', 'completed', metadata)),
  ];
  const inbox = [item('sh_exit'), ...blocking, item('sh_timeout', 'failed'), item('sh_kill', 'cancelled'), item('sh_exit')];
  const { native } = paginatedTranscript(shells);
  native.client.session.inbox.list = async () => inbox;
  assert.deepEqual(await native.snapshot(), { messages: shells, truncated: false, idle: true, inbox: blocking,
    passiveShellIds: ['sh_exit', 'sh_timeout', 'sh_kill'] });

  native.client.session.active = async () => ({ [native.identity.sessionId]: { type: 'running' } });
  assert.deepEqual(await native.snapshot(), { messages: shells, truncated: false, idle: false, inbox });
});

function largeTranscript() {
  const messages = Array.from({ length: 10500 }, (_, index) => ({ id: `m-${index}`, type: 'user', text: 'Earlier input' }));
  messages[10349] = user;
  messages[10350] = terminal;
  return paginatedTranscript(messages);
}

test('snapshot of a known invocation pages only the descending tail and observes the original terminal', async () => {
  const { native, calls, messages } = largeTranscript();
  const owned = { ...invocation, priorMessageIds: messages.slice(10149, 10349).map(message => message.id) };
  const result = await native.snapshot({ sinceMessageId: owned.messageId, priorMessageIds: owned.priorMessageIds });
  assert.deepEqual(calls, [{ sessionID: 'session', order: 'desc', limit: 100 }, { sessionID: 'session', cursor: 'desc:100' }]);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.messages, messages.slice(-200));
  assert.deepEqual(observeV2(result, owned), { state: 'finished', messageId: 'terminal', outcome: 'succeeded' });

  for (const sinceMessageId of ['m-0', 'm-499']) {
    calls.length = 0;
    await assert.rejects(native.snapshot({ sinceMessageId, priorMessageIds: ['m-498'] }), { code: 'native_snapshot_incomplete' });
    assert.equal(calls.length, 101, 'Reject even an anchor found on the first over-budget page');
  }
});

test('a newest anchor in a 10,001-message session needs only one page when prior IDs are omitted', async () => {
  const prior = Array.from({ length: 10_000 }, (_, index) => ({ id: `m${index}`, type: 'user', text: 'Earlier input' }));
  const { native, calls } = paginatedTranscript([...prior, user]);
  const result = await native.snapshot({ sinceMessageId: user.id });
  assert.deepEqual(calls, [{ sessionID: 'session', order: 'desc', limit: 100 }]);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.messages.at(-1), user);
});

test('descending snapshots cross the prompt page boundary to expose foreign input before the owned prompt', async () => {
  const prior = Array.from({ length: 100 }, (_, index) => ({ id: `m${index}`, type: 'user', text: 'Earlier input' }));
  const foreign = { id: 'm100', type: 'user', text: 'Foreign input' };
  const owned = { ...user, id: 'm101' };
  const messages = [...prior, foreign, owned, { ...terminal, id: 'm102' }];
  const run = { ...invocation, messageId: owned.id, priorMessageIds: prior.map(message => message.id) };
  for (const newestPageSize of [2, 100]) {
    // Put the owned prompt at the oldest position of both a short and a full
    // page. The adjacent foreign input and the prior IDs are on page two.
    const later = Array.from({ length: newestPageSize - 2 }, (_, i) => ({ id: `later-${i}`, type: 'assistant', content: [] }));
    const { native, calls } = paginatedTranscript([...messages, ...later], newestPageSize);
    const result = await native.snapshot({ sinceMessageId: run.messageId, priorMessageIds: run.priorMessageIds });
    assert.deepEqual(calls, [{ sessionID: 'session', order: 'desc', limit: 100 }, { sessionID: 'session', cursor: `desc:${newestPageSize}` }]);
    assert.equal(result.truncated, true);
    assert.deepEqual(observeV2(result, run), { state: 'conflict', reason: 'concurrent_native_input', inputId: foreign.id, inputType: 'user' });
  }
});

test('admission evidence verifies a flushed shell completion outside the descending tail, before the prompt only', async () => {
  const shell = { id: 'shell-message', type: 'shell', shellID: 'sh_exact', status: 'exited' };
  const prior = { id: 'prior', type: 'agent-switched' };
  const messages = [shell, prior];
  const completion = { id: 'shell-output', type: 'synthetic', metadata: { source: 'shell', shellID: shell.shellID, state: 'completed' } };
  const { native } = paginatedTranscript(messages, 4);
  native.client.session.inbox.list = async () => [{ type: 'synthetic', payload: { metadata: completion.metadata } }];
  const before = await native.snapshot();
  assert.deepEqual(before.passiveShellIds, ['sh_exact']);
  native.client.session.inbox.list = async () => [];
  const owned = { ...invocation, priorMessageIds: before.messages.map(message => message.id), priorShellIds: before.passiveShellIds };
  const tail = () => native.snapshot({ sinceMessageId: owned.messageId, priorMessageIds: owned.priorMessageIds });

  messages.push(completion, user, terminal);
  const observed = await tail();
  assert.deepEqual(observed.messages, [prior, completion, user, terminal]);
  assert.equal(observed.truncated, true);
  for (const interactive of [true, false]) {
    const run = { ...owned, interactive };
    assert.equal(observeV2(observed, run).state, 'finished');
    const conflict = { state: 'conflict', reason: 'concurrent_native_input', inputId: completion.id, inputType: 'synthetic' };
    assert.deepEqual(observeV2(observed, { ...run, priorShellIds: [] }), conflict);
    for (const metadata of [{ shellID: 'sh_spoofed' }, { notification: true }, { state: 'running' }, ...falsyProvenance]) {
      const untrusted = { ...completion, metadata: { ...completion.metadata, ...metadata } };
      assert.deepEqual(observeV2({ ...observed, messages: [prior, untrusted, user, terminal] }, run), conflict);
    }
    assert.deepEqual(observeV2({ ...observed, messages: [prior, user, completion, terminal] }, run), conflict);
    const concurrent = { ...shell, id: 'new-shell', shellID: 'sh_new', status: 'running' };
    assert.deepEqual(observeV2({ ...observed, messages: [prior, concurrent, completion, user, terminal] }, run), {
      state: 'conflict', reason: 'concurrent_native_input', inputId: concurrent.id, inputType: 'shell',
    });
  }
});

test('descending snapshots reject duplicate IDs across pages', async () => {
  const prior = { id: 'prior', type: 'user', text: 'Earlier input' };
  const { native } = paginatedTranscript([prior, terminal, user, terminal], 2);
  await assert.rejects(native.snapshot({ sinceMessageId: user.id, priorMessageIds: [prior.id] }), { code: 'invalid_native_response' });
});

test('an oversized ascending snapshot falls back to the latest chronological window', async () => {
  const { native, calls, messages } = largeTranscript();
  const result = await native.snapshot();
  assert.equal(result.truncated, true);
  assert.deepEqual(result.messages, messages.slice(-200));
  assert.deepEqual(calls[0], { sessionID: 'session', order: 'asc', limit: 100 });
  assert.equal(calls.length, 103);
  assert.deepEqual(calls.slice(-2), [{ sessionID: 'session', order: 'desc', limit: 100 }, { sessionID: 'session', cursor: 'desc:100' }]);
  assert.deepEqual((await native.snapshot({ tailLimit: 150 })).messages, messages.slice(-150));
});

test('availability verifies the pinned chat and never reads its transcript or inbox', async () => {
  let identityReads = 0, activityReads = 0;
  const identity = { sessionId: 'session', projectId: 'project', directory: '/workspace', createdAt: 1 };
  const session = { id: 'session', projectID: 'project', location: { directory: '/workspace' }, time: { created: 1 } };
  let active = { other: { type: 'running' } };
  const native = new NativeOpenCodeV2({
    session: {
      get: async input => { assert.deepEqual(input, { sessionID: 'session' }); identityReads++; return session; },
      active: async () => { activityReads++; return active; },
      inbox: { list: () => assert.fail('Presence must not fetch queued input') },
    },
    message: { list: () => assert.fail('Presence must not fetch messages') },
  }, identity);
  assert.equal(await native.availability(), 'available');
  active.session = { type: 'running' };
  assert.equal(await native.availability(), 'busy');
  active = [];
  await assert.rejects(native.availability(), { code: 'invalid_native_response' });
  active = {};
  session.projectID = 'global';
  assert.equal(await native.availability(), 'available');
  assert.equal(identityReads, 4);
  assert.equal(activityReads, 4);
});

test('snapshot rejects looping native cursors instead of silently truncating', async () => {
  let page = 0;
  const native = new NativeOpenCodeV2({
    session: { get: async () => ({ id: 's', projectID: 'p', location: { directory: '/work' }, time: { created: 1 } }) },
    message: { list: async () => ({ data: [{ id: `m-${page++}` }], cursor: { next: 'loop' } }) },
  }, { sessionId: 's', projectId: 'p', directory: '/work', createdAt: 1 });
  await assert.rejects(native.snapshot(), { code: 'invalid_native_cursor' });
});

test('project ID drift alone still verifies the exact session without changing the saved identity', async () => {
  const identity = { sessionId: 'session', projectId: 'old-project', directory: '/workspace', createdAt: 1 };
  const session = { id: identity.sessionId, projectID: 'global', location: { directory: identity.directory }, time: { created: identity.createdAt } };
  const native = new NativeOpenCodeV2({ session: { get: async () => session } }, identity);
  assert.deepEqual(await native.verify(), session);
  assert.deepEqual(native.identity, identity);
});

test('verify and availability still reject changed session identity, archive/revert or blank project ID', async () => {
  const identity = { sessionId: 'session', projectId: 'old-project', directory: '/workspace', createdAt: 1 };
  const base = { id: identity.sessionId, projectID: 'new-project', location: { directory: identity.directory }, time: { created: identity.createdAt } };
  for (const patch of [{ id: 'other' }, { location: { directory: '/elsewhere' } }, { time: { created: 2 } },
    { time: { created: 1, archived: 2 } }, { revert: {} }, { projectID: '' }, { projectID: '   ' }, { projectID: undefined }]) {
    const native = new NativeOpenCodeV2({ session: { get: async () => ({ ...base, ...patch }),
      active: () => assert.fail('Unverified identity must not read activity') } }, identity);
    await assert.rejects(native.verify(), error => {
      assert.equal(error.code, 'native_identity_mismatch'); assert.equal(error.status, 409);
      assert.match(error.message, /Do not automatically reattach/); assert.doesNotMatch(error.message, /\/attach/);
      return true;
    });
    await assert.rejects(native.availability(), { code: 'native_identity_mismatch', status: 409 });
  }
});
