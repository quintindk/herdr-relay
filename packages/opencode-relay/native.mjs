import { isAbsolute } from 'node:path';
import { supportingInput, blockingInboxItems, humanInput, agentReference, agentSelectionInput, modelReference, modelSelectionInput } from './native-input.mjs';
import { digest, normaliseIsoTimestamp, requireValue } from '../../src/protocol.mjs';
import { SPAN_KIND, withSpan } from '../../src/telemetry.mjs';
import { opencodeConnectionError } from '../../src/opencode-connection-errors.mjs';

function check(condition, code) {
  if (!condition) throw Object.assign(new Error(code), { code });
}

export function checkV2Version(version) {
  // Major-version admission is not API certification. Exact identity, decoded
  // response contracts and correlated native terminal checks still fail closed.
  check(typeof version === 'string' && version.trim() === version &&
    /^2\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(version), 'unsupported_native_version');
  return version;
}

export function openCodeMediaFetcher(baseUrl, authorization, request = fetch) {
  const origin = new URL(baseUrl);
  requireValue(origin.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(origin.hostname) && !origin.username && !origin.password,
    'invalid_binding', 'Native media requires an authenticated loopback endpoint');
  return (path, { signal } = {}) => {
    const target = new URL(path, origin);
    requireValue(target.origin === origin.origin && /^\/api\/experimental\/(?:media\/[a-f0-9]{64}|blob\/[^/]+\/content)$/i.test(target.pathname) &&
      !target.search && !target.hash, 'invalid_request', 'Invalid native media route');
    return request(target, { headers: { authorization }, redirect: 'error', signal });
  };
}

// Versioned OpenCode adapter used by Relay node execution and observation.
export class NativeOpenCodeV2 {
  #refreshing;
  #refreshClient;

  constructor(client, identity, { refreshClient, fetchMedia } = {}) {
    check(identity && typeof identity.sessionId === 'string' && identity.sessionId &&
      typeof identity.projectId === 'string' && identity.projectId &&
      typeof identity.directory === 'string' && isAbsolute(identity.directory) &&
      Number.isSafeInteger(identity.createdAt) && identity.createdAt > 0, 'invalid_native_identity');
    this.client = client;
    this.identity = structuredClone(identity);
    this.#refreshClient = refreshClient;
    if (fetchMedia) this.fetchMedia = fetchMedia;
  }

  setClient(client) { this.client = client; }

  async refreshClient(failedClient = this.client) {
    if (failedClient !== this.client) return this.client;
    if (!this.#refreshClient) return null;
    if (!this.#refreshing) this.#refreshing = Promise.resolve().then(() => this.#refreshClient()).then(client => {
      if (client) this.setClient(client);
      return client;
    }).finally(() => { this.#refreshing = null; });
    return this.#refreshing;
  }

  async withClient(call, { write = false, signal } = {}) {
    const client = this.client;
    try { return await call(client); }
    catch (error) {
      if (signal?.aborted || !opencodeConnectionError(error)) throw error;
      const fresh = await this.refreshClient(client).catch(() => null);
      // A reset or lost response may follow acceptance. Observe that prompt
      // instead of replaying it. Only retry a request that could not get through.
      if (!fresh || signal?.aborted || write && !opencodeConnectionError(error, { beforeDelivery: true })) throw error;
      return call(fresh);
    }
  }

  verify(options) {
    return withSpan('opencode.session_verify', { kind: SPAN_KIND.CLIENT }, async span => {
      const session = await this.withClient(client => client.session.get({ sessionID: this.identity.sessionId }, options), options);
      requireValue(session?.id === this.identity.sessionId && typeof session.projectID === 'string' && session.projectID.trim() &&
        session.location?.directory === this.identity.directory && session.time?.created === this.identity.createdAt &&
        !session.time.archived && !session.revert, 'native_identity_mismatch',
        '[native_identity_mismatch] OpenCode chat changed. Check its Relay attachment.', 409);
      if (span.isRecording()) span.setAttribute('session.id', session.id);
      return session;
    });
  }

  // Presence is not observation evidence. Do not page the transcript to learn
  // whether this exact chat is running.
  availability(options) {
    return withSpan('opencode.session_availability', { kind: SPAN_KIND.CLIENT }, async () => {
      await this.verify(options);
      const active = await this.withClient(client => client.session.active(options), options);
      check(active && typeof active === 'object' && !Array.isArray(active), 'invalid_native_response');
      return Object.hasOwn(active, this.identity.sessionId) ? 'busy' : 'available';
    });
  }

  presence() {
    return withSpan('opencode.session_availability', { kind: SPAN_KIND.CLIENT }, async () => {
      const session = await this.verify();
      const active = await this.withClient(client => client.session.active());
      check(active && typeof active === 'object' && !Array.isArray(active), 'invalid_native_response');
      return { availability: Object.hasOwn(active, this.identity.sessionId) ? 'busy' : 'available',
        updatedAt: normaliseIsoTimestamp(session?.time?.updated), idleAt: normaliseIsoTimestamp(session?.time?.idle) };
    });
  }

  snapshot({ sinceMessageId, priorMessageIds, tailLimit = 200 } = {}) {
    return withSpan('opencode.session_snapshot', { kind: SPAN_KIND.CLIENT }, async span => {
      await this.verify();
      let pageCount = 0;
      const listPage = async (order, cursor, cursors) => {
        const page = await this.withClient(client => client.message.list({ sessionID: this.identity.sessionId,
          ...(cursor ? { cursor } : { order, limit: 100 }) }));
        check(page && Array.isArray(page.data) && page.cursor, 'invalid_native_response');
        const next = page.cursor.next;
        check(!next || typeof next === 'string' && !cursors.has(next), 'invalid_native_cursor');
        if (next) cursors.add(next);
        pageCount++;
        return { data: page.data, next };
      };
      const listTail = async (targetId, priorIds, maxMessages) => {
        const collected = [], ids = new Set(), cursors = new Set();
        const priorSet = Array.isArray(priorIds) ? new Set(priorIds) : null;
        let cursor, anchorIndex = -1, overlapsPrior = false;
        do {
          const page = await listPage('desc', cursor, cursors);
          for (const message of page.data) {
            check(message && typeof message.id === 'string' && !ids.has(message.id), 'invalid_native_response');
            ids.add(message.id);
            if (targetId && message.id === targetId) anchorIndex = collected.length;
            else if (anchorIndex >= 0 && priorSet?.has(message.id)) overlapsPrior = true;
            collected.push(message);
          }
          cursor = page.next;
          check(collected.length <= 10000, 'native_snapshot_incomplete');
          // Descending pages must overlap the pre-send snapshot on the older
          // side of the prompt, or a foreign input could hide across the cursor.
          if (targetId && anchorIndex >= 0 && (priorSet === null || overlapsPrior)) break;
          if (!targetId && collected.length >= maxMessages) break;
        } while (cursor);
        if (!targetId) collected.splice(maxMessages);
        return { messages: collected.reverse(), truncated: Boolean(cursor) };
      };
      let messages = [], truncated = false;
      if (sinceMessageId) {
        ({ messages, truncated } = await listTail(sinceMessageId, priorMessageIds, 10000));
      } else {
        const cursors = new Set(), ids = new Set();
        let cursor;
        do {
          const page = await listPage('asc', cursor, cursors);
          for (const message of page.data) {
            check(message && typeof message.id === 'string' && !ids.has(message.id), 'invalid_native_response');
            ids.add(message.id);
          }
          messages.push(...page.data);
          cursor = page.next;
          if (messages.length > 10000) {
            ({ messages } = await listTail(null, null, tailLimit));
            truncated = true;
            break;
          }
        } while (cursor);
      }
      if (span.isRecording()) span.setAttributes({ page_count: pageCount, item_count: messages.length });
      const [active, inbox] = await Promise.all([
        this.withClient(client => client.session.active()),
        this.withClient(client => client.session.inbox.list({ sessionID: this.identity.sessionId })),
      ]);
      check(active && typeof active === 'object' && !Array.isArray(active) && Array.isArray(inbox), 'invalid_native_response');
      const session = await this.verify();
      const idle = !active[this.identity.sessionId];
      const blockingInbox = blockingInboxItems(inbox, messages, { idle });
      // Persist IDs only for the items whose terminal shell was verified now.
      // A later descending observation might not include that older entry.
      const passiveShellIds = new Set();
      if (blockingInbox.length < inbox.length) {
        const blocking = new Set(blockingInbox);
        for (const item of inbox) if (!blocking.has(item)) passiveShellIds.add(item.payload.metadata.shellID);
      }
      return { messages, truncated: Boolean(truncated), idle, inbox: blockingInbox,
        ...(passiveShellIds.size ? { passiveShellIds: [...passiveShellIds] } : {}),
        ...(agentReference(session.agent) ? { agent: session.agent } : {}),
        ...(session.model ? { model: structuredClone(session.model) } : {}) };
    });
  }

  send(invocation, options) {
    return withSpan('opencode.session_prompt', { kind: SPAN_KIND.CLIENT }, async () => {
      await this.verify(options);
      check(typeof invocation.messageId === 'string' && invocation.messageId &&
        typeof invocation.prompt === 'string' && invocation.prompt, 'invalid_native_invocation');
      // OpenCode queues the prompt; callers check availability before sending.
      return this.withClient(client => client.session.prompt({ sessionID: this.identity.sessionId,
        id: invocation.messageId, text: invocation.prompt, delivery: 'queue', metadata: { herdrRelayInvocation: invocation.messageId,
          ...(invocation.noticeKind ? { herdrRelayNotice: invocation.noticeKind } : {}),
          ...(invocation.runResultNotice ? { herdrRelayRunResult: invocation.runResultNotice } : {}) } }, options), { write: true, signal: options?.signal });
    });
  }
}

function nativeFailure(error) {
  if (error.message === 'Unknown execution') return { stage: 'context', code: 'scheduled_execution_missing',
    message: 'Backend execution admission was missing before native context preparation.' };
  if (error.type === 'provider.auth' && error.status === 401 && /^input item(?: ID)? does not belong to this connection\.?$/i.test(error.message))
    return { stage: 'native', code: 'provider_history_connection_mismatch',
      message: 'The provider rejected saved history from another connection.' };
  return { stage: 'native', code: /^[a-z][a-z0-9_]{0,95}$/.test(error.type ?? '') ? error.type : 'native_error',
    message: 'OpenCode failed. Check the destination chat.' };
}

export function observeV2(snapshot, invocation) {
  const index = snapshot.messages.findIndex(message => message.id === invocation.messageId);
  if (index < 0) return { state: 'uncertain', reason: 'message_not_observed' };
  const user = snapshot.messages[index];
  if (user.type !== 'user' || user.text !== invocation.prompt) return { state: 'conflict', reason: 'message_payload_mismatch' };
  const priorIds = new Set(invocation.priorMessageIds ?? []);
  if (invocation.interactive === true) {
    const unexpected = snapshot.messages.slice(0, index).find(message =>
      ['user', 'synthetic', 'shell', 'location-switched', 'agent-switched', 'model-switched'].includes(message.type) &&
      !priorIds.has(message.id) &&
      !supportingInput(message));
    if (unexpected) return { state: 'conflict', reason: 'concurrent_native_input', inputId: unexpected.id, inputType: unexpected.type };
    let anchor = index;
    const inputs = [], modelSelections = [], agentSelections = [];
    let selectedModel = modelReference(invocation.initialModel), selectionOffset = index;
    let selectedAgent = agentReference(invocation.initialAgent);
    const modelConflict = (message, modelChange) => ({ state: 'conflict', reason: 'concurrent_native_input',
      ...(message ? { inputId: message.id } : {}), inputType: 'model-switched', modelChange });
    const agentConflict = (message, agentChange) => ({ state: 'conflict', reason: 'concurrent_native_input',
      ...(message ? { inputId: message.id } : {}), inputType: 'agent-switched', agentChange });
    for (let offset = index + 1; offset < snapshot.messages.length; offset++) {
      const message = snapshot.messages[offset];
      if (humanInput(message)) { inputs.push({ id: message.id, digest: digest(message) }); anchor = offset; continue; }
      if (message.type === 'model-switched' && invocation.interactiveModelSelection === true) {
        if (!modelSelectionInput(message)) return modelConflict(message, 'invalid_native_selection');
        const model = modelReference(message.model), previous = modelReference(message.previous);
        // Older invocations have no captured model. Use native assistant evidence
        // before the first switch when available, never model-switch prose.
        selectedModel ??= modelReference(snapshot.messages.slice(0, offset).findLast(m => m.type === 'assistant' && m.model)?.model);
        if (previous && selectedModel && digest(previous) !== digest(selectedModel)) return modelConflict(message, 'selection_chain_mismatch');
        modelSelections.push({ id: message.id, model, ...(previous ? { previous } : {}), digest: digest(message) });
        selectedModel = model; selectionOffset = offset; continue;
      }
      if (message.type === 'agent-switched' && invocation.interactiveAgentSelection !== false) {
        if (!agentSelectionInput(message)) return agentConflict(message, 'invalid_native_selection');
        const agent = agentReference(message.agent), previous = agentReference(message.previous);
        // Committed native reverts erase messages without rewinding session.agent, so
        // previous is retained as audit metadata while snapshot.agent proves finality.
        agentSelections.push({ id: message.id, agent, ...(previous ? { previous } : {}), digest: digest(message) });
        selectedAgent = agent; continue;
      }
      if (['user', 'synthetic', 'shell', 'location-switched', 'agent-switched', 'model-switched'].includes(message.type) &&
        !supportingInput(message))
        return { state: 'conflict', reason: 'concurrent_native_input', inputId: message.id, inputType: message.type };
    }
    if (modelSelections.length) {
      const selection = modelSelections.at(-1);
      if (anchor <= selectionOffset) return modelConflict(selection, 'human_acknowledgement_required');
      const current = modelReference(snapshot.model);
      if (!current || digest(current) !== digest(selectedModel)) return modelConflict(selection, 'current_selection_mismatch');
    } else if (invocation.interactiveModelSelection === true && invocation.initialModel &&
      digest(modelReference(snapshot.model)) !== digest(modelReference(invocation.initialModel))) return modelConflict(null, 'selection_event_missing');
    if (agentSelections.length) {
      const selection = agentSelections.at(-1), current = agentReference(snapshot.agent);
      if (!current || current !== selectedAgent) return agentConflict(selection, 'current_selection_mismatch');
    } else if (invocation.interactiveAgentSelection !== false && invocation.initialAgent &&
      agentReference(snapshot.agent) !== agentReference(invocation.initialAgent)) return agentConflict(null, 'selection_event_missing');
    // Choose the terminal after the latest adopted input, never a previous turn's
    // idle receipt. This also handles a correction steered into a busy turn.
    const revision = agentSelections.length
      ? digest({ inputs, ...(modelSelections.length ? { modelSelections } : {}), agentSelections })
      : modelSelections.length ? digest({ inputs, modelSelections }) : digest(inputs);
    const interaction = { revision, inputIds: inputs.map(input => input.id), anchorId: snapshot.messages[anchor].id,
      ...(modelSelections.length ? { modelSelections } : {}), ...(agentSelections.length ? { agentSelections } : {}) };
    const terminal = snapshot.messages.slice(anchor + 1).find(message => message.type === 'idle');
    if (!terminal || !snapshot.idle || snapshot.inbox.length) return { state: 'observed', reason: 'awaiting_terminal_response', interaction };
    const end = snapshot.messages.findIndex(message => message.id === terminal.id);
    let turnStart = index + 1;
    for (let offset = index + 1; offset < anchor; offset++) if (snapshot.messages[offset].type === 'idle') turnStart = offset + 1;
    if (snapshot.messages.slice(turnStart, end).some(message => message.type === 'assistant' && message.content?.some(part =>
      part.type === 'tool' && ['running', 'streaming'].includes(part.state.status)))) return { state: 'observed', reason: 'awaiting_tool_settlement', interaction };
    if (!['succeeded', 'failed', 'interrupted'].includes(terminal.outcome)) return { state: 'uncertain', reason: 'invalid_terminal_outcome' };
    return { state: 'finished', messageId: terminal.id, outcome: terminal.outcome, interaction };
  }
  // The v2 transcript has no v1 assistant.parentID. Require a contiguous owned
  // turn through its first idle receipt and refuse any intervening foreign input.
  const terminalOffset = snapshot.messages.slice(index + 1).findIndex(message => message.type === 'idle');
  const end = terminalOffset < 0 ? snapshot.messages.length : index + 1 + terminalOffset;
  const foreign = snapshot.messages.slice(0, end).find(message =>
    ['user', 'synthetic', 'shell', 'location-switched', 'agent-switched', 'model-switched'].includes(message.type) &&
    message.id !== invocation.messageId && !priorIds.has(message.id) &&
    !supportingInput(message));
  if (foreign) return { state: 'conflict', reason: 'concurrent_native_input', inputId: foreign.id, inputType: foreign.type };
  if (terminalOffset < 0 || !snapshot.idle || snapshot.inbox.length) return { state: 'observed', reason: 'awaiting_terminal_response' };
  const terminal = snapshot.messages[end];
  if (!['succeeded', 'failed', 'interrupted'].includes(terminal.outcome)) return { state: 'uncertain', reason: 'invalid_terminal_outcome' };
  const activeTool = snapshot.messages.slice(index + 1, end).some(message =>
    message.type === 'assistant' && message.content.some(part => part.type === 'tool' && ['running', 'streaming'].includes(part.state.status)));
  if (activeTool) return { state: 'observed', reason: 'awaiting_tool_settlement' };
  return { state: 'finished', messageId: terminal.id, outcome: terminal.outcome,
    ...(terminal.error ? { error: terminal.error.type, failure: nativeFailure(terminal.error) } : {}) };
}
