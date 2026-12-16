import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { buildBackendStreamRequest, nativeBackendClient } from './backend-client.mjs';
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
  #outbox = new Map();
  #remoteRefused = new Map();
  #chats = new Map();
  #tasks = new Set();
  #pendingReplies = 0;
  #closing;

  constructor({ nodeId, backend, api = nativeBackendClient(backend), bindings, historicalBindings = new Map(),
    getBinding = id => bindings.get(id), isAgentRemote, getAgentRevision = () => undefined, busyTimeoutMs = 120_000, busyCheckMs = 250,
    retryMinMs = 1000, retryMaxMs = 15_000, request = fetch }) {
    this.bindings = bindings;
    this.historicalBindings = historicalBindings;
    this.getBinding = getBinding;
    this.isAgentRemote = isAgentRemote;
    this.getAgentRevision = getAgentRevision;
    this.busyTimeoutMs = busyTimeoutMs;
    this.busyCheckMs = busyCheckMs;
    this.retryMinMs = retryMinMs;
    this.retryMaxMs = retryMaxMs;
    this.post = (body, signal) => api('POST', `/v1/nodes/${encodeURIComponent(nodeId)}/stream`, body, { signal });
    // Validate the endpoint synchronously; never retry an invalid local configuration.
    const [target, options] = buildBackendStreamRequest(backend, nodeId, this.#controller.signal);
    this.#track(this.#reconnect(options.signal, async signal => {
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
      } finally { clearTimeout(connectTimer); connection.abort(); }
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
        try {
          for await (const event of client.event.subscribe({ signal })) {
            if (signal.aborted) break;
            if (!forwardedTypes.has(event?.type)) continue;
            for (const { agentId, sessionId, binding } of endpoint.sessions.get(event.data?.sessionID) ?? []) {
              const directory = binding.identity.directory;
              if (this.getBinding(agentId) !== binding || (binding.streamEndpointKey ?? binding.native.client) !== key ||
                (event.location?.directory !== undefined && event.location.directory !== directory)) continue;
              // Only the delivery identity is relevant. Never add prompt content to the pipe.
              const frame = event.type === 'session.inbox.delivered' ?
                { type: event.type, data: { sessionID: sessionId, inboxID: event.data.inboxID } } : event;
              this.#bufferOutbound(agentId, sessionId, key, directory, frame);
            }
          }
        } catch (error) {
          if (signal.aborted || !opencodeConnectionError(error)) throw error;
          const natives = new Set([...endpoint.sessions.values()].flat().filter(({ agentId, binding }) =>
            this.getBinding(agentId) === binding && this.isAgentRemote(agentId) &&
            (binding.streamEndpointKey ?? binding.native.client) === key).map(({ binding }) => binding.native));
          await Promise.allSettled([...natives].map(async native => native.refreshClient?.(native.client)));
          this.syncBindings();
        }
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

  #dropOutbound(agentId, queue) {
    clearTimeout(queue.timer);
    queue.controller.abort();
    this.#outbox.delete(agentId);
  }

  #bufferOutbound(agentId, sessionId, key, directory, event) {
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
    if (action.type === 'agent.stop') {
      const queue = this.#chats.get(agentId);
      if (queue) this.#cancelChat(queue, action.roomId);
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

  async #prompt(agentId, binding, action, signal) {
    const client = binding.native.client;
    const sessionID = binding.identity.sessionId;
    if (typeof client.message?.create !== 'function' && typeof client.session?.prompt !== 'function') return;
    const input = chatInput(action, sessionID);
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
          // V2 prompt returns the accepted inbox item, not the eventual turn. Its
          // SSE delivery and steps can race the HTTP response. Supply our own ID
          // and order activation ahead of native events on the same outbox.
          if (chatId) {
            activated = true;
            input.id = promptMessageID;
            control(ROUTE_ACTIVATED, { roomId: action.roomId, threadRoot: action.threadRootId ?? null, promptMessageID });
          }
          return typeof current.message?.create === 'function' ? current.message.create(input, { signal: send }) :
            current.session.prompt({ ...input, delivery: 'queue' }, { signal: send });
        };
        return binding.native.withClient ? binding.native.withClient(submit, { write: true, signal: send }) : submit(client);
      }, signal, requestTimeoutMs);
      if (promptMessageID && result?.id && result.id !== promptMessageID) throw Error('OpenCode accepted a different prompt identity');
    } catch (error) {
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
              item.dispatched = true;
              await this.#prompt(agentId, binding, item.action, signal);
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
    this.#remoteRefused.clear();
    for (const [agentId, queue] of this.#outbox) this.#dropOutbound(agentId, queue);
    for (const queue of this.#chats.values()) queue.items.length = 0;
    return this.#closing = Promise.allSettled([...this.#tasks]).then(() => {});
  }
}
