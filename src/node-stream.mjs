import { requireValue } from './protocol.mjs';

export const NODE_STREAM_BODY_LIMIT = 256 * 1024;
export const NODE_STREAM_BATCH_LIMIT = 200;
export const ROUTE_ACTIVATED = 'relay.route.activated';
export const ROUTE_CANCELLED = 'relay.route.cancelled';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const string = value => typeof value === 'string' && value.length > 0;
const bounded = (value, limit) => string(value) && value.length <= limit;
const positiveInt = value => value === undefined || Number.isSafeInteger(value) && value > 0;

function isChatAttachment(item) {
  return record(item) && bounded(item.id, 128) && bounded(item.name, 256) && bounded(item.mime, 128) &&
    Number.isSafeInteger(item.size) && item.size >= 0 && ['image', 'video', 'file'].includes(item.kind) &&
    [item.width, item.height, item.durationMs].every(positiveInt);
}

function isOutboundEvent(event, sessionId) {
  if (!record(event) || !string(event.type)) return false;
  if (event.type !== ROUTE_ACTIVATED && event.type !== ROUTE_CANCELLED) return true;
  const data = event.data;
  return record(data) && data.sessionID === sessionId && string(data.chatId) &&
    (event.type === ROUTE_CANCELLED || string(data.roomId) && (data.threadRoot === null || string(data.threadRoot)) &&
      (data.promptMessageID === undefined || string(data.promptMessageID)));
}

export function validateNodeStreamBatch(batch) {
  requireValue(record(batch) && string(batch.agentId) && string(batch.sessionId) && Array.isArray(batch.events) &&
    (batch.streamEpoch === undefined || Number.isSafeInteger(batch.streamEpoch) && batch.streamEpoch > 0) &&
    batch.events.length >= 1 && batch.events.length <= NODE_STREAM_BATCH_LIMIT &&
    [...batch.events].every(event => isOutboundEvent(event, batch.sessionId)), 'invalid_stream_batch', 'Invalid node stream batch');
}

export function isNodeStreamAction(action, { inbound = false } = {}) {
  if (record(action) && action.type === 'relay.stream.reset') return (action.agentId === undefined || string(action.agentId)) &&
    (action.sessionId === undefined || string(action.sessionId) && string(action.agentId));
  if (!record(action) || !string(action.agentId)) return false;
  switch (action.type) {
    case 'agent.chat':
      return string(action.roomId) && string(action.sender) && string(action.body) &&
        (action.peerHop === undefined || typeof action.peerHop === 'boolean') &&
        (action.ownerOriginated === undefined || typeof action.ownerOriginated === 'boolean') &&
        (action.threadRootId === undefined || string(action.threadRootId)) &&
        (action.attachments === undefined || Array.isArray(action.attachments) && action.attachments.length >= 1 &&
          action.attachments.length <= 8 && [...action.attachments].every(isChatAttachment)) &&
        (action.context === undefined || Array.isArray(action.context) && action.context.every(item =>
          typeof item === 'string' || record(item) && string(item.sender) && typeof item.body === 'string'));
    case 'permission.reply':
      return string(action.sessionId) && string(action.requestId) && (inbound || ['once', 'always', 'reject'].includes(action.decision));
    case 'agent.stop': return action.roomId === undefined || string(action.roomId);
    default: return false;
  }
}

export class NodeStreamHub {
  #streams = new Map();
  #listeners = new Set();
  #disconnectListeners = new Set();
  #permissionReplies = new Map();
  #closed = false;

  attachNodeStream(nodeId, req, res) {
    requireValue(!this.#closed, 'node_stream_closed', 'Node stream is shutting down', 503);
    this.#streams.get(nodeId)?.close();
    req.setTimeout(0);
    res.setTimeout(0);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive',
      'X-Accel-Buffering': 'no' });
    const cleanup = () => {
      clearInterval(timer);
      if (this.#streams.get(nodeId) !== stream) return;
      this.#streams.delete(nodeId);
      for (const pending of this.#permissionReplies.values()) {
        if (pending.nodeId === nodeId) pending.finish(Error('Node offline'));
      }
      for (const handler of [...this.#disconnectListeners]) {
        try { Promise.resolve(handler(nodeId)).catch(() => {}); } catch { /* Isolate consumers. */ }
      }
    };
    const stream = { res, close: () => {
      cleanup();
      if (res.writableNeedDrain) res.destroy();
      else if (!res.writableEnded && !res.destroyed) {
        const socket = res.socket;
        res.end(() => socket?.destroySoon());
      }
    } };
    const timer = setInterval(() => {
      if (!this.isNodeConnected(nodeId) || res.writableNeedDrain) stream.close();
      else res.write(': keepalive\n\n');
    }, 25_000).unref();
    // The GET request body can end immediately. The response owns the stream.
    res.once('close', cleanup);
    res.once('error', cleanup);
    res.once('finish', cleanup);
    this.#streams.set(nodeId, stream);
    res.write(': connected\n\n');
  }

  isNodeConnected(nodeId) {
    const res = this.#streams.get(nodeId)?.res;
    return Boolean(res?.writable && !res.writableEnded && !res.destroyed && !res.socket?.destroyed);
  }

  sendToNode(nodeId, action) {
    requireValue(isNodeStreamAction(action), 'invalid_stream_action', 'Invalid node stream action');
    if (!this.isNodeConnected(nodeId)) return { delivered: false, reason: 'node_offline' };
    const { res } = this.#streams.get(nodeId);
    const data = JSON.stringify(action);
    requireValue(Buffer.byteLength(data) <= NODE_STREAM_BODY_LIMIT, 'stream_action_too_large', 'Node stream action exceeds limit', 413);
    // Never queue an unbounded backlog behind a stalled consumer.
    if (res.writableNeedDrain) {
      this.#streams.get(nodeId).close();
      return { delivered: false, reason: 'node_offline' };
    }
    res.write(`event: ${action.type}\ndata: ${data}\n\n`);
    return { delivered: true };
  }

  ingestOutbound(nodeId, batch) {
    validateNodeStreamBatch(batch);
    const { agentId, sessionId, streamEpoch } = batch;
    const accepted = batch.events.length;
    const events = batch.events.filter(event => {
      if (event.type !== 'relay.permission.ack') return true;
      this.ackPermissionReply(nodeId, event.data ?? {});
      return false;
    });
    for (const handler of events.length ? [...this.#listeners] : []) {
      try { Promise.resolve(handler({ nodeId, agentId, sessionId,
        ...(streamEpoch === undefined ? {} : { streamEpoch }), events: structuredClone(events) })).catch(() => {}); }
      catch { /* A consumer must not disrupt the pipe. */ }
    }
    return { accepted };
  }

  onOutbound(handler) {
    this.#listeners.add(handler);
    return () => this.#listeners.delete(handler);
  }

  onNodeDisconnect(handler) {
    this.#disconnectListeners.add(handler);
    return () => this.#disconnectListeners.delete(handler);
  }

  async sendPermissionReply(nodeId, action, { timeoutMs = 15_000 } = {}) {
    const { id } = action;
    requireValue(string(id) && !this.#permissionReplies.has(id), 'invalid_stream_action', 'Unique permission reply ID required');
    if (this.#closed) throw Error('Node offline');
    return new Promise((resolve, reject) => {
      const finish = error => {
        clearTimeout(timer);
        this.#permissionReplies.delete(id);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => finish(Error('Permission reply acknowledgement timed out')), timeoutMs).unref();
      this.#permissionReplies.set(id, { nodeId, finish });
      try {
        if (!this.sendToNode(nodeId, { ...action, type: 'permission.reply' }).delivered) finish(Error('Node offline'));
      } catch (error) { finish(error); }
    });
  }

  ackPermissionReply(nodeId, { id, ok, error }) {
    const pending = this.#permissionReplies.get(id);
    if (pending?.nodeId === nodeId) pending.finish(ok === true ? undefined : Error(string(error) ? error : 'OpenCode rejected permission reply'));
  }

  close() {
    this.#closed = true;
    for (const stream of this.#streams.values()) stream.close();
    for (const pending of this.#permissionReplies.values()) pending.finish(Error('Node offline'));
    this.#listeners.clear();
    this.#disconnectListeners.clear();
  }
}
