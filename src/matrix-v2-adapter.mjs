// OpenCode V2 envelopes -> heddle-compatible parts. One adapter per remote agent.
export const V2_EVENT_TYPES = Object.freeze([
  'session.created', 'session.renamed', 'session.step.started', 'session.step.ended', 'session.step.failed',
  'session.text.started', 'session.text.delta', 'session.text.ended',
  'session.reasoning.started', 'session.reasoning.delta', 'session.reasoning.ended',
  'session.tool.input.started', 'session.tool.called', 'session.tool.success', 'session.tool.failed',
  'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted',
  'session.idle', 'session.inbox.delivered', 'permission.asked', 'permission.replied',
]);

const string = value => typeof value === 'string' && value.length ? value : undefined;
const number = value => Number.isFinite(value) ? value : undefined;
const record = value => value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;

function toolOutput(content) {
  if (!Array.isArray(content)) return '';
  return content.flatMap(item => {
    if (item?.type === 'text' && typeof item.text === 'string') return [item.text];
    if (item?.type === 'file' && typeof item.uri === 'string') {
      return [`[file: ${item.name ?? item.uri} (${item.mime ?? 'application/octet-stream'})]`];
    }
    return [];
  }).join('\n');
}

export class MatrixV2Adapter {
  #titles = new Map();
  #steps = new Map();
  #disposed = false;

  constructor({ bridge, getBridge = () => bridge, directory } = {}) {
    this.getBridge = getBridge;
    this.directory = directory;
  }

  syncTitles(bridge = this.getBridge()) {
    if (bridge) for (const [sessionId, title] of this.#titles) bridge.setTitle(sessionId, title);
  }

  #step(sessionId, messageId) {
    let steps = this.#steps.get(sessionId);
    if (!steps) this.#steps.set(sessionId, steps = new Map());
    let step = steps.get(messageId);
    if (!step) steps.set(messageId, step = { text: new Map(), reasoning: new Map(), tools: new Map() });
    return step;
  }

  clearSession(sessionId) {
    this.#steps.delete(sessionId);
    this.#titles.delete(sessionId);
    this.getBridge()?.clearSession?.(sessionId);
  }

  // The gateway owns the bridge and disposes it separately.
  dispose() {
    this.#disposed = true;
    this.#steps.clear();
    this.#titles.clear();
  }

  async onEvent(event) {
    const dir = event.location?.directory;
    const data = record(event.data);
    if (this.#disposed || !data || (dir && this.directory && dir !== this.directory)) return;
    const sessionID = string(data.sessionID);
    const messageID = string(data.assistantMessageID);
    const bridge = this.getBridge();

    switch (event.type) {
      case 'relay.stream.reset':
        if (sessionID) this.resetVolatileRoutes(sessionID);
        return;
      case 'relay.route.activated': {
        const chatId = string(data.chatId), roomId = string(data.roomId);
        if (sessionID && chatId && roomId) bridge?.activateRoute?.(sessionID, { roomId, chatId,
          threadRoot: string(data.threadRoot) ?? null, promptMessageID: string(data.promptMessageID), metadata: event.routeMetadata });
        return;
      }
      case 'relay.route.cancelled': {
        const chatId = string(data.chatId);
        if (sessionID && chatId) bridge?.cancelRoute?.(sessionID, chatId);
        return;
      }
      case 'session.inbox.delivered': {
        const inboxId = string(data.inboxID);
        if (sessionID && inboxId) bridge?.onPromptDelivered?.(sessionID, inboxId);
        return;
      }
      case 'session.created':
      case 'session.renamed': {
        const title = string(data.title);
        if (sessionID && title) {
          this.#titles.set(sessionID, title);
          bridge?.setTitle(sessionID, title);
        }
        return;
      }
      case 'session.step.started': {
        if (!sessionID || !messageID) return;
        const model = string(record(data.model)?.id);
        this.#step(sessionID, messageID).model = model;
        bridge?.onStepStarted?.(sessionID, messageID, model, string(data.userMessageID));
        return;
      }
      case 'session.text.started':
      case 'session.text.delta':
      case 'session.text.ended':
      case 'session.reasoning.started':
      case 'session.reasoning.delta':
      case 'session.reasoning.ended': {
        const ordinal = number(data.ordinal);
        if (!sessionID || !messageID || ordinal === undefined) return;
        const [, type, phase] = event.type.split('.');
        const segments = this.#step(sessionID, messageID)[type];
        if (phase === 'started') {
          if (!segments.has(ordinal)) segments.set(ordinal, '');
          return;
        }
        if (phase === 'delta') {
          if (typeof data.delta !== 'string') return;
          segments.set(ordinal, (segments.get(ordinal) ?? '') + data.delta);
          if (type === 'reasoning') return;
        } else if (type === 'reasoning') {
          const text = string(data.text) ?? segments.get(ordinal);
          segments.delete(ordinal);
          if (text) await bridge?.onPart({ id: `${messageID}-reasoning-${ordinal}`, sessionID, messageID, type, text });
          return;
        } else {
          if (typeof data.text !== 'string') return;
          segments.set(ordinal, data.text);
        }
        const text = [...segments].sort(([a], [b]) => a - b).map(([, segment]) => segment).filter(Boolean).join('\n\n');
        await bridge?.onPart({ id: `${messageID}-text`, sessionID, messageID, type, text });
        return;
      }
      case 'session.tool.input.started':
      case 'session.tool.called':
      case 'session.tool.success':
      case 'session.tool.failed': {
        const id = string(data.id);
        if (!sessionID || !messageID || !id) return;
        const tools = this.#step(sessionID, messageID).tools;
        const created = number(event.created);
        if (event.type === 'session.tool.input.started') {
          const name = string(data.name);
          if (name) tools.set(id, { name, startedAt: created });
          return;
        }
        const meta = tools.get(id) ?? { name: 'tool' };
        const part = { id, sessionID, messageID, type: 'tool', tool: meta.name, callID: id };
        if (event.type === 'session.tool.called') {
          meta.input = data.input;
          meta.startedAt = created ?? meta.startedAt;
          tools.set(id, meta);
          await bridge?.onPart({ ...part, state: { status: 'running', input: meta.input,
            time: meta.startedAt === undefined ? undefined : { start: meta.startedAt } } });
          return;
        }
        tools.delete(id);
        const metadata = record(data.metadata);
        const output = toolOutput(data.content);
        const message = string(record(data.error)?.message);
        const ok = event.type === 'session.tool.success';
        const result = ok ? { output } : { error: [message, output].filter(Boolean).join('\n') || 'tool failed' };
        await bridge?.onPart({ ...part, state: { status: ok ? 'completed' : 'error', input: meta.input,
          ...result, title: string(metadata?.title), metadata, time: { start: meta.startedAt, end: created } } });
        return;
      }
      case 'session.step.ended':
      case 'session.step.failed': {
        if (!sessionID || !messageID) return;
        const steps = this.#steps.get(sessionID);
        const step = steps?.get(messageID);
        const tokens = record(data.tokens);
        try {
          await bridge?.onMessageComplete(sessionID, messageID, {
            modelID: step?.model,
            cost: number(data.cost),
            tokens: tokens ? { input: number(tokens.input), output: number(tokens.output) } : undefined,
            final: event.type === 'session.step.failed' || data.finish !== 'tool-calls',
          });
        } finally {
          steps?.delete(messageID);
          if (!steps?.size && this.#steps.get(sessionID) === steps) this.#steps.delete(sessionID);
        }
        return;
      }
      case 'session.execution.succeeded':
      case 'session.execution.failed':
      case 'session.execution.interrupted':
      case 'session.idle': {
        if (!sessionID) return;
        // Release metadata from an interrupted step that never emitted an end.
        this.#steps.delete(sessionID);
        if (event.type === 'session.idle' && bridge?.onSessionIdle) await bridge.onSessionIdle(sessionID);
        else if (bridge?.onExecutionEnd) await bridge.onExecutionEnd(sessionID);
        else await bridge?.flushAll(sessionID);
        return;
      }
      case 'permission.asked': {
        const id = string(data.id);
        if (!bridge || !sessionID || !id) return;
        const type = string(data.action) ?? 'tool';
        const resources = Array.isArray(data.resources) ? data.resources.filter(resource => typeof resource === 'string') : [];
        const title = string(data.message) ?? (resources.length ? `${type}: ${resources.join(', ')}` : type);
        const metadata = { ...record(data.metadata) };
        if (typeof metadata.command !== 'string' && resources[0]) metadata.command = resources[0];
        await bridge.onPermission({ id, type, sessionID, messageID: string(record(data.source)?.messageID), title, metadata });
        return;
      }
      case 'permission.replied': {
        const id = string(data.requestID);
        if (id) await bridge?.onPermissionReplied(id);
        return;
      }
    }
  }

  resetVolatileRoutes(sessionId) {
    if (sessionId === undefined) this.#steps.clear();
    else this.#steps.delete(sessionId);
    this.getBridge()?.resetVolatileRoutes(sessionId);
  }
}
