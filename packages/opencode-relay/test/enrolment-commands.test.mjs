import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { autoAttachmentCandidate, registerEnrolmentCommands, runEnrolmentCli } from '../enrolment-commands.mjs';
import { enrolmentOutboxName } from '../enrolment-outbox.mjs';

function fixture(t) {
  const f = { session: 'ses_current', runtime: 'one', commands: [], calls: [], events: new Map(), toasts: [], records: [],
    createdSessions: new Map(), creates: [], navigations: [], model: { providerID: 'fixture', modelID: 'selected', variant: 'high' },
    sessionDirectory: '/workspace', outbox: { pending: null, sessionCreation: null }, legacyOutbox: { pending: null, sessionCreation: null },
    enrolments: [{ id: 'wright', name: 'Wright', directory: '/workspace', autoAttach: true,
      installedSchedules: 2, obligations: [], receiver: { state: 'active', conversationId: 'ses_old', generation: 1 } }] };
  f.confirm = async ({ title }) => title !== 'Enable Matrix remote access?';
  f.stores = new Map([['enrolment-outbox', f.legacyOutbox], [enrolmentOutboxName('/private/node.json', '/workspace'), f.outbox]]);
  f.renames = [];
  f.renameWorkspace = async (_ctx, receipt, options) => { assert.equal(options.current(), true); f.renames.push(receipt); return { state: 'renamed' }; };
  f.runCli = async args => {
    f.calls.push(args);
    if (args[1] === 'enrolments') return structuredClone(f.enrolments);
    if (args[1] === 'relocate' && !args.includes('--apply')) return { state: 'relocation_preview', previewHash: 'a'.repeat(64) };
    if (args[0] === 'node') return { state: 'installed' };
    if (f.failure) throw Error('lost child-process reply');
    if (args[1] === 'remote') { f.enrolments[0].remote = args[2] === 'enable'; return f.enrolments[0]; }
    const sessionId = args[args.indexOf('--session') + 1];
    if (args[1] === 'relocate') f.enrolments[0].directory = args[args.indexOf('--directory') + 1];
    f.enrolments[0].receiver = { state: 'active', conversationId: sessionId, generation: 2 };
    return { configFile: '/private/node.json', agentId: 'wright', sessionId, generation: 2 };
  };
  f.createSession = async input => {
    f.creates.push(input);
    const session = { ...structuredClone(input), time: { created: Date.now() } };
    f.createdSessions.set(input.id, session);
    return session;
  };
  const ctx = { options: { ownerContextFile: '/private/owner.json', nativeNodeConfigFile: '/private/node.json' },
    location: { directory: '/workspace' },
    client: { rpc: () => ({ inspect: async () => ({ generation: f.runtime }) }),
      session: { get: async ({ sessionID }) => {
        if (f.createdSessions.has(sessionID)) return f.createdSessions.get(sessionID);
        if ([...f.stores.values()].some(outbox => sessionID === outbox.sessionCreation?.id)) throw Object.assign(Error('Session not found'), { status: 404 });
        return { id: sessionID, location: { directory: f.sessionDirectory }, ...(f.parentID ? { parentID: f.parentID } : {}) };
      }, create: input => f.createSession(input) } },
    data: { on: (name, callback) => { f.events.set(name, callback); return () => f.events.delete(name); } },
    storage: { store: (name, options) => {
      if (!f.stores.has(name)) f.stores.set(name, structuredClone(options.initial));
      const state = f.stores.get(name); return [state, async update => update(state)];
    } },
    ui: { model: { current: () => f.model }, router: { navigate: destination => {
      f.navigations.push(destination); f.session = destination.sessionID; f.track(f.session);
    } }, toast: { show: value => f.toasts.push(value) }, dialog: {
      confirm: options => f.confirm(options), prompt: async () => 'Wright', select: async () => 'wright',
    } },
    keymap: { layer: factory => { f.commands.push(...factory().commands); } },
  };
  f.stop = registerEnrolmentCommands(ctx, { selectedSession: () => f.session, runCli: args => f.runCli(args), record: e => f.records.push(e),
    renameWorkspace: (...args) => f.renameWorkspace(...args), refreshSidebar: () => { f.sidebarRefreshes = (f.sidebarRefreshes ?? 0) + 1; },
    interval: callback => { f.tick = callback; return {}; }, clear: () => { f.cleared = true; },
    observeSelection: listener => { f.track = listener; return () => {}; } });
  t.after(f.stop);
  f.run = name => f.commands.find(c => c.slash.name === name).run();
  return f;
}

test('/matrix disables existing remote access and enables it again after the gateway returns', async t => {
  const f = fixture(t);
  Object.assign(f.enrolments[0], { remote: true, matrixAvailable: false, receiver: { state: 'active', conversationId: f.session } });
  await f.run('matrix');
  assert.equal(f.enrolments[0].remote, false);
  assert.equal(f.toasts.at(-1).message, 'Matrix disabled for Wright.');
  f.enrolments[0].matrixAvailable = true;
  await f.run('matrix');
  assert.equal(f.enrolments[0].remote, true);
  assert.deepEqual(f.calls.filter(args => args[1] === 'remote'), ['disable', 'enable'].map(action =>
    ['agent', 'remote', action, 'wright', '--context', '/private/owner.json']));
  assert.deepEqual(f.records.filter(event => event.type === 'matrix_toggled'), [false, true].map(remote =>
    ({ type: 'matrix_toggled', sessionId: f.session, agentId: 'wright', remote })));
  assert.equal(f.sidebarRefreshes, 2);
  assert.deepEqual(f.toasts.at(-1), { message: 'Matrix enabled for Wright.', variant: 'success', sessionID: f.session });
});

test('/matrix requires the active receiver and refuses enabling without a gateway', async t => {
  const f = fixture(t);
  f.enrolments[0].receiver = { state: 'pending', conversationId: f.session };
  await f.run('matrix');
  assert.equal(f.toasts.at(-1).message, 'This chat is not attached to a Relay agent. Use /attach or /enrol first.');
  f.enrolments[0].receiver.state = 'active';
  await f.run('matrix');
  assert.equal(f.toasts.at(-1).message, 'Matrix gateway is not enabled on the Relay backend.');
  assert.equal(f.calls.filter(args => args[1] === 'remote').length, 0);
});

test('/matrix blocks concurrency, other enrolment commands and calls after disposal', async t => {
  const f = fixture(t), runCli = f.runCli;
  Object.assign(f.enrolments[0], { matrixAvailable: true, receiver: { state: 'active', conversationId: f.session } });
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  f.runCli = async args => { if (args[1] === 'remote') await pending; return runCli(args); };
  const toggle = f.run('matrix');
  await f.run('matrix'); await f.run('attach');
  finish(); await toggle;
  f.stop(); await f.run('matrix');
  assert.equal(f.calls.filter(args => args[1] === 'remote').length, 1);
  assert.equal(f.calls.filter(args => args[1] === 'attach').length, 0);
});

for (const answer of [true, false, undefined]) test(`enrol preserves the explicit Matrix choice (${answer})`, async t => {
  const f = fixture(t);
  f.enrolments[0].name = 'Different agent';
  const confirmations = [];
  f.confirm = async options => {
    confirmations.push(options.title);
    if (options.title !== 'Enable Matrix remote access?') return true;
    assert.match(options.message, /@wright on Matrix.*Wright remotely/);
    assert.equal(f.outbox.pending, null);
    return answer;
  };
  await f.run('enrol');
  assert.deepEqual(confirmations, ['Enrol and attach Relay agent', 'Enable Matrix remote access?']);
  assert.equal(f.calls.find(args => args[1] === 'enrol').includes('--remote'), answer === true);
});

for (const { matrixAvailable, remote, confirmRemote, expected } of [
  { matrixAvailable: true, remote: false, confirmRemote: true, expected: true },
  { matrixAvailable: true, remote: false, confirmRemote: false, expected: false },
  { matrixAvailable: true, remote: true, confirmRemote: true, expected: false },
  { matrixAvailable: false, confirmRemote: true, expected: false },
]) test(`attach Matrix offer: ${JSON.stringify({ matrixAvailable, remote, confirmRemote })}`, async t => {
  const f = fixture(t), titles = [];
  Object.assign(f.enrolments[0], { matrixAvailable, remote });
  f.confirm = async ({ title }) => { titles.push(title); return title.startsWith('Enable Matrix') ? confirmRemote : true; };
  await f.run('attach');
  assert.deepEqual(titles, ['Replace receiving conversation', ...(matrixAvailable && !remote ? ['Enable Matrix remote access for Wright?'] : [])]);
  const remoteCall = f.calls.find(args => args[1] === 'remote');
  assert.deepEqual(remoteCall, expected ? ['agent', 'remote', 'enable', 'wright', '--context', '/private/owner.json'] : undefined);
  assert.ok(f.records.some(event => event.type === 'receiver_attached'));
});

test('human-only attach command confirms exact receiver, persists immutable intent and starts only its Relay node', async t => {
  const f = fixture(t);
  let preview;
  f.confirm = async options => { preview = options.message; return true; };
  await f.run('attach');
  assert.match(preview, /ses_current/); assert.match(preview, /ses_old/);
  const call = f.calls.find(args => args[1] === 'attach');
  assert.ok(call.includes('--generation')); assert.equal(call[call.indexOf('--generation') + 1], '1');
  assert.equal(f.outbox.pending, null);
  assert.ok(f.calls.some(args => args[0] === 'node' && args[1] === 'ensure'));
  assert.equal(f.records.at(-1).type, 'receiver_attached');
  assert.equal(f.renames[0].agentName, 'Wright'); assert.equal(f.renames[0].sessionId, 'ses_current');
});

for (const command of ['enrol', 'attach']) test(`${command} offers an explicit move for its own chat instead of duplicating an enrolment`, async t => {
  const f = fixture(t); f.sessionDirectory = '/new-workspace';
  f.enrolments[0].receiver.conversationId = f.session;
  let confirmation;
  f.confirm = async value => { confirmation = value; return true; };
  await f.run(command);
  assert.equal(confirmation.title, 'Move existing Relay enrolment');
  assert.match(confirmation.message, /Previous workspace: \/workspace/); assert.match(confirmation.message, /New workspace: \/new-workspace/);
  const calls = f.calls.filter(args => args[1] === 'relocate');
  assert.equal(calls.length, 2); assert.equal(calls[0].includes('--apply'), false); assert.ok(calls[1].includes('--apply'));
  assert.equal(calls[1][calls[1].indexOf('--preview-hash') + 1], 'a'.repeat(64));
  assert.equal(f.calls.some(args => args[1] === 'enrol' || args[1] === 'attach'), false);
  assert.equal(f.renames[0].directory, '/new-workspace');
});

test('declined relocation and another same-chat workspace move during confirmation publish nothing', async t => {
  for (const change of ['decline', 'move']) {
    const f = fixture(t); f.sessionDirectory = '/new-workspace'; f.enrolments[0].receiver.conversationId = f.session;
    f.confirm = async () => { if (change === 'move') f.sessionDirectory = '/third-workspace'; return change !== 'decline'; };
    await f.run('attach');
    assert.equal(f.calls.some(args => args[1] === 'relocate' && args.includes('--apply')), false);
    assert.equal(f.outbox.pending, null);
  }
});

test('same-name enrolments in another workspace are not selected by a new enrol command', async t => {
  const f = fixture(t); f.enrolments[0].directory = '/another-workspace';
  await f.run('enrol');
  assert.ok(f.calls.some(args => args[1] === 'enrol')); assert.equal(f.calls.some(args => args[1] === 'attach'), false);
});

test('workspace rename failure never replays or rolls back a confirmed attachment', async t => {
  const f = fixture(t); f.renameWorkspace = async () => { throw Error('Herdr unavailable'); };
  await f.run('attach');
  assert.equal(f.outbox.pending, null); assert.equal(f.records.at(-1).type, 'receiver_attached');
  assert.match(f.toasts.at(-1).message, /workspace name is unconfirmed/);
  assert.equal(f.calls.filter(args => args[1] === 'attach').length, 1);
});

test('enrolment synchronises the new durable agent name after its attachment is acknowledged', async t => {
  const f = fixture(t), run = f.runCli;
  f.enrolments[0].name = 'Existing role';
  f.runCli = async args => { if (args[1] === 'enrol') f.enrolments[0].name = 'Wright'; return run(args); };
  await f.run('enrol');
  assert.ok(f.calls.some(args => args[1] === 'enrol' && args.includes('--name')));
  assert.equal(f.renames[0].agentName, 'Wright');
  assert.equal(f.outbox.pending, null);
});

test('a chat switch while confirmed attachment is publishing never renames the newly selected workspace', async t => {
  const f = fixture(t), run = f.runCli;
  f.runCli = async args => { const result = await run(args); if (args[1] === 'attach') { f.session = 'ses_elsewhere'; f.track(f.session); } return result; };
  await f.run('attach'); assert.deepEqual(f.renames, []);
  assert.equal(f.outbox.pending, null); assert.equal(f.records.at(-1).type, 'receiver_attached');
});

for (const invalidation of ['decline', 'switch', 'roundtrip', 'reconnect', 'reload', 'dispose']) test(`attachment confirmation refuses ${invalidation} without publishing an enrolment or claiming a chat`, async t => {
  const f = fixture(t);
  f.confirm = async () => {
    if (invalidation === 'switch') f.session = 'ses_elsewhere';
    if (invalidation === 'roundtrip') { f.track('ses_elsewhere'); f.track('ses_current'); }
    if (invalidation === 'reconnect') f.events.get('server.connected')();
    if (invalidation === 'reload') f.runtime = 'two';
    if (invalidation === 'dispose') f.stop();
    return invalidation !== 'decline';
  };
  await f.run('attach');
  assert.equal(f.calls.filter(args => args[1] === 'attach').length, 0);
  assert.equal(f.outbox.pending, null);
});

test('confirmed lost reply is reconciled with its original key and original chat after a session change', async t => {
  const f = fixture(t);
  f.failure = true;
  await f.run('attach');
  const pending = structuredClone(f.outbox.pending);
  assert.ok(pending);
  f.failure = false; f.session = 'ses_another';
  await f.run('attach');
  const calls = f.calls.filter(args => args[1] === 'attach');
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(calls[1][calls[1].indexOf('--session') + 1], 'ses_current');
  assert.equal(f.outbox.pending, null);
});

test('a deleted agent clears the confirmed attachment and a fresh enrolment does not reconcile it', async t => {
  const f = fixture(t), run = f.runCli, confirmations = [];
  f.confirm = async ({ title }) => { confirmations.push(title); return true; };
  const deleted = Object.assign(Error('Agent was deleted. Re-enrol a new agent for this workspace'), { code: 'agent_deleted' });
  f.runCli = async args => {
    if (args[1] === 'attach') { f.calls.push(args); f.enrolments = []; throw deleted; }
    if (args[1] === 'enrol') f.enrolments = [{ id: 'wright', name: 'Wright', directory: '/workspace', installedSchedules: 0, obligations: [] }];
    return run(args);
  };
  await f.run('enrol');
  assert.equal(f.outbox.pending, null);
  assert.deepEqual(f.toasts.at(-1), { message: deleted.message, variant: 'error', sessionID: f.session });
  assert.equal(f.calls.at(-1)[1], 'enrolments');
  await f.run('enrol');
  assert.deepEqual(confirmations, ['Replace receiving conversation', 'Enrol and attach Relay agent', 'Enable Matrix remote access?']);
  assert.deepEqual(f.calls.filter(args => ['attach', 'enrol'].includes(args[1])).map(args => args[1]), ['attach', 'enrol']);
  assert.equal(f.outbox.pending, null);
  assert.equal(f.toasts.at(-1).variant, 'success');
});

test('the real enrolment CLI launcher preserves RelayError status from stderr', async () => {
  // Explicit empty context is refused before any backend request.
  await assert.rejects(runEnrolmentCli(['agent', 'attach', '--context', '']), { code: 'invalid_request', status: 400 });
});

for (const status of [410, 503, 409]) test(`agent_deleted with HTTP ${status} ${status === 410 ? 'clears' : 'preserves'} the outbox`, async t => {
  const f = fixture(t), run = f.runCli;
  f.runCli = async args => {
    if (args[1] !== 'attach') return run(args);
    assert.ok(f.outbox.pending);
    throw Object.assign(Error('Cannot attach'), { code: 'agent_deleted', status });
  };
  await f.run('attach');
  assert.equal(f.outbox.pending === null, status === 410);
  assert.match(f.toasts.at(-1).message, status === 410 ? /Cannot attach/ : /needs reconciliation/);
});

for (const [code, terminal] of [['enrolment_scope_mismatch', true], ['workspace_relocation_required', true], ['enrolment_exists', true],
  ['invalid_enrolment', true], ['invalid_attachment', true], ['cli_failed', false], ['node_not_ready', false], ['timeout', false], ['maintenance', false]]) {
  test(`attachment outbox ${terminal ? 'clears' : 'preserves'} confirmed intent on ${code}`, async t => {
    const f = fixture(t), run = f.runCli;
    f.runCli = async args => {
      if (args[1] === 'attach') throw Object.assign(Error(code), { code });
      return run(args);
    };
    await f.run('attach');
    assert.equal(f.outbox.pending === null, terminal);
  });
}

test('automatic attachment requires a fresh selected root chat and an unambiguous previously designated origin', () => {
  const enrolment = { id: 'wright', autoAttach: true, directory: '/workspace', receiver: { state: 'active', conversationId: 'ses_old' } };
  const input = { created: { sessionID: 'ses_new', location: { directory: '/workspace' } }, selected: 'ses_new', previous: 'ses_old', enrolments: [enrolment] };
  assert.equal(autoAttachmentCandidate(input), enrolment);
  assert.equal(autoAttachmentCandidate({ ...input, selected: 'ses_elsewhere' }), null);
  assert.equal(autoAttachmentCandidate({ ...input, previous: 'ses_unrelated' }), null);
  assert.equal(autoAttachmentCandidate({ ...input, enrolments: [enrolment, { ...enrolment, id: 'other' }] }), null);
  assert.equal(autoAttachmentCandidate({ ...input, created: { ...input.created, parentID: 'ses_parent' } }), null);
});

test('broadcast creation does not attach until this TUI selects it, and disposal releases listeners and timer', async t => {
  const f = fixture(t);
  f.session = 'ses_old';
  await setImmediate();
  f.events.get('session.created')({ data: { sessionID: 'ses_new', location: { directory: '/workspace' } } });
  f.tick();
  assert.equal(f.calls.filter(args => args[1] === 'attach').length, 0);
  f.session = 'ses_new'; f.tick();
  for (let i = 0; i < 10 && !f.records.some(e => e.type === 'receiver_attached'); i++) await setImmediate();
  assert.equal(f.calls.filter(args => args[1] === 'attach').length, 1);
  f.stop(); assert.equal(f.events.size, 0); assert.equal(f.cleared, true);
});

test('new-chat continuity survives Home, server reconnect and creation arriving after route selection', async t => {
  const f = fixture(t);
  let confirmations = 0;
  f.enrolments[0].matrixAvailable = true;
  f.confirm = async () => { confirmations++; return true; };
  f.session = 'ses_old'; await setImmediate();
  f.events.get('server.connected')();
  f.session = null; f.track(null);
  f.session = 'ses_new'; f.track('ses_new');
  await setImmediate();
  f.events.get('session.created')({ created: Date.now(), data: { sessionID: 'ses_new', location: { directory: '/workspace' } } });
  f.tick();
  for (let i = 0; i < 10 && !f.records.some(e => e.type === 'receiver_attached'); i++) await setImmediate();
  assert.equal(f.calls.filter(args => args[1] === 'attach').length, 1);
  assert.equal(confirmations, 0);
  assert.equal(f.calls.some(args => args[1] === 'remote'), false);
});

test('a definitively refused attachment clears only its TUI retry slot so a fresh human claim can be made', async t => {
  const f = fixture(t);
  const original = f.runCli;
  f.runCli = async args => {
    if (args[1] === 'attach') throw Object.assign(Error('Backend definitively refused claim'), { code: 'attachment_refused' });
    return original(args);
  };
  await f.run('attach');
  assert.equal(f.outbox.pending, null);
  assert.equal(f.records.at(-1).type, 'attachment_refused');
});

for (const command of ['enrol', 'attach']) test(`${command} creates and opens an empty root session from Home before explicit confirmation`, async t => {
  const f = fixture(t);
  f.session = null;
  let confirmedSession;
  f.confirm = async () => { confirmedSession = f.session; return true; };
  await f.run(command);
  assert.equal(f.creates.length, 1);
  assert.deepEqual(f.creates[0].location, { directory: '/workspace' });
  assert.deepEqual(f.creates[0].model, { providerID: 'fixture', id: 'selected', variant: 'high' });
  assert.equal(f.creates[0].parentID, undefined);
  assert.equal(f.creates[0].permissions, undefined);
  assert.equal(f.creates[0].text, undefined);
  assert.equal(confirmedSession, f.creates[0].id);
  assert.deepEqual(f.navigations, [{ type: 'session', sessionID: f.creates[0].id }]);
  assert.equal(f.outbox.sessionCreation, null);
  assert.equal(f.records.at(-1).type, 'receiver_attached');
});

test('Home attach without an enrolment reports the prerequisite without creating an unused chat', async t => {
  const f = fixture(t);
  f.session = null; f.enrolments = [];
  await f.run('attach');
  assert.equal(f.creates.length, 0);
  assert.match(f.toasts.at(-1).message, /enrol/);
});

test('a lost Home session-create reply reuses its saved native ID and original model instead of creating another chat', async t => {
  const f = fixture(t);
  f.session = null;
  const create = f.createSession;
  f.createSession = async input => { await create(input); throw Error('Lost session reply'); };
  await f.run('attach');
  assert.equal(f.creates.length, 1);
  const original = structuredClone(f.outbox.sessionCreation);
  assert.ok(original);
  f.model = { providerID: 'other', modelID: 'changed' };
  await f.run('attach');
  assert.equal(f.creates.length, 1);
  assert.equal(f.navigations.at(-1).sessionID, original.id);
  assert.equal(f.outbox.sessionCreation, null);
  assert.equal(f.records.at(-1).sessionId, original.id);
});

test('retrying an undelivered Home create unwraps reactive storage and retains its original native ID', async t => {
  const f = fixture(t);
  f.session = null;
  const create = f.createSession;
  f.createSession = async () => { throw Error('Create was not delivered'); };
  await f.run('attach');
  const id = f.outbox.sessionCreation.id;
  f.outbox.sessionCreation = new Proxy(f.outbox.sessionCreation, {});
  f.createSession = create;
  await f.run('attach');
  assert.equal(f.creates.length, 1);
  assert.equal(f.creates[0].id, id);
  assert.equal(f.records.at(-1).type, 'receiver_attached');
});

test('a dismissed Home attachment cannot be bypassed by its delayed session-created notification', async t => {
  const f = fixture(t);
  f.session = 'ses_old'; await setImmediate();
  f.session = null; f.track(null); f.confirm = async () => false;
  await f.run('attach');
  assert.equal(f.creates.length, 1);
  f.events.get('session.created')({ created: Date.now(), data: { sessionID: f.session, location: { directory: '/workspace' } } });
  f.tick(); await setImmediate();
  assert.equal(f.calls.filter(args => args[1] === 'attach').length, 0);
});

for (const change of ['switch', 'reconnect', 'reload', 'dispose']) test(`Home session creation cannot hijack navigation or publish a grant after ${change}`, async t => {
  const f = fixture(t);
  f.session = null;
  const create = f.createSession;
  f.createSession = async input => {
    const session = await create(input);
    if (change === 'switch') { f.session = 'ses_other'; f.track(f.session); }
    if (change === 'reconnect') f.events.get('server.connected')();
    if (change === 'reload') f.runtime = 'changed';
    if (change === 'dispose') f.stop();
    return session;
  };
  await f.run('enrol');
  assert.equal(f.navigations.length, 0);
  assert.equal(f.calls.filter(args => ['attach', 'enrol'].includes(args[1])).length, 0);
  assert.ok(f.outbox.sessionCreation);
});

test('Home reconciles an already confirmed attachment without creating a new chat', async t => {
  const f = fixture(t);
  f.failure = true; await f.run('attach');
  const pending = structuredClone(f.outbox.pending);
  f.session = null; f.failure = false;
  await f.run('attach');
  assert.equal(f.creates.length, 0);
  assert.deepEqual(f.calls.filter(args => args[1] === 'attach').at(-1), pending.args);
  assert.equal(f.outbox.pending, null);
});

test('a legacy retry in another workspace does not intercept or modify the current human attachment', async t => {
  const f = fixture(t);
  const original = { key: 'blender', args: ['agent', 'attach', '--config', '/private/node.json', '--session', 'ses_blender',
    '--directory', '/blender', '--key', 'blender', '--agent', 'blender-agent', '--generation', '1'] };
  f.legacyOutbox.pending = structuredClone(original);
  let confirmation;
  f.confirm = async options => { confirmation = options; return true; };
  await f.run('attach');
  assert.equal(confirmation.title, 'Replace receiving conversation');
  assert.deepEqual(f.legacyOutbox.pending, original); assert.equal(f.outbox.pending, null);
  assert.equal(f.calls.filter(args => args[1] === 'attach').length, 1);
  assert.equal(f.calls.find(args => args[1] === 'attach').includes('ses_blender'), false);
});

test('legacy reconciliation migrates only its own workspace and previews the original receiving chat', async t => {
  const f = fixture(t); f.failure = true; await f.run('attach');
  const pending = structuredClone(f.outbox.pending);
  f.legacyOutbox.pending = structuredClone(pending); f.outbox.pending = null;
  f.failure = false; f.session = 'ses_another';
  let preview;
  f.confirm = async options => { preview = options; return true; };
  await f.run('attach');
  assert.equal(preview.title, 'Reconcile confirmed Relay attachment');
  assert.match(preview.message, /Workspace: \/workspace/); assert.match(preview.message, /Original receiving chat: ses_current/);
  assert.deepEqual(f.calls.filter(args => args[1] === 'attach').at(-1), pending.args);
  assert.equal(f.legacyOutbox.pending, null); assert.equal(f.outbox.pending, null);
});

test('a saved node-readiness failure remains in its workspace while another workspace can attach', async t => {
  const f = fixture(t), run = f.runCli;
  f.runCli = args => {
    if (args[0] === 'node' && f.sessionDirectory === '/workspace') throw Object.assign(Error('Saved, but node not ready'), { code: 'node_not_ready' });
    return run(args);
  };
  await f.run('attach'); const pending = structuredClone(f.outbox.pending);
  assert.ok(pending);
  f.sessionDirectory = '/other-workspace'; f.enrolments[0].directory = '/other-workspace';
  await f.run('attach');
  assert.deepEqual(f.outbox.pending, pending);
  assert.equal(f.stores.get(enrolmentOutboxName('/private/node.json', '/other-workspace')).pending, null);
  assert.equal(f.calls.filter(args => args[1] === 'attach').at(-1).includes('/other-workspace'), true);
});

test('a refused publication cannot clear a different confirmed operation in the same workspace', async t => {
  const f = fixture(t), original = f.runCli;
  const other = { key: 'other', args: ['agent', 'attach', '--config', '/private/node.json', '--session', 'ses_other',
    '--directory', '/workspace', '--key', 'other', '--agent', 'wright', '--generation', '1'] };
  f.runCli = async args => {
    if (args[1] === 'attach') { f.outbox.pending = structuredClone(other); throw Object.assign(Error('Definitive refusal'), { code: 'attachment_refused' }); }
    return original(args);
  };
  await f.run('attach'); assert.deepEqual(f.outbox.pending, other);
});

test('a competing confirmed operation cannot be overwritten after this TUI confirmation', async t => {
  const f = fixture(t), other = { key: 'other', args: ['saved-other'] };
  f.confirm = async () => { f.outbox.pending = structuredClone(other); return true; };
  await f.run('attach');
  assert.deepEqual(f.outbox.pending, other); assert.equal(f.calls.filter(args => args[1] === 'attach').length, 0);
});
