import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { homedir, hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { RelayRuntime } from './rpc.mjs';
import { createRoot, createEffect } from 'solid-js';
import { renameHerdrWorkspace } from './herdr-session.mjs';
import { enrolmentOutboxes, enrolmentOperationScope } from './enrolment-outbox.mjs';
import { injectEnv, SPAN_KIND, telemetryEnabled, withSpan } from '../../src/telemetry.mjs';
import { withPluginOperation } from './operation-telemetry.mjs';
import { slugifyAgentUsername } from '../../src/matrix-identity.mjs';

const execute = promisify(execFile);
const launcher = fileURLToPath(new URL('../../scripts/plugin-launch.sh', import.meta.url));
const enrolmentCommands = new Set(['agent', 'node']);
const enrolmentActions = new Set(['enrol', 'attach', 'enrolments', 'relocate', 'remote', 'ensure']);
const definitiveRefusals = new Set(['attachment_refused', 'attachment_superseded', 'stale_binding', 'native_session_reserved', 'agent_deleted',
  'enrolment_scope_mismatch', 'workspace_relocation_required', 'enrolment_exists', 'invalid_enrolment', 'invalid_attachment', 'invalid_matrix_username', 'matrix_username_taken']);
export const runEnrolmentCli = args => {
  if (!telemetryEnabled()) return executeEnrolmentCli(args);
  const attributes = { 'cli.command': args?.[0] == null ? 'unknown' : enrolmentCommands.has(args[0]) ? args[0] : 'other',
    'cli.action': args?.[1] == null ? 'default' : enrolmentActions.has(args[1]) ? args[1] : 'other' };
  return withPluginOperation('tui.enrolment_cli', { kind: SPAN_KIND.CLIENT, attributes }, () => executeEnrolmentCli(args), { attributes });
};

const executeEnrolmentCli = async args => {
  try {
    const options = { timeout: 30000, maxBuffer: 1024 * 1024 };
    const result = await execute('bash', [launcher, 'native', ...args], telemetryEnabled() ? { ...options, env: injectEnv(process.env) } : options);
    return JSON.parse(result.stdout);
  } catch (error) {
    let refusal;
    try { refusal = JSON.parse(error.stderr.trim()); } catch {}
    throw Object.assign(new Error(refusal?.message ?? 'Relay CLI failed. Check the local node and retry the saved operation.'),
      { code: refusal?.code ?? 'cli_failed', ...(Number.isInteger(refusal?.status) ? { status: refusal.status } : {}) });
  }
};

export function autoAttachmentCandidate({ created, selected, previous, enrolments }) {
  if (!created || created.parentID || created.sessionID !== selected || !previous || selected === previous) return null;
  const candidates = enrolments.filter(e => e.autoAttach && e.directory === created.location?.directory &&
    e.receiver?.state === 'active' && e.receiver.conversationId === previous);
  return candidates.length === 1 ? candidates[0] : null;
}

// Human-only terminal commands. The owner credential stays in the local CLI.
// No RPC method or model tool can enrol an agent or claim a receiving chat.
export function registerEnrolmentCommands(ctx, { selectedSession, record = () => {}, runCli = runEnrolmentCli,
  interval = setInterval, clear = clearInterval, observeSelection, renameWorkspace = renameHerdrWorkspace, refreshSidebar = () => {} }) {
  if (!ctx.options.ownerContextFile) return () => {};
  const configFile = ctx.options.nativeNodeConfigFile ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local/state'), 'herdr-relay-native/node.json');
  const common = ['--context', ctx.options.ownerContextFile, '--config', configFile];
  const outboxes = enrolmentOutboxes(ctx.storage, configFile);
  let closed = false, busy = false, generation = 0;
  let previous = selectedSession(), enrolments = [], continuity = null;
  const created = new Map();
  const manualSessions = new Set();
  const loadedAt = Date.now();
  const captureOrigin = session => {
    const own = enrolments.find(e => e.receiver?.state === 'active' && e.receiver.conversationId === session);
    if (own) continuity = { previous: session, enrolments: structuredClone(enrolments) };
    return own;
  };
  const track = selected => {
    if (selected !== previous) {
      generation++; previous = selected;
      if (!captureOrigin(selected) && selected) {
        // New-chat navigation passes through Home before the first prompt
        // creates its session. Keep the old receiver across that empty route,
        // but never carry it across a switch to an existing chat or a fork.
        const invalidateOldSelection = session => {
          if (closed || selected !== selectedSession()) return;
          if (session.parentID || session.time?.created < loadedAt) { continuity = null; created.clear(); }
        };
        const session = ctx.data.session?.get(selected);
        if (session) invalidateOldSelection(session);
        else void ctx.client.session.get({ sessionID: selected }).then(invalidateOldSelection).catch(() => { continuity = null; created.clear(); });
      }
    }
  };
  const stopSelection = observeSelection ? observeSelection(track) : createRoot(dispose => {
    createEffect(() => track(selectedSession()));
    return dispose;
  });
  const defaultLocation = () => ctx.location ?? ctx.data.location.default();
  const toast = (message, variant = 'info') => ctx.ui.toast.show({ message, variant, sessionID: selectedSession() });
  const runtimeGeneration = async location => (await ctx.client.rpc(RelayRuntime).inspect({}, { location })).generation;
  const check = origin => {
    if (closed || origin.session !== selectedSession() || origin.generation !== generation) throw new Error('Relay attachment context changed');
  };
  const prompt = options => withSpan('tui.dialog.prompt', {}, () => ctx.ui.dialog.prompt(options));
  const select = options => withSpan('tui.dialog.select', {}, () => ctx.ui.dialog.select(options));
  const confirm = options => withSpan('tui.dialog.confirm', {}, () => ctx.ui.dialog.confirm(options));
  const refresh = () => withSpan('enrol.tui_refresh', {}, async () => {
    enrolments = await runCli(['agent', 'enrolments', ...common]);
    captureOrigin(selectedSession());
  });
  const openLandingSession = (origin, scope) => withSpan('enrol.landing_session', {}, () => createLandingSession(origin, scope));
  const createLandingSession = async (origin, { outbox, updateOutbox }) => {
    const location = origin.location;
    let input = outbox.sessionCreation ? JSON.parse(JSON.stringify(outbox.sessionCreation)) : null;
    if (!input) {
      const selectedModel = ctx.ui.model?.current();
      const id = `ses_${randomUUID().replaceAll('-', '').slice(0, 26)}`;
      input = { id, location: { directory: location.directory }, metadata: { relayLandingSession: id },
        ...(selectedModel ? { model: { providerID: selectedModel.providerID, id: selectedModel.modelID,
          ...(selectedModel.variant ? { variant: selectedModel.variant } : {}) } } : {}) };
      await updateOutbox(draft => {
        if (draft.sessionCreation) throw new Error('Another Relay session creation is already saved for this workspace');
        draft.sessionCreation = input;
      });
    }
    check(origin);
    if (input.location.directory !== location.directory) throw new Error('Pending session creation belongs to another workspace');
    // Explicit slash-command creation must not also trigger automatic attachment,
    // including when its creation event arrives after a dismissed confirmation.
    manualSessions.add(input.id);
    let session;
    try { session = await ctx.client.session.get({ sessionID: input.id }); }
    catch (error) { if (error.status !== 404 && !['NotFoundError', 'SessionNotFoundError'].includes(error.name)) throw error; }
    check(origin);
    if (!session) session = await ctx.client.session.create(structuredClone(input));
    check(origin);
    if (session.id !== input.id || session.location?.directory !== location.directory || session.parentID || session.time?.archived ||
      session.metadata?.relayLandingSession !== input.id) throw new Error('Created session does not match the original landing-screen request');
    if (origin.runtime !== await runtimeGeneration(origin.location)) throw new Error('Relay reloaded during session creation');
    check(origin);
    ctx.ui.router.navigate({ type: 'session', sessionID: session.id });
    track(selectedSession());
    if (selectedSession() !== session.id) throw new Error('Open the created session before continuing Relay attachment');
    origin.session = session.id; origin.generation = generation;
    await updateOutbox(draft => { if (draft.sessionCreation?.id === input.id) draft.sessionCreation = null; });
    check(origin);
    record({ type: 'landing_session_created', sessionId: session.id });
    return session;
  };
  const publish = (pending, origin, scope) => withSpan('enrol.tui_publish', {}, () => publishAttachment(pending, origin, scope));
  const publishAttachment = async (pending, origin, { updateOutbox }) => {
    const result = await withSpan('enrol.publish_cli', {}, () => runCli(pending.args));
    // Reuse a healthy node, or install/start it. Never restart OpenCode.
    await withSpan('enrol.ensure_node', {}, () => runCli(['node', 'ensure', '--config', result.configFile, '--session', result.sessionId]));
    await updateOutbox(draft => { if (draft.pending?.key === pending.key) draft.pending = null; });
    await refresh();
    const enrolment = enrolments.find(e => e.id === result.agentId);
    let renameUnconfirmed = false;
    if (!closed && generation === origin.generation && result.sessionId === selectedSession() && enrolment?.name) {
      try {
        const rename = await withSpan('enrol.sync_workspace_name', {}, () => renameWorkspace(ctx,
          { ...result, agentName: enrolment.name, directory: result.directory ?? origin.location.directory },
          { current: () => !closed && generation === origin.generation && selectedSession() === result.sessionId }));
        record({ type: 'workspace_name_synced', sessionId: result.sessionId, state: rename.state });
      } catch {
        renameUnconfirmed = true;
        record({ type: 'workspace_name_unconfirmed', sessionId: result.sessionId });
      }
    }
    toast(result.sessionId === selectedSession() ?
      `Attached to ${enrolment?.name ?? result.agentId}. Future work and cron firings route here. ${enrolment?.installedSchedules ?? 0} installed schedules, ${enrolment?.obligations.length ?? 0} outstanding obligations.${renameUnconfirmed ? ' Herdr workspace name is unconfirmed. Re-run /attach to retry it.' : ''}` :
      `Confirmed the previous attachment to ${result.sessionId}. The current chat was not attached.`, 'success');
    record({ type: 'receiver_attached', sessionId: result.sessionId, agentId: result.agentId, generation: result.generation });
    return enrolment;
  };
  const offerRemote = async (origin, enrolment) => {
    if (!enrolment?.matrixAvailable || enrolment.remote === true || closed || origin.generation !== generation || origin.session !== selectedSession()) return;
    try {
      if (await confirm({ title: `Enable Matrix remote access for ${enrolment.name}?`,
        message: `Create a Matrix account and send a DM so you can chat with ${enrolment.name} remotely?`, label: { confirm: 'Yes', cancel: 'No' } }) !== true) return;
      check(origin);
      await runCli(['agent', 'remote', 'enable', enrolment.id, '--context', ctx.options.ownerContextFile]);
      toast(`Matrix remote access enabled for ${enrolment.name}.`, 'success');
    } catch (error) { toast(`Attached, but Matrix remote access was not enabled: ${error.message}`, 'error'); }
  };
  const run = async (kind, automatic) => {
    if (closed || busy || automatic && !selectedSession()) return;
    busy = true;
    return withPluginOperation(kind === 'enrol' ? 'tui.command.enrol' : 'tui.command.attach',
      { attributes: { 'relay.operation.kind': automatic ? 'auto_attach' : kind } }, fail => runAttachment(kind, automatic, fail),
      { metricName: kind === 'enrol' ? 'tui.enrol' : 'tui.attach' });
  };
  const toggleMatrix = async () => {
    if (closed || busy) return;
    busy = true;
    const origin = { session: selectedSession(), generation };
    try {
      await refresh(); check(origin);
      const attached = origin.session && enrolments.find(e => e.receiver?.state === 'active' && e.receiver.conversationId === origin.session);
      if (!attached) return toast('This chat is not attached to a Relay agent. Use /attach or /enrol first.');
      if (!attached.matrixAvailable && !attached.remote) return toast('Matrix gateway is not enabled on the Relay backend.');
      const remote = attached.remote !== true;
      const action = remote ? 'enable' : 'disable';
      await runCli(['agent', 'remote', action, attached.id, '--context', ctx.options.ownerContextFile]);
      record({ type: 'matrix_toggled', sessionId: origin.session, agentId: attached.id, remote });
      if (closed) return;
      await refresh().catch(() => {}); // The backend has already confirmed the change.
      if (closed) return;
      refreshSidebar();
      ctx.ui.toast.show({ message: `Matrix ${action}d for ${attached.name}.`, variant: 'success', sessionID: origin.session });
    } catch (error) {
      if (!closed && origin.session === selectedSession()) toast(error.message, 'error');
    } finally { busy = false; }
  };
  const runAttachment = async (kind, automatic, fail) => {
    const origin = { session: selectedSession(), generation };
    let scope, operationKey;
    try {
      const selected = origin.session ? await ctx.client.session.get({ sessionID: origin.session }) : null;
      origin.location = { ...(selected?.location ?? defaultLocation()) };
      origin.runtime = await runtimeGeneration(origin.location);
      check(origin);
      scope = await outboxes.forDirectory(origin.location.directory);
      check(origin);
      const { outbox, updateOutbox } = scope;
      if (outbox.pending) {
        if (automatic) return;
        const pending = JSON.parse(JSON.stringify(outbox.pending)), saved = enrolmentOperationScope(pending);
        if (!saved || saved.configFile !== configFile || saved.directory !== origin.location.directory) throw new Error('Saved Relay operation does not match this workspace. Inspect it before retrying');
        operationKey = pending.key;
        if (!await confirm({ title: 'Reconcile confirmed Relay attachment', message:
          `Agent: ${saved.name ?? saved.agentId}\nWorkspace: ${saved.directory}\nOriginal receiving chat: ${saved.sessionId}\n\nRetry the previously confirmed operation with its original key. This does not claim another chat.` })) return;
        check(origin);
        const attached = await publish(pending, origin, scope);
        if (kind === 'attach' && saved.sessionId === origin.session) await offerRemote(origin, attached);
        return;
      }
      await refresh(); check(origin);
      const scoped = enrolments.filter(e => e.directory === origin.location.directory || e.receiver?.conversationId === origin.session);
      if (kind === 'attach' && !scoped.length) { toast('No standing enrolment for this workspace. Use /enrol first.'); return; }
      const session = origin.session ? await ctx.client.session.get({ sessionID: origin.session }) : await openLandingSession(origin, scope);
      check(origin);
      if (session.parentID) throw new Error('Attach from a root chat, not a fork');
      if (session.location?.directory !== origin.location.directory) throw new Error('Workspace changed during attachment. Retry in the current workspace');
      let enrolment = automatic;
      let name, relocationArgs, relocationPreview, remote = false;
      const moved = scoped.filter(e => e.receiver?.conversationId === session.id && e.directory !== session.location.directory);
      if (!automatic && moved.length) {
        if (moved.length !== 1) throw new Error('This chat has ambiguous enrolment ownership. Inspect before moving it');
        enrolment = moved[0]; kind = 'relocate';
      }
      if (kind === 'enrol') {
        record({ type: 'enrolment_name', sessionId: origin.session });
        name = await prompt({ title: 'Enrol durable Relay agent', description: `Workspace: ${session.location.directory}. Choose its stable agent name.` });
        check(origin);
        if (!name?.trim()) return;
        name = name.trim();
        const existing = scoped.find(e => e.directory === session.location.directory && e.name === name);
        if (existing) { enrolment = existing; kind = 'attach'; }
      } else if (!enrolment) {
        if (!scoped.length) { toast('No standing enrolment for this workspace. Use /enrol first.'); return; }
        const id = scoped.length === 1 ? scoped[0].id : await select({ title: 'Attach to Relay enrolment',
          options: scoped.map(e => ({ value: e.id, title: e.name, description: `Receiving chat: ${e.receiver?.conversationId ?? 'none'}` })) });
        check(origin);
        if (!id) return;
        enrolment = enrolments.find(e => e.id === id);
      }
      if (automatic) {
        const current = enrolments.find(e => e.id === automatic.id);
        if (current?.receiver?.generation !== automatic.receiver.generation || current.receiver.conversationId !== automatic.receiver.conversationId) throw new Error('Automatic attachment lost its original receiver claim');
      } else {
        if (kind === 'relocate') {
          relocationArgs = ['agent', 'relocate', ...common, '--session', session.id, '--agent', enrolment.id,
            '--generation', String(enrolment.receiver.generation), '--from-directory', enrolment.directory, '--directory', session.location.directory,
            ...(ctx.options.nativeServiceRegistration ? ['--service-registration', ctx.options.nativeServiceRegistration] : [])];
          relocationPreview = await runCli(relocationArgs); check(origin);
        }
        record({ type: 'enrolment_confirm', sessionId: origin.session });
        const confirmed = await confirm({ title: kind === 'relocate' ? 'Move existing Relay enrolment' : kind === 'enrol' ? 'Enrol and attach Relay agent' : 'Replace receiving conversation',
          message: `Agent: ${name ?? enrolment.name}\nMachine: ${hostname()}\n${kind === 'relocate' ? `Previous workspace: ${enrolment.directory}\nNew workspace: ` : 'Workspace: '}${session.location.directory}\nReceiving here: ${session.id}\nPrevious receiver: ${enrolment?.receiver?.conversationId ?? 'none'}\n\n${kind === 'relocate' ? 'Preserve this agent and chat. Agent-targeted schedules follow the new workspace without changing their definitions. Other workspace grants stay pinned. No work is moved, cancelled or replayed.' : 'Standing grant: attach replacement chats and manage this agent\'s persistent schedules. New admissions move here. Existing attempts remain pinned and review rights are not transferred.'}` });
        check(origin);
        if (!confirmed) return;
        if (kind === 'enrol') {
          let account = 'a Matrix account';
          try { account = `@${slugifyAgentUsername(name)} on Matrix`; } catch { /* Local-only enrolment can still proceed. */ }
          record({ type: 'enrolment_remote_prompt', sessionId: origin.session });
          remote = await confirm({ title: 'Enable Matrix remote access?',
            message: `Create ${account} and send a DM so you can chat with ${name} remotely?`, label: { confirm: 'Yes', cancel: 'No' } }) === true;
          check(origin);
        }
      }
      if (origin.runtime !== await runtimeGeneration(origin.location)) throw new Error('Relay reloaded during attachment confirmation');
      check(origin);
      const fresh = await ctx.client.session.get({ sessionID: session.id }); check(origin);
      if (fresh.parentID || fresh.location?.directory !== origin.location.directory) throw new Error('Workspace changed during confirmation. Review the current workspace again');
      const key = randomUUID();
      const args = kind === 'relocate' ? [...relocationArgs, '--apply', '--preview-hash', relocationPreview.previewHash, '--key', key] : ['agent', kind, ...common, '--session', session.id, '--directory', session.location.directory, '--key', key,
        ...(ctx.options.nativeServiceRegistration ? ['--service-registration', ctx.options.nativeServiceRegistration] : []),
        ...(kind === 'enrol' ? ['--reserved', '--name', name, '--transport', 'tools', ...(remote ? ['--remote'] : [])] : ['--agent', enrolment.id, '--generation', String(enrolment.receiver?.generation ?? 0)])];
      const pending = { key, args };
      operationKey = key;
      await updateOutbox(draft => {
        if (draft.pending) throw new Error('Another confirmed Relay attachment is already saved for this workspace');
        draft.pending = pending;
      });
      const attached = await publish(pending, origin, scope);
      if (!automatic && kind !== 'enrol') await offerRemote(origin, attached);
    } catch (error) {
      fail?.();
      const deleted = error.code === 'agent_deleted' && (error.status === 410 || error.status === undefined);
      const definitive = !(Number.isInteger(error.status) && error.status >= 500) && definitiveRefusals.has(error.code) &&
        (error.code !== 'agent_deleted' || deleted);
      if (scope && definitive) {
        await scope.updateOutbox(draft => { if (draft.pending?.key === operationKey) draft.pending = null; });
      }
      if (deleted) await refresh().catch(() => {});
      // execFile's default error includes its argv. Never show the context file,
      // stack, child stdout or credentials in a toast or retained evidence.
      toast(scope?.outbox.pending ? 'Relay attachment needs reconciliation. Retry the command with its saved operation.' : error.message, 'error');
      record({ type: 'attachment_refused', reason: error.code ?? 'attachment_failed', sessionId: origin.session });
    } finally { busy = false; }
  };
  const stopConnection = ctx.data.on('server.connected', () => { generation++; created.clear(); continuity = null; });
  const stopCreated = ctx.data.on('session.created', event => {
    if (manualSessions.has(event.data.sessionID)) return;
    if (event.data.parentID || !continuity || !continuity.enrolments.some(e => e.directory === event.data.location?.directory) || event.created < loadedAt) return;
    created.set(event.data.sessionID, { session: event.data, ...structuredClone(continuity) });
    if (created.size > 32) created.delete(created.keys().next().value);
  });
  // Selection is local to this TUI. A broadcast session.created event alone does
  // not claim anything. Existing-chat switches, forks and reloads never attach.
  const timer = interval(() => {
    if (closed) return;
    const selected = selectedSession();
    track(selected);
    if (busy) return;
    const fresh = created.get(selected);
    if (!fresh || !continuity) return;
    created.delete(selected);
    const candidate = autoAttachmentCandidate({ created: fresh.session, selected, previous: fresh.previous, enrolments: fresh.enrolments });
    if (candidate) void run('attach', candidate);
  }, 500);
  timer.unref?.();
  void refresh().then(() => {
    if (closed || busy || !enrolments.length || !selectedSession()) return;
    const selected = selectedSession();
    return ctx.client.session.get({ sessionID: selected }).then(session => {
      if (closed || busy || selectedSession() !== selected) return;
      const scoped = enrolments.filter(e => e.directory === session.location?.directory || e.receiver?.conversationId === selected);
      if (!scoped.length) return;
      const attached = scoped.find(e => e.receiver?.state === 'active' && e.receiver.conversationId === selected);
      toast(attached?.directory !== session.location?.directory && attached ?
        `${attached.name}: workspace moved. Use /attach to review moving the existing enrolment.` :
        attached ? `${attached.name}: receiving here. ${attached.installedSchedules} installed schedules.` :
          'This chat is not a designated Relay receiver. Use /attach.');
    });
  }).catch(() => {});
  const commands = [
    { id: 'herdr.relay.enrol', title: 'Relay: enrol durable agent', palette: true, slash: { name: 'enrol' }, run: () => run('enrol') },
    { id: 'herdr.relay.attach', title: 'Relay: attach this chat', palette: true, slash: { name: 'attach' }, run: () => run('attach') },
    { id: 'herdr.relay.matrix', title: 'Relay: toggle Matrix remote access', palette: true, slash: { name: 'matrix' }, run: () => toggleMatrix() },
  ];
  ctx.keymap.layer(() => ({ mode: 'global', commands }));
  record({ type: 'enrolment_commands_registered', commands: commands.map(command => command.slash.name) });
  return () => { closed = true; generation++; clear(timer); stopCreated(); stopConnection(); stopSelection(); };
}
