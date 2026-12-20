import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { buildBackendStreamRequest, nativeBackendClient } from './backend-client.mjs';
import { activeHeadlessEffectRun, extractSavedMediaPaths, generatedMediaItems, matrixMediaInlineLimitBytes, NodeMatrixMediaStaging,
  resolveGeneratedMedia, resolveGeneratedMediaFile, sendMediaViaBackend } from './node-matrix-media.mjs';
import { isHeadlessWorker } from './agent-lifecycle.mjs';
import { RelayError, requireValue } from './protocol.mjs';
import { isNodeStreamAction, NODE_STREAM_BATCH_LIMIT, NODE_STREAM_BODY_LIMIT, ROUTE_ACTIVATED, ROUTE_CANCELLED } from './node-stream.mjs';
import { opencodeConnectionError } from './opencode-connection-errors.mjs';

export const V2_STREAM_EVENT_TYPES = Object.freeze([
  'session.created', 'session.renamed', 'session.step.started', 'session.step.ended', 'session.step.failed',
  'session.text.started', 'session.text.delta', 'session.text.ended',
  'session.reasoning.started', 'session.reasoning.delta', 'session.reasoning.ended',
  'session.tool.input.started', 'session.tool.called', 'session.tool.success', 'session.tool.failed',
  'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted',
  'session.idle', 'session.inbox.delivered', 'permission.asked', 'permission.replied',
]);
const forwardedTypes = new Set(V2_STREAM_EVENT_TYPES);
const routeControl = type => [ROUTE_ACTIVATED, ROUTE_CANCELLED, 'session.inbox.delivered', 'relay.stream.reset'].includes(type);
const urgent = type => routeControl(type) || /^(?:permission\.|session\.(?:step\.|tool\.|execution\.|idle$))/.test(type);
const bufferLimit = 256;
const chatLimit = 32;
const requestTimeoutMs = 15_000;
const executionStarted = 'session.execution.started';
const endRoute = new Set(['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted', 'session.idle']);
const streamReset = 'relay.stream.reset';
const generateTools = new Set(['generate_image', 'generate_video']);
const jobUpdated = 'experimental.job.updated';
const synthetic = 'session.synthetic';
const nativeEventTypes = Object.freeze([...V2_STREAM_EVENT_TYPES, executionStarted, jobUpdated, synthetic]);
const mediaTransferLimit = 4;
const mediaJobTtlMs = 15 * 60_000;
const earlyMediaJobTtlMs = 60_000;
const oneLine = text => text.replace(/[\p{Cc}\p{Cf}]/gu, ' ');

const wait = (ms, signal) => delay(ms, undefined, { signal, ref: false });
const jsonBytes = value => Buffer.byteLength(JSON.stringify(value));

function trimText(text, budget) {
  if (jsonBytes(text) <= budget) return text;
  let left = 0, right = text.length;
  while (left < right) {
    const mid = Math.ceil((left + right) / 2);
    if (jsonBytes(text.slice(0, mid)) <= budget) left = mid;
    else right = mid - 1;
  }
  if (left && /[\uD800-\uDBFF]/u.test(text[left - 1]) && /[\uDC00-\uDFFF]/u.test(text[left])) left--;
  return text.slice(0, left);
}

export function boundOutboundEvent(event, maxBytes = 192 * 1024) {
  if (jsonBytes(event) <= maxBytes) return event;
  const data = { ...event.data, metadata: { ...event.data?.metadata, truncated: true } };
  const bounded = { ...event, data };
  const textBudget = Math.min(64 * 1024, maxBytes);
  if (Array.isArray(data.content)) {
    let budget = textBudget;
    data.content = data.content.flatMap(item => {
      if (item?.type !== 'text' || typeof item.text !== 'string' || budget <= 24) return [];
      const text = trimText(item.text, budget - 24);
      const trimmed = { type: 'text', text };
      budget -= jsonBytes(trimmed) + 1;
      return [trimmed];
    });
  }
  for (const key of ['text', 'delta']) if (typeof data[key] === 'string') data[key] = trimText(data[key], textBudget);
  if (typeof data.error?.message === 'string') data.error = { ...data.error, message: trimText(data.error.message, textBudget) };
  if (jsonBytes(bounded) > maxBytes && data.input !== undefined) data.input = { truncated: true };
  if (jsonBytes(bounded) <= maxBytes) return bounded;

  // Strip arbitrary SDK metadata and fields the Matrix adapter does not use.
  const compact = { type: event.type, data: { metadata: { truncated: true } } };
  if (typeof event.created === 'number') compact.created = event.created;
  for (const key of ['sessionID', 'assistantMessageID', 'userMessageID', 'id', 'requestID', 'inboxID', 'chatId', 'roomId',
    'threadRoot', 'promptMessageID', 'ordinal', 'finish', 'cost', 'name', 'title', 'action', 'message']) {
    const value = data[key];
    const budget = Math.min(2048, maxBytes - jsonBytes(compact) - key.length - 6);
    if (budget < 4) break;
    if (typeof value === 'string') compact.data[key] = trimText(value, budget);
    else if (typeof value === 'number' || value === null) compact.data[key] = value;
  }
  if (data.input !== undefined && jsonBytes(compact) + 32 <= maxBytes) compact.data.input = { truncated: true };
  const addText = (text, assign) => {
    const budget = Math.min(textBudget, maxBytes - jsonBytes(compact) - 64);
    if (typeof text === 'string' && budget > 2) assign(trimText(text, budget));
  };
  if (Array.isArray(data.content)) {
    addText(data.content.map(item => item.text).join('\n'), text => { compact.data.content = [{ type: 'text', text }]; });
  }
  addText(data.text, text => { compact.data.text = text; });
  addText(data.delta, delta => { compact.data.delta = delta; });
  addText(data.error?.message, message => { compact.data.error = { message }; });
  return compact;
}

async function withDeadline(operation, parent, ms) {
  parent.throwIfAborted();
  const controller = new AbortController();
  const signal = AbortSignal.any([parent, controller.signal]);
  const timer = setTimeout(() => controller.abort(), ms).unref();
  let cancel;
  try {
    // An adapter may not honour the signal. Fence its result as well as passing
    // the signal down, so stop/close never wait for a stuck availability probe.
    const interrupted = new Promise((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
    });
    return await Promise.race([interrupted, operation(signal)]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}

async function* actions(body) {
  const decoder = new TextDecoder();
  const frameLimit = NODE_STREAM_BODY_LIMIT + 1024;
  let pending = '', skipLF = false, type = '', data = '', frameBytes = 0;
  for await (const chunk of body) {
    pending += decoder.decode(chunk, { stream: true });
    let start = 0;
    for (let index = 0; index < pending.length; index++) {
      const char = pending[index];
      if (skipLF) {
        skipLF = false;
        if (char === '\n') { start = index + 1; continue; }
      }
      if (char !== '\r' && char !== '\n') continue;
      const line = pending.slice(start, index);
      start = index + 1;
      skipLF = char === '\r';
      frameBytes += Buffer.byteLength(line) + 1;
      if (frameBytes > frameLimit) throw new Error('Node stream frame exceeds limit');
      if (!line) {
        let action;
        if (data) {
          try { action = JSON.parse(data); } catch { /* Ignore malformed frames. */ }
        }
        if (action?.type === type && isNodeStreamAction(action, { inbound: true })) yield action;
        type = ''; data = ''; frameBytes = 0;
      } else if (line.startsWith('event:')) type = line.slice(6).replace(/^ /, '');
      else if (line.startsWith('data:')) data += `${line.slice(5).replace(/^ /, '')}\n`;
    }
    pending = pending.slice(start);
    if (frameBytes + Buffer.byteLength(pending) > frameLimit) throw new Error('Node stream frame exceeds limit');
  }
}

function chatInput(action, sessionID) {
  const context = action.context?.slice(-20).map(item => typeof item === 'string' ? item : `${item.sender}: ${item.body}`);
  // An older gateway sends the same unmarked envelope for owners and peers.
  const matrixOwnerOriginated = action.ownerOriginated === true && action.peerHop !== true;
  return { sessionID,
    text: context?.length ? `Recent room context:\n${context.join('\n')}\n\nMessage from ${action.sender}:\n${action.body}` : action.body,
    metadata: { herdrRelayMatrixChat: true, matrixRoomId: action.roomId, matrixSender: action.sender, matrixOwnerOriginated,
      ...(!matrixOwnerOriginated ? { source: 'relay_matrix_peer' } : {}),
      ...(action.threadRootId ? { matrixThreadRootId: action.threadRootId } : {}) } };
}

export class NodeStreamClient {
  #controller = new AbortController();
  #endpoints = new Map();
  #streamEpochs = new Map();
  #routes = new Map();
  #matrixRoutes = new Map();
  #forwardedMedia = new Set();
  #pendingMediaJobs = new Map();
  #earlyCompletedMediaJobs = new Map();
  #publishedMediaJobs = new Set();
  #mediaJobSweep;
  #pendingMedia = 0;
  #outbox = new Map();
  #remoteRefused = new Map();
  #chats = new Map();
  #tasks = new Set();
  #pendingReplies = 0;
  #closing;

  constructor({ nodeId, backend, api = nativeBackendClient(backend), bindings, historicalBindings = new Map(), journal,
    getBinding = id => bindings.get(id), isAgentRemote, getAgentRevision = () => undefined, busyTimeoutMs = 120_000, busyCheckMs = 250,
    retryMinMs = 1000, retryMaxMs = 15_000, request = fetch, mediaStaging, inlineLimitBytes = matrixMediaInlineLimitBytes }) {
    this.bindings = bindings;
    this.historicalBindings = historicalBindings;
    this.getBinding = getBinding;
    this.isAgentRemote = isAgentRemote;
    this.getAgentRevision = getAgentRevision;
    this.busyTimeoutMs = busyTimeoutMs;
    this.busyCheckMs = busyCheckMs;
    this.retryMinMs = retryMinMs;
    this.retryMaxMs = retryMaxMs;
    this.backend = backend;
    this.journal = journal;
    this.inlineLimitBytes = inlineLimitBytes;
    this.post = (body, signal) => api('POST', `/v1/nodes/${encodeURIComponent(nodeId)}/stream`, body, { signal });
    // Validate the endpoint synchronously; never retry an invalid local configuration.
    const [target, options] = buildBackendStreamRequest(backend, nodeId, this.#controller.signal);
    this.mediaStaging = new NodeMatrixMediaStaging(mediaStaging);
    this.#mediaJobSweep = setInterval(() => this.#expireMediaJobs(), earlyMediaJobTtlMs).unref();
    this.#track(this.#reconnect(options.signal, async signal => {
      this.#resetAllMatrixRoutes();
      const connection = new AbortController();
      const connectTimer = setTimeout(() => connection.abort(), requestTimeoutMs).unref();
      const connectionSignal = AbortSignal.any([signal, connection.signal]);
      try {
        const response = await request(target, { ...options, signal: connectionSignal });
        clearTimeout(connectTimer);
        if (!response.ok || !response.body || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
          await response.body?.cancel();
          return;
        }
        for await (const action of actions(response.body)) {
          if (signal.aborted) break;
          this.#dispatch(action);
        }
      } finally {
        this.#resetAllMatrixRoutes();
        for (const queue of this.#chats.values()) this.#cancelChat(queue);
        clearTimeout(connectTimer); connection.abort();
      }
    }));
  }

  #track(task) {
    this.#tasks.add(task);
    const remove = () => this.#tasks.delete(task);
    void task.then(remove, remove);
  }

  async #reconnect(signal, connect) {
    let backoff = this.retryMinMs;
    while (!signal.aborted) {
      const started = performance.now();
      try { await connect(signal); } catch { /* No backlog or retry of individual actions. */ }
      if (signal.aborted) break;
      if (performance.now() - started >= this.retryMaxMs) backoff = this.retryMinMs;
      try { await wait(backoff, signal); } catch { break; }
      backoff = Math.min(backoff * 2, this.retryMaxMs);
    }
  }

  syncBindings() {
    if (this.#controller.signal.aborted) return;
    for (const [agentId, revision] of this.#remoteRefused) {
      if (!this.isAgentRemote(agentId) || this.getAgentRevision(agentId) !== revision) this.#remoteRefused.delete(agentId);
    }
    for (const [agentId, queue] of this.#chats) {
      if (!this.isAgentRemote(agentId)) this.#cancelChat(queue);
      else if (queue.current?.probe && this.getBinding(agentId) !== queue.current.probe.binding) queue.current.probe.controller.abort();
    }
    for (const [agentId, state] of this.#matrixRoutes) {
      if (!this.isAgentRemote(agentId) || this.#remoteRefused.has(agentId) || this.getBinding(agentId) !== state.binding ||
          this.#isBindingRetired(state.binding)) this.#resetMatrixRoutes(agentId);
    }
    const endpoints = new Map(), active = new Map();
    for (const [agentId, binding] of this.bindings) {
      const client = binding.native?.client;
      if (!client?.event?.subscribe || !binding.identity?.sessionId || this.#remoteRefused.has(agentId) ||
        !this.isAgentRemote(agentId) || this.getBinding(agentId) !== binding) continue;
      const key = binding.streamEndpointKey ?? client;
      let endpoint = endpoints.get(key);
      if (!endpoint) endpoints.set(key, endpoint = { client, sessions: new Map() });
      const sessionId = binding.identity.sessionId;
      const targets = endpoint.sessions.get(sessionId) ?? [];
      targets.push({ agentId, sessionId, binding });
      endpoint.sessions.set(sessionId, targets);
      active.set(agentId, { sessionId, key, directory: binding.identity.directory });
    }
    for (const [key, endpoint] of this.#endpoints) {
      if (!endpoints.has(key)) { this.#endpoints.delete(key); endpoint.controller.abort(); }
    }
    for (const [agentId, queue] of this.#outbox) {
      const route = active.get(agentId);
      if (route?.sessionId !== queue.sessionId || route.key !== queue.key || route.directory !== queue.directory) this.#dropOutbound(agentId, queue);
    }
    for (const [key, endpoint] of endpoints) {
      const existing = this.#endpoints.get(key);
      if (existing) { existing.sessions = endpoint.sessions; existing.client = endpoint.client; continue; }
      endpoint.controller = new AbortController();
      this.#endpoints.set(key, endpoint);
      this.#track(this.#reconnect(endpoint.controller.signal, async signal => {
        // Keep the counter even if this endpoint temporarily has no bindings.
        const streamEpoch = (this.#streamEpochs.get(key) ?? 0) + 1;
        this.#streamEpochs.set(key, streamEpoch);
        if (streamEpoch > 1) for (const targets of endpoint.sessions.values()) {
          for (const { agentId, sessionId, binding } of targets) {
            if (this.getBinding(agentId) !== binding || !this.isAgentRemote(agentId)) continue;
            this.#bufferOutbound(agentId, sessionId, key, binding.identity.directory,
              { type: 'relay.stream.reset', data: { sessionID: sessionId } });
          }
        }
        const client = endpoint.client;
        const resetMedia = () => {
          for (const [jobKey, completion] of this.#earlyCompletedMediaJobs) {
            if (completion.endpointKey === key) this.#earlyCompletedMediaJobs.delete(jobKey);
          }
          for (const [agentId, state] of this.#matrixRoutes) if (state.endpointKey === key) this.#resetMatrixRoutes(agentId);
        };
        try {
          for await (const event of client.event.subscribe({ signal, types: nativeEventTypes })) {
            if (signal.aborted) break;
            if (event?.type === streamReset && !event.data?.sessionID) { resetMedia(); continue; }
            if (event?.type === jobUpdated) {
              // Job updates do not identify the files written by this run.
              const { id, sessionID, kind, status } = event.data?.info ?? {};
              if (status === 'error' || status === 'cancelled') {
                this.#handleMediaJobNotice(endpoint, key, { id, sessionID, kind, status }, event.location?.directory);
              }
              continue;
            }
            if (event?.type === synthetic) {
              const { sessionID, metadata, text } = event.data ?? {};
              if (!generateTools.has(metadata?.source)) continue;
              const { jobID: id, source, state: status } = metadata;
              const paths = status === 'completed' ? extractSavedMediaPaths(source, text).filter(Boolean) : undefined;
              this.#handleMediaJobNotice(endpoint, key, { id, sessionID, status, kind: source.slice('generate_'.length), paths },
                event.location?.directory);
              continue;
            }
            if (!forwardedTypes.has(event?.type) && event?.type !== streamReset && event?.type !== executionStarted) continue;
            for (const { agentId, sessionId, binding } of endpoint.sessions.get(event.data?.sessionID) ?? []) {
              const directory = binding.identity.directory;
              if (this.getBinding(agentId) !== binding || (binding.streamEndpointKey ?? binding.native.client) !== key ||
                (event.location?.directory !== undefined && event.location.directory !== directory)) continue;
              this.#handleMatrixMediaEvent(agentId, sessionId, binding, event);
              if (event.type === executionStarted) continue;
              // Only the delivery identity is relevant. Never add prompt content to the pipe.
              let frame = event;
              if (event.type === 'session.inbox.delivered') frame = { type: event.type, data: { sessionID: sessionId, inboxID: event.data.inboxID } };
              if (event.type === 'session.tool.success') {
                // Binary media takes the bounded upload path, not the text event pipe.
                const { content, output: _output, metadata, ...data } = event.data;
                const { blobs: _blobs, ...textMetadata } = metadata ?? {};
                frame = { ...event, data: { ...data, ...(metadata ? { metadata: textMetadata } : {}),
                  ...(Array.isArray(content) ? { content: content.filter(item => item?.type === 'text') } : {}) } };
              }
              this.#bufferOutbound(agentId, sessionId, key, directory, frame);
            }
          }
        } catch (error) {
          resetMedia();
          if (signal.aborted || !opencodeConnectionError(error)) throw error;
          const natives = new Set([...endpoint.sessions.values()].flat().filter(({ agentId, binding }) =>
            this.getBinding(agentId) === binding && this.isAgentRemote(agentId) &&
            (binding.streamEndpointKey ?? binding.native.client) === key).map(({ binding }) => binding.native));
          await Promise.allSettled([...natives].map(async native => native.refreshClient?.(native.client)));
          this.syncBindings();
        } finally { resetMedia(); }
      }));
    }
    for (const [agentId, route] of active) {
      const previous = this.#routes.get(agentId);
      if (previous?.sessionId === route.sessionId && previous.key !== route.key) {
        this.#bufferOutbound(agentId, route.sessionId, route.key, route.directory,
          { type: 'relay.stream.reset', data: { sessionID: route.sessionId } });
      }
    }
    this.#routes = active;
  }

  getActiveMatrixRoute(agentId, sessionId, assistantMessageId) {
    const state = this.#matrixRoutes.get(agentId);
    const route = state?.activeRoute;
    if (!route || typeof assistantMessageId !== 'string' || !assistantMessageId ||
        !route.assistantMessageIds.has(assistantMessageId) || state.sessionId !== sessionId) return null;
    const { roomId, threadRoot, controller: { signal } } = route;
    const isStillActive = () => this.#matrixRoutes.get(agentId)?.activeRoute === route && !signal.aborted &&
      state.binding === this.getBinding(agentId) && this.isAgentRemote(agentId);
    return isStillActive() ? { roomId, threadRoot, signal, isStillActive } : null;
  }

  #clearActiveMatrixRoute(state) {
    const route = state.activeRoute;
    state.activeRoute = null;
    route?.controller.abort();
  }

  #resetMatrixRoutes(agentId, sessionId) {
    const state = this.#matrixRoutes.get(agentId);
    for (const [key, completion] of this.#earlyCompletedMediaJobs) {
      if (completion.sessionId === (sessionId ?? state?.sessionId)) this.#earlyCompletedMediaJobs.delete(key);
    }
    if (!state) return;
    this.#cancelMatrixRoutes(agentId, () => true);
    this.#matrixRoutes.delete(agentId);
  }

  #resetAllMatrixRoutes() {
    this.#earlyCompletedMediaJobs.clear();
    for (const agentId of this.#matrixRoutes.keys()) this.#resetMatrixRoutes(agentId);
  }

  #matrixSession(agentId, sessionId, binding, create = false) {
    let state = this.#matrixRoutes.get(agentId);
    const endpointKey = binding.streamEndpointKey ?? binding.native.client;
    if (!state || state.binding !== binding || state.sessionId !== sessionId || state.endpointKey !== endpointKey) {
      if (!create) return;
      if (state) this.#resetMatrixRoutes(agentId);
      state = { binding, sessionId, endpointKey, activeRoute: null, pendingRoutes: [], uploads: new Map(),
        deliveredPromptId: null, mixedDelivery: false };
      this.#matrixRoutes.set(agentId, state);
    }
    return state;
  }

  #queueMatrixRoute(agentId, sessionId, binding, route) {
    const state = this.#matrixSession(agentId, sessionId, binding, true);
    if (state.pendingRoutes.length >= chatLimit) state.pendingRoutes.shift();
    state.pendingRoutes.push(route);
  }

  #cancelMatrixRoutes(agentId, matches) {
    for (const [key, job] of this.#pendingMediaJobs) {
      if (job.agentId === agentId && matches(job)) this.#discardMediaJob(key, job);
    }
    const state = this.#matrixRoutes.get(agentId);
    if (!state) return;
    state.pendingRoutes = state.pendingRoutes.filter(route => !matches(route));
    if (state.activeRoute && matches(state.activeRoute)) this.#clearActiveMatrixRoute(state);
    for (const [controller, route] of state.uploads) if (matches(route)) controller.abort();
  }

  #mediaCaller(agentId, sessionId, binding) {
    const caller = { bindingId: binding.id, sessionId };
    if (isHeadlessWorker(binding)) {
      const run = activeHeadlessEffectRun(this.journal, { agentId, ...caller, headlessSetupId: binding.headlessSetupId }, 'send Matrix media');
      return { ...caller, executionId: run.id, runId: run.execution.runId };
    }
    return { ...caller, bindingRevision: binding.receiverGeneration };
  }

  #promoteMatrixRoute(agentId, state, promptId) {
    this.#clearActiveMatrixRoute(state);
    const index = state.pendingRoutes.findIndex(route => route.promptMessageID === promptId);
    if (index === -1) return;
    const [route] = state.pendingRoutes.splice(index, 1);
    let caller;
    try { caller = this.#mediaCaller(agentId, state.sessionId, state.binding); } catch { /* No active headless run. */ }
    state.activeRoute = { ...route, caller, controller: new AbortController(), assistantMessageIds: new Set(), names: new Map(), expectedContinuationMessageId: null };
  }

  #handleMatrixMediaEvent(agentId, sessionId, binding, { type, data }) {
    if (type === streamReset) { this.#resetMatrixRoutes(agentId, sessionId); return; }
    // A local delivery can arrive before any Matrix prompt is queued. Keep its
    // hint too, so a later Matrix delivery before the same step counts as mixed.
    const state = this.#matrixSession(agentId, sessionId, binding, type === 'session.inbox.delivered');
    if (!state) return;
    if (type === executionStarted) {
      if (state.activeRoute) state.activeRoute.expectedContinuationMessageId = null;
      return;
    }
    if (endRoute.has(type)) {
      if (type === 'session.execution.interrupted' && state.activeRoute) {
        for (const [controller, route] of state.uploads) if (route === state.activeRoute) controller.abort();
      }
      this.#clearActiveMatrixRoute(state);
      state.deliveredPromptId = null;
      state.mixedDelivery = false;
      return;
    }
    if (type === 'session.inbox.delivered') {
      if (state.activeRoute) state.activeRoute.expectedContinuationMessageId = null;
      const { inboxID } = data;
      if (typeof inboxID !== 'string' || !inboxID) return;
      if (state.deliveredPromptId && state.deliveredPromptId !== inboxID) {
        state.mixedDelivery = true;
      }
      state.deliveredPromptId = inboxID;
      if (state.mixedDelivery || state.activeRoute?.promptMessageID !== inboxID) this.#clearActiveMatrixRoute(state);
      return;
    }
    if (type === 'session.step.ended') {
      if (state.activeRoute?.assistantMessageIds.has(data.assistantMessageID)) {
        state.activeRoute.expectedContinuationMessageId = data.finish === 'tool-calls' ? data.assistantMessageID : null;
      }
      return;
    }
    if (type === 'session.step.started') {
      // Like MatrixBridge, consume the delivery hint once. With no fresh
      // prompt, only the assistant ID that ended on tool calls may continue.
      const { userMessageID, assistantMessageID } = data;
      const promptId = userMessageID ?? state.deliveredPromptId;
      const mixed = !userMessageID && state.mixedDelivery;
      const previous = state.activeRoute;
      const continues = userMessageID == null && state.deliveredPromptId === null && !state.mixedDelivery &&
        previous?.expectedContinuationMessageId != null && previous.expectedContinuationMessageId === assistantMessageID;
      if (previous) previous.expectedContinuationMessageId = null;
      state.deliveredPromptId = null;
      state.mixedDelivery = false;
      if (continues) return;
      if (mixed || !promptId || typeof assistantMessageID !== 'string' || !assistantMessageID) {
        this.#clearActiveMatrixRoute(state);
        return;
      }
      if (state.activeRoute?.promptMessageID !== promptId) this.#promoteMatrixRoute(agentId, state, promptId);
      if (state.activeRoute) {
        const ids = state.activeRoute.assistantMessageIds;
        if (ids.size >= bufferLimit && !ids.has(assistantMessageID)) ids.delete(ids.values().next().value);
        ids.add(assistantMessageID);
      }
      return;
    }
    const route = state.activeRoute;
    if (!route?.caller || !route.assistantMessageIds.has(data.assistantMessageID) || !this.isAgentRemote(agentId)) return;
    const callID = data.callID ?? data.id;
    if (typeof callID !== 'string' || !callID || callID.length > 512) return;
    if ((type === 'session.tool.input.started' || type === 'session.tool.called') && typeof data.name === 'string') {
      if (route.names.size >= 256) route.names.delete(route.names.keys().next().value);
      route.names.set(callID, generateTools.has(data.name) || data.name === 'execute' ? data.name : null);
      return;
    }
    if (!['session.tool.success', 'session.tool.failed'].includes(type)) return;
    const name = route.names.has(callID) ? route.names.get(callID) : data.name;
    route.names.delete(callID);
    if (type !== 'session.tool.success' || (!generateTools.has(name) && name !== 'execute')) return;
    if (!this.#rememberMedia(JSON.stringify([sessionId, callID]))) return;
    if (name === 'execute') {
      if (!Array.isArray(data.metadata?.toolCalls)) return;
      let bound = 0;
      for (const entry of data.metadata.toolCalls.slice(0, 64)) {
        if (entry?.status !== 'completed' || !generateTools.has(entry.tool)) continue;
        const jobID = entry.metadata?.jobID;
        if (typeof jobID !== 'string' || !jobID) continue;
        if (this.#bindPendingMediaJob(state, route, { agentId, sessionId, jobID, kind: entry.tool.slice('generate_'.length) }) && ++bound === 8) break;
      }
      return;
    }
    const jobID = data.metadata?.jobID;
    if (typeof jobID === 'string' && jobID) {
      this.#bindPendingMediaJob(state, route, { agentId, sessionId, jobID, kind: name.slice('generate_'.length) });
      return;
    }
    this.#publishGeneratedMedia(agentId, state, route, new AbortController(), generatedMediaItems(data), (item, signal) =>
      resolveGeneratedMedia(item, { client: binding.native.client, fetchMedia: binding.native.fetchMedia?.bind(binding.native),
        workspaceDir: binding.identity.directory, signal }));
  }

  #rememberMedia(key) {
    if (this.#forwardedMedia.has(key)) return false;
    if (this.#forwardedMedia.size >= 4096) this.#forwardedMedia.delete(this.#forwardedMedia.values().next().value);
    this.#forwardedMedia.add(key);
    return true;
  }

  #discardMediaJob(key, job) {
    this.#pendingMediaJobs.delete(key);
    job.controller.abort();
  }

  #expireMediaJobs(now = Date.now()) {
    for (const [key, job] of this.#pendingMediaJobs) {
      if (now - job.createdAt >= mediaJobTtlMs) this.#discardMediaJob(key, job);
    }
    for (const [key, completion] of this.#earlyCompletedMediaJobs) {
      if (now - completion.at >= earlyMediaJobTtlMs) this.#earlyCompletedMediaJobs.delete(key);
    }
  }

  #bindPendingMediaJob(state, route, { agentId, sessionId, jobID, kind }) {
    const key = `${sessionId}:${jobID}`;
    if (this.#publishedMediaJobs.has(key) || this.#pendingMediaJobs.has(key) || !this.#rememberMedia(JSON.stringify(['job', sessionId, jobID]))) return false;
    const now = Date.now();
    this.#expireMediaJobs(now);
    const { chatId, roomId, threadRoot, caller } = route;
    const job = { jobID, sessionId, agentId, chatId, roomId, threadRoot, caller, kind,
      controller: new AbortController(), createdAt: now };
    if (this.#pendingMediaJobs.size >= 256) this.#discardMediaJob(...this.#pendingMediaJobs.entries().next().value);
    this.#pendingMediaJobs.set(key, job);
    const early = this.#earlyCompletedMediaJobs.get(key);
    if (early?.endpointKey === state.endpointKey && (early.directory === undefined || early.directory === state.binding.identity.directory) &&
        early.kind === kind) {
      this.#earlyCompletedMediaJobs.delete(key);
      job.completion = early;
      this.#drainCompletedMediaJobs();
    }
    return true;
  }

  #handleMediaJobNotice(endpoint, endpointKey, { id, sessionID, status, kind, paths }, directory) {
    if (!['image', 'video'].includes(kind) || typeof id !== 'string' || !id || typeof sessionID !== 'string' ||
        !['completed', 'error', 'cancelled'].includes(status)) return;
    const targets = endpoint.sessions.get(sessionID);
    if (!targets?.some(({ agentId, binding }) => this.getBinding(agentId) === binding && this.isAgentRemote(agentId) &&
        (directory === undefined || directory === binding.identity.directory))) return;
    const now = Date.now(), key = `${sessionID}:${id}`;
    this.#expireMediaJobs(now);
    const job = this.#pendingMediaJobs.get(key);
    const state = job && this.#matrixRoutes.get(job.agentId);
    if (job && (state?.endpointKey !== endpointKey || (directory !== undefined && directory !== state.binding.identity.directory) ||
        kind !== job.kind)) return;
    if (status !== 'completed') {
      if (job) this.#discardMediaJob(key, job);
      this.#earlyCompletedMediaJobs.delete(key);
      this.#rememberMedia(JSON.stringify(['job', sessionID, id]));
      for (const { agentId } of targets) {
        const current = this.#matrixRoutes.get(agentId);
        for (const [controller, transfer] of current?.uploads ?? []) {
          if (transfer.jobID === id && transfer.kind === kind) controller.abort();
        }
      }
      return;
    }
    if (!paths?.length || this.#publishedMediaJobs.has(key)) return;
    const completion = { paths, kind, endpointKey, directory, sessionId: sessionID, at: now };
    if (job) {
      job.completion ??= completion;
      this.#drainCompletedMediaJobs();
    } else if (!this.#forwardedMedia.has(JSON.stringify(['job', sessionID, id])) && !this.#earlyCompletedMediaJobs.has(key)) {
      if (this.#earlyCompletedMediaJobs.size >= 32) this.#earlyCompletedMediaJobs.delete(this.#earlyCompletedMediaJobs.keys().next().value);
      this.#earlyCompletedMediaJobs.set(key, completion);
    }
  }

  #drainCompletedMediaJobs() {
    this.#expireMediaJobs();
    for (const [key, job] of this.#pendingMediaJobs) {
      if (this.#pendingMedia >= mediaTransferLimit) return;
      if (!job.completion) continue;
      const { paths } = job.completion;
      job.completion = undefined;
      const state = this.#matrixRoutes.get(job.agentId);
      try {
        job.controller.signal.throwIfAborted();
        this.#assertMediaReceiver(job.agentId, state, job);
      } catch { this.#discardMediaJob(key, job); continue; }
      const readMedia = path => {
        this.#assertMediaReceiver(job.agentId, state, job);
        return resolveGeneratedMediaFile(path, job.kind, { workspaceDir: state.binding.identity.directory });
      };
      const files = (function* () {
        for (const path of new Set(paths)) {
          if (job.controller.signal.aborted) return;
          try { yield readMedia(path); }
          catch { /* Do not publish unreadable, unsafe or non-media files. */ }
        }
      })();
      const first = files.next();
      if (first.done) {
        this.#discardMediaJob(key, job);
        continue;
      }
      this.#pendingMediaJobs.delete(key);
      if (this.#publishedMediaJobs.size >= 256) this.#publishedMediaJobs.delete(this.#publishedMediaJobs.values().next().value);
      this.#publishedMediaJobs.add(key);
      this.#publishGeneratedMedia(job.agentId, state, job, job.controller, (function* () { yield first.value; yield* files; })(), media => media);
    }
  }

  #isBindingRetired(binding) {
    return this.journal?.db.prepare('SELECT 1 FROM settings WHERE key=?').get(`retired-binding:${binding.id}`);
  }

  #assertMediaReceiver(agentId, state, route) {
    const stale = () => new RelayError('stale_binding', 'Receiving conversation changed', 409);
    const { binding, sessionId } = state ?? {};
    if (!binding || !this.journal || this.getBinding(agentId) !== binding || binding.identity.sessionId !== sessionId || !this.isAgentRemote(agentId)) throw stale();
    try { this.journal.assertReceiver({ ...binding, agentId }); }
    catch (error) { if (['receiver_replaced', 'agent_deleted'].includes(error.code)) throw stale(); throw error; }
    if (this.#isBindingRetired(binding)) throw stale();
    requireValue(JSON.stringify(this.#mediaCaller(agentId, sessionId, binding)) === JSON.stringify(route.caller),
      'stale_binding', 'Receiving conversation changed', 409);
  }

  #publishGeneratedMedia(agentId, state, route, controller, items, resolveMedia) {
    if (this.#pendingMedia >= mediaTransferLimit) return;
    state.uploads.set(controller, route);
    const signal = AbortSignal.any([this.#controller.signal, controller.signal]);
    const assertMediaReceiver = () => this.#assertMediaReceiver(agentId, state, route);
    this.#pendingMedia++;
    this.#track((async () => {
      for (const item of items) {
        if (signal.aborted) break;
        try {
          assertMediaReceiver();
          const media = await withDeadline(send => resolveMedia(item, send), signal, requestTimeoutMs);
          await withDeadline(send => sendMediaViaBackend({ backend: this.backend, agentId, ...route.caller, ...media, assertMediaReceiver,
            roomId: route.roomId, threadRootId: route.threadRoot ?? undefined, signal: send }), signal, 120_000);
        } catch { /* Do not leak SDK bodies, paths, or credentials, or disrupt text streaming. */ }
      }
    })().catch(() => {}).finally(() => {
      state.uploads.delete(controller);
      this.#pendingMedia--;
      this.#drainCompletedMediaJobs();
    }));
  }

  #dropOutbound(agentId, queue) {
    clearTimeout(queue.timer);
    queue.controller.abort();
    this.#outbox.delete(agentId);
  }

  #bufferOutbound(agentId, sessionId, key, directory, event) {
    if (event.type === streamReset) this.#resetMatrixRoutes(agentId);
    if (event.type === ROUTE_CANCELLED) {
      const active = this.#matrixRoutes.get(agentId)?.activeRoute;
      if (active) active.expectedContinuationMessageId = null;
      this.#cancelMatrixRoutes(agentId, route => route.chatId === event.data.chatId);
    }
    event = boundOutboundEvent(event);
    const streamEpoch = this.#streamEpochs.get(key) ?? 1;
    let queue = this.#outbox.get(agentId);
    if (queue && (queue.sessionId !== sessionId || queue.key !== key || queue.directory !== directory)) {
      this.#dropOutbound(agentId, queue);
      queue = undefined;
    }
    const overhead = Buffer.byteLength(JSON.stringify({ agentId, sessionId, streamEpoch, events: [] }));
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (bytes + overhead > NODE_STREAM_BODY_LIMIT) return;
    if (!queue) this.#outbox.set(agentId, queue = { sessionId, key, directory, events: [], controller: new AbortController() });
    if (!queue.events.length) queue.readyAt = performance.now() + 50;
    if (queue.events.length >= bufferLimit) {
      const disposable = queue.events.findIndex(item => !routeControl(item.event.type));
      if (disposable !== -1) queue.events.splice(disposable, 1);
      else if (routeControl(event.type)) queue.events.shift();
      else return;
    }
    queue.events.push({ event, bytes, streamEpoch });
    if (urgent(event.type)) queue.readyAt = 0;
    this.#scheduleOutbound(agentId, queue);
  }

  #scheduleOutbound(agentId, queue) {
    if (queue.flushing || !queue.events.length || queue.controller.signal.aborted) return;
    const remaining = queue.readyAt - performance.now();
    if (remaining > 0) {
      queue.timer ??= setTimeout(() => { queue.timer = undefined; this.#scheduleOutbound(agentId, queue); }, Math.ceil(remaining)).unref();
      return;
    }
    clearTimeout(queue.timer);
    queue.timer = undefined;
    if (!this.isAgentRemote(agentId) || this.getBinding(agentId)?.identity?.sessionId !== queue.sessionId) {
      this.#dropOutbound(agentId, queue);
      return;
    }
    const sessionId = queue.sessionId;
    const streamEpoch = queue.events[0].streamEpoch;
    let count = 0, size = Buffer.byteLength(JSON.stringify({ agentId, sessionId, streamEpoch, events: [] }));
    // Keep in-flight POSTs ordered without combining frames from two subscriptions.
    for (const item of queue.events) {
      size += item.bytes + (count ? 1 : 0);
      if (item.streamEpoch !== streamEpoch || count === NODE_STREAM_BATCH_LIMIT || size > NODE_STREAM_BODY_LIMIT) break;
      count++;
    }
    const events = queue.events.splice(0, count).map(item => item.event);
    const revision = this.getAgentRevision(agentId);
    queue.flushing = true;
    this.#track(withDeadline(signal => this.post({ agentId, sessionId, streamEpoch, events }, signal),
      queue.controller.signal, requestTimeoutMs).catch(error => {
      if (error?.status !== 403 || error.code !== 'remote_disabled' || this.#outbox.get(agentId) !== queue) return;
      // Do not stream again on the same stale opt-in. A fresh journal revision
      // can re-enable the route even if both toggles arrived in a single poll.
      this.#remoteRefused.set(agentId, revision);
      this.#dropOutbound(agentId, queue);
      this.syncBindings();
    }).finally(() => {
      if (this.#outbox.get(agentId) !== queue) return;
      queue.flushing = false;
      if (queue.events.length) this.#scheduleOutbound(agentId, queue);
      else this.#dropOutbound(agentId, queue);
    }));
  }

  #cancelChat(queue, roomId) {
    queue.items = roomId === undefined ? [] : queue.items.filter(({ action }) => action.roomId !== roomId);
    const current = queue.current;
    if (current && !current.dispatched && (roomId === undefined || current.action.roomId === roomId)) current.controller.abort();
  }

  #dispatch(action) {
    const { agentId } = action;
    if (action.type === streamReset) {
      if (agentId === undefined) this.#resetAllMatrixRoutes();
      else if (action.sessionId === undefined || action.sessionId === this.getBinding(agentId)?.identity?.sessionId ||
          action.sessionId === this.#matrixRoutes.get(agentId)?.sessionId) {
        this.#resetMatrixRoutes(agentId, action.sessionId ?? this.getBinding(agentId)?.identity?.sessionId);
      }
      return;
    }
    if (action.type === 'agent.stop') {
      const queue = this.#chats.get(agentId);
      if (queue) this.#cancelChat(queue, action.roomId);
      this.#cancelMatrixRoutes(agentId, route => action.roomId === undefined || route.roomId === action.roomId);
      return;
    }
    if (action.type === 'permission.reply') {
      this.#track(this.#replyPermission(action));
      return;
    }
    if (!this.isAgentRemote(agentId)) return;

    let queue = this.#chats.get(agentId);
    if (!queue) this.#chats.set(agentId, queue = { items: [] });
    if (queue.items.length + (queue.current && !queue.current.dispatched ? 1 : 0) >= chatLimit) return;
    queue.items.push({ action });
    if (!queue.current) this.#track(this.#drainChat(agentId, queue));
  }

  async #replyPermission({ id, agentId, sessionId, requestId, decision }) {
    let data = { id, ok: true };
    let binding;
    try {
      if (!this.isAgentRemote(agentId)) throw Error('Agent remote access is disabled');
      if (!['once', 'always', 'reject'].includes(decision)) throw Error('Invalid permission decision');
      if (this.#pendingReplies >= chatLimit) throw Error('Too many permission replies in flight');
      const active = this.getBinding(agentId);
      binding = active?.identity?.sessionId === sessionId ? active : [...this.historicalBindings.values()]
        .find(item => item.agentId === agentId && item.identity?.sessionId === sessionId);
      const permission = binding?.native?.client?.permission;
      if (!permission?.reply) throw Error('OpenCode session binding unavailable');
      this.#pendingReplies++;
      try {
        await withDeadline(signal => permission.reply({ sessionID: sessionId, requestID: requestId, decision }, { signal }),
          this.#controller.signal, requestTimeoutMs);
      } finally { this.#pendingReplies--; }
    } catch (error) {
      data = { id, ok: false, error: trimText(typeof error?.message === 'string' ? error.message : 'OpenCode rejected permission reply', 4096) };
    }
    if (id) {
      const key = binding?.streamEndpointKey ?? binding?.native?.client;
      const streamEpoch = this.#streamEpochs.get(key) ?? 1;
      await withDeadline(signal => this.post({ agentId, sessionId, streamEpoch, events: [{ type: 'relay.permission.ack', data }] }, signal),
        this.#controller.signal, requestTimeoutMs);
    }
  }

  async #prompt(agentId, binding, item, signal) {
    const { action } = item;
    const client = binding.native.client;
    const sessionID = binding.identity.sessionId;
    if (typeof client.message?.create !== 'function' && typeof client.session?.prompt !== 'function') return;
    const input = chatInput(action, sessionID);
    const files = [], notes = [];
    for (const att of action.attachments ?? []) {
      try {
        const { localPath, size } = await this.mediaStaging.downloadStagedAttachment(att, { agentId, backend: this.backend, signal });
        const inline = size <= this.inlineLimitBytes;
        if (inline) {
          const uri = pathToFileURL(localPath).href;
          files.push({ uri, source: { type: 'uri', uri }, name: att.name });
        }
        notes.push(`- ${oneLine(att.name)} (${oneLine(att.mime)}, ${size} bytes): ${localPath}${inline ? '' : ' (saved locally; exceeds 20 MiB inline attachment limit)'}`);
      } catch {
        signal.throwIfAborted();
        notes.push(`[Attachment ${oneLine(att.name)} could not be downloaded]`);
      }
    }
    if (notes.length) input.text += `\n\nMatrix attachments:\n${notes.join('\n')}`;
    const chatId = typeof action.id === 'string' && action.id ? action.id : null;
    const promptMessageID = chatId ? `msg_${randomUUID().replaceAll('-', '')}` : null;
    const control = (type, data) => this.#bufferOutbound(agentId, sessionID, binding.streamEndpointKey ?? binding.native.client,
      binding.identity.directory, { type, data: { sessionID, chatId, ...data } });
    let activated = false;
    try {
      const result = await withDeadline(send => {
        const submit = current => {
          if (current !== client) this.syncBindings();
          send.throwIfAborted();
          if (this.getBinding(agentId) !== binding || !this.isAgentRemote(agentId)) throw Error('Matrix receiver changed');
          item.dispatched = true;
          // V2 prompt returns the accepted inbox item, not the eventual turn. Its
          // SSE delivery and steps can race the HTTP response. Supply our own ID
          // and order activation ahead of native events on the same outbox.
          if (chatId) {
            if (!activated) this.#queueMatrixRoute(agentId, sessionID, binding,
              { chatId, roomId: action.roomId, threadRoot: action.threadRootId ?? null, promptMessageID });
            activated = true;
            input.id = promptMessageID;
            control(ROUTE_ACTIVATED, { roomId: action.roomId, threadRoot: action.threadRootId ?? null, promptMessageID });
          }
          return typeof current.session?.prompt === 'function' && (files.length || typeof current.message?.create !== 'function') ?
            current.session.prompt({ ...input, delivery: 'queue', ...(files.length ? { files } : {}) }, { signal: send }) :
            current.message.create(input, { signal: send });
        };
        return binding.native.withClient ? binding.native.withClient(submit, { write: true, signal: send }) : submit(client);
      }, signal, requestTimeoutMs);
      if (promptMessageID && result?.id && result.id !== promptMessageID) throw Error('OpenCode accepted a different prompt identity');
    } catch (error) {
      if (activated) this.#cancelMatrixRoutes(agentId, route => route.chatId === chatId);
      if (activated && !this.#controller.signal.aborted && this.isAgentRemote(agentId) && this.getBinding(agentId) === binding) control(ROUTE_CANCELLED, {});
      throw error;
    }
  }

  async #drainChat(agentId, queue) {
    try {
      while (queue.items.length && !this.#controller.signal.aborted && this.isAgentRemote(agentId)) {
        const item = queue.current = queue.items.shift();
        item.controller = new AbortController();
        const signal = AbortSignal.any([this.#controller.signal, item.controller.signal]);
        const deadline = performance.now() + this.busyTimeoutMs;
        try {
          while (!signal.aborted && this.isAgentRemote(agentId)) {
            const remaining = deadline - performance.now();
            if (remaining <= 0) break;
            const binding = this.getBinding(agentId);
            const client = binding?.native?.client;
            if (!binding) { await wait(Math.min(this.busyCheckMs, remaining), signal); continue; }
            if (!client || !binding.identity?.sessionId) break;
            let availability;
            const controller = new AbortController();
            item.probe = { binding, controller };
            try {
              availability = await withDeadline(probe => binding.native.availability({ signal: probe }),
                AbortSignal.any([signal, controller.signal]), remaining);
            } catch (error) {
              if (!signal.aborted && (controller.signal.aborted || this.getBinding(agentId) !== binding)) continue;
              throw error;
            } finally { item.probe = undefined; }
            signal.throwIfAborted();
            if (this.getBinding(agentId) !== binding) continue;
            if (availability === 'available') {
              if (!this.isAgentRemote(agentId)) break;
              await this.#prompt(agentId, binding, item, signal);
              break;
            }
            if (availability !== 'busy') break;
            await wait(Math.min(this.busyCheckMs, remaining), signal);
          }
        } catch { /* A stopped, timed-out or failed chat is never retried. */ }
      }
    } finally { this.#chats.delete(agentId); }
  }

  close() {
    if (this.#closing) return this.#closing;
    this.#controller.abort();
    for (const endpoint of this.#endpoints.values()) endpoint.controller.abort();
    this.#endpoints.clear();
    this.#streamEpochs.clear();
    this.#routes.clear();
    this.#resetAllMatrixRoutes();
    clearInterval(this.#mediaJobSweep);
    this.#forwardedMedia.clear();
    this.#publishedMediaJobs.clear();
    this.mediaStaging.close();
    this.#remoteRefused.clear();
    for (const [agentId, queue] of this.#outbox) this.#dropOutbound(agentId, queue);
    for (const queue of this.#chats.values()) queue.items.length = 0;
    return this.#closing = Promise.allSettled([...this.#tasks]).then(() => {});
  }
}
