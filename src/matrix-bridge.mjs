import { randomBytes } from 'node:crypto';
import { APPROVAL_REACTIONS, SCHEMA_VERSION, clipText, mimeFor, previewOf, truncate } from './matrix-protocol.mjs';

const BASE32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const COMPLETED_ID_LIMIT = 64;
const PENDING_ROUTE_LIMIT = 32;
const EXECUTION_TEXT_LIMIT = 32;
const EXECUTION_TEXT_CHAR_LIMIT = 256_000;
const oneLine = text => String(text).replace(/[\s\u0085]+/g, ' ').trim();

function newUlid() {
  let time = Date.now();
  let id = '';
  for (let i = 0; i < 10; i++) {
    id = BASE32[time % 32] + id;
    time = Math.floor(time / 32);
  }
  for (const byte of randomBytes(16)) id += BASE32[byte & 31];
  return id;
}

const reactionChoices = new Map(Object.entries(APPROVAL_REACTIONS)
  .map(([key, choice]) => [key.replace(/\uFE0F/g, ''), choice]));

export class MatrixAgentBridge {
  #sessions = new Map();
  #pending = new Map();
  #permissions = new Map();
  #disposed = false;

  constructor({ agentId, agentName, defaultRoomId, transport, threadStore, respond,
    editIntervalMs = 1200, bufferChars = 60, commentary = false, newTurnId = newUlid,
    log = () => {}, onTurnComplete, emitUsage = false, emitTurnStop = false, threadPerSession = false }) {
    Object.assign(this, { agentId, agentName, defaultRoomId, transport, threadStore, respond,
      editIntervalMs, bufferChars, commentary, newTurnId, log, onTurnComplete, emitUsage, emitTurnStop, threadPerSession });
  }

  setAgentName(name) {
    this.agentName = name;
  }

  activateRoute(sessionId, { roomId, threadRoot, chatId, promptMessageID, metadata }) {
    if (this.#disposed) return;
    const session = this.#session(sessionId);
    if (session.executionRoute?.chatId === chatId || session.routes.some(route => route.chatId === chatId)) return;
    if (session.routes.length >= PENDING_ROUTE_LIMIT) session.routes.shift();
    session.routes.push({ roomId, threadRoot, chatId, promptMessageID, metadata });
  }

  cancelRoute(sessionId, chatId) {
    const session = this.#sessions.get(sessionId);
    if (!session) return;
    session.routes = session.routes.filter(route => route.chatId !== chatId);
    const route = session.executionRoute;
    if (route?.chatId !== chatId || session.executionEmitted) return;
    route.cancelled = true;
    for (const [messageId, turn] of session.turns) {
      if (turn.route !== route) continue;
      this.#cancelTimer(turn);
      this.#finish(session, messageId);
    }
    this.#releaseExecution(session, route);
  }

  onPromptDelivered(sessionId, promptMessageID) {
    if (this.#disposed) return;
    const session = this.#session(sessionId);
    if (session.deliveredPromptId && session.deliveredPromptId !== promptMessageID) session.mixedDelivery = true;
    session.deliveredPromptId = promptMessageID;
  }

  #releaseExecution(session, route) {
    if (session.executionRoute !== route) return;
    session.executionRoute = null;
    session.executionEmitted = false;
    session.executionLastText = '';
    session.executionTexts = [];
    session.executionTextChars = 0;
    session.activeMessageId = null;
    session.expectingNextStep = false;
  }

  resetVolatileRoutes(sessionId) {
    const sessions = sessionId === undefined ? this.#sessions.values() : [this.#sessions.get(sessionId)];
    for (const session of sessions) {
      if (!session) continue;
      this.#releaseExecution(session, session.executionRoute);
      session.deliveredPromptId = null;
      session.mixedDelivery = false;
      session.routes.length = 0;
      for (const [messageId, turn] of session.turns) {
        turn.route.cancelled = true;
        this.#cancelTimer(turn);
        this.#finish(session, messageId);
      }
    }
  }

  #session(id) {
    let session = this.#sessions.get(id);
    if (!session) {
      session = { id, title: null, threadRoot: null, opening: null, turns: new Map(), completed: new Set(), cleared: false,
        executionRoute: null, executionEmitted: false, executionLastText: '', executionTexts: [], executionTextChars: 0,
        activeMessageId: null, expectingNextStep: false, routes: [], deliveredPromptId: null, mixedDelivery: false };
      this.#sessions.set(id, session);
    }
    return session;
  }

  setTitle(sessionId, title) {
    if (!this.#disposed && title) this.#session(sessionId).title = title;
  }

  async #thread(session, { roomId, threadRoot }) {
    if (!this.threadPerSession || roomId !== this.defaultRoomId) return threadRoot;
    // The DM uses the canonical pane for this OpenCode session, regardless of
    // whether the wake came from the DM timeline or an existing Matrix thread.
    if (!session.opening && !session.threadRoot) {
      session.threadRoot = this.threadStore?.getThreadRoot(this.agentId, roomId, session.id) ?? null;
      if (!session.threadRoot) {
        const title = session.title ?? `opencode session ${session.id.slice(0, 8)}`;
        session.opening = Promise.resolve().then(async () => {
          if (session.cleared) return null;
          const root = await this.transport.openThread(roomId, title);
          session.threadRoot = root;
          if (!session.cleared) this.threadStore?.setThreadRoot(this.agentId, roomId, session.id, root);
          return root;
        }).finally(() => { session.opening = null; });
      }
    }
    return session.opening ?? session.threadRoot;
  }

  #turn(session, messageId, userMessageID) {
    if (session.completed.has(messageId)) return null;
    let turn = session.turns.get(messageId);
    if (!turn) {
      const dm = { roomId: this.defaultRoomId, threadRoot: null };
      // A permission without a usable assistant message ID is not correlated
      // to the current step. Keep its details in the private room.
      let route = dm;
      if (typeof messageId !== 'symbol') {
        const mixed = !userMessageID && session.mixedDelivery;
        const promptId = userMessageID ?? session.deliveredPromptId;
        session.deliveredPromptId = null;
        session.mixedDelivery = false;
        const index = promptId && !mixed ? session.routes.findIndex(pending => pending.promptMessageID === promptId) : -1;
        const previous = session.executionRoute;
        const stale = previous && !session.expectingNextStep;
        if (previous && (stale || mixed || index !== -1 ||
          promptId && previous.promptMessageID && previous.promptMessageID !== promptId)) {
          this.#releaseExecution(session, previous);
        }
        route = session.executionRoute ??= (index !== -1 ? session.routes.splice(index, 1)[0] :
          !stale && !promptId ? this.#fallbackRoute(session) : null) ?? dm;
        session.activeMessageId = messageId;
        session.expectingNextStep = false;
      }
      turn = { id: this.newTurnId(), route, nextSeq: 1, model: undefined,
        threadRoot: null, emitted: false, text: '', flushedText: '', textFrame: null, timer: null,
        fastTimer: false, textFlushPending: false, session, tools: new Map(), tail: Promise.resolve(), closing: false };
      session.turns.set(messageId, turn);
    }
    return turn;
  }

  #fallbackRoute(session) {
    const index = session.routes.findIndex(route => !route.promptMessageID);
    return index === -1 ? null : session.routes.splice(index, 1)[0];
  }

  onStepStarted(sessionId, messageId, model, userMessageID) {
    if (this.#disposed) return;
    const session = this.#session(sessionId);
    // OpenCode may reuse the assistant message ID across explicit steps.
    session.completed.delete(messageId);
    // OpenCode 2.1 steps omit the user ID, but inbox.delivered carries the
    // exact prompt ID. A foreign delivery or an explicit mismatch must not
    // borrow a pending Matrix route from the same session.
    const turn = this.#turn(session, messageId, userMessageID);
    if (turn && !turn.closing) turn.model = model ?? turn.model;
  }

  #finish(session, messageId) {
    session.turns.delete(messageId);
    session.completed.add(messageId);
    if (session.completed.size > COMPLETED_ID_LIMIT) session.completed.delete(session.completed.values().next().value);
  }

  #enqueue(turn, work) {
    // Order sends and edits within the turn. A tool may finish before its call
    // reaches Matrix, or the step may finish with a text send in flight.
    const result = turn.tail.then(() => turn.session.cleared || turn.route.cancelled ? undefined : work());
    turn.tail = result.catch(() => {});
    return result;
  }

  async #send(session, turn, kind, body, payload) {
    const threadRoot = await this.#thread(session, turn.route);
    if (session.cleared || turn.route.cancelled) return null;
    const { roomId } = turn.route;
    const seq = turn.nextSeq;
    const base = { v: SCHEMA_VERSION, session_id: session.id, turn_id: turn.id, seq };
    const agent = seq === 1 ? { agent: { name: this.agentName, model: turn.model, version: '0.1.0' } } : {};
    const eventId = await this.transport.send(roomId, threadRoot, body, { ...base, kind, ...agent, ...payload });
    turn.nextSeq++;
    turn.threadRoot = threadRoot;
    turn.emitted = true;
    if (!session.cleared && session.executionRoute === turn.route) session.executionEmitted = true;
    return { roomId, eventId, base };
  }

  async #edit(frame, kind, body, payload) {
    if (!this.#disposed) await this.transport.edit(frame.roomId, frame.eventId, body, { ...frame.base, kind, ...payload });
  }

  #cancelTimer(turn) {
    clearTimeout(turn.timer);
    turn.timer = null;
  }

  #scheduleText(session, turn) {
    if (turn.textFlushPending || turn.text === turn.flushedText) return;
    const fast = turn.text.length - turn.flushedText.length >= this.bufferChars;
    if (turn.timer && (turn.fastTimer || !fast)) return;
    this.#cancelTimer(turn);
    turn.fastTimer = fast;
    turn.timer = setTimeout(() => {
      turn.timer = null;
      turn.textFlushPending = true;
      let attempted;
      this.#enqueue(turn, () => {
        attempted = turn.text;
        return this.#flushText(session, turn);
      }).finally(() => {
        turn.textFlushPending = false;
        // Coalesce updates behind an in-flight edit without queueing one timer
        // operation per delta or retrying a failed send forever.
        if (!session.cleared && !turn.closing && turn.text !== attempted) this.#scheduleText(session, turn);
      });
    }, fast ? 0 : this.editIntervalMs).unref();
  }

  async #flushText(session, turn) {
    const { text } = turn;
    if (!text || text === turn.flushedText) return;
    try {
      if (turn.textFrame) await this.#edit(turn.textFrame, 'message.delta', text, { text });
      else turn.textFrame = await this.#send(session, turn, 'message.delta', text, { text });
      turn.flushedText = text;
    } catch {
      // A later update, explicit flush or step end can try again. Avoid a
      // perpetual timer loop when the homeserver is unavailable.
      this.log('Matrix text flush failed');
    }
  }

  async #tool(session, turn, part) {
    const { id, tool: name = 'tool', state = {} } = part;
    const { status, input: args, title, time } = state;
    let slot = turn.tools.get(id);
    if (!slot) {
      slot = { index: turn.tools.size, frame: null, done: false };
      turn.tools.set(id, slot);
    }
    if (slot.done) return;
    const preview = title ?? previewOf(args);
    const visiblePreview = preview ? clipText(oneLine(preview), 120, '…') : '';
    const body = `🔧 ${oneLine(name)}${visiblePreview ? `: "${visiblePreview}"` : ''}`;
    const info = { name, index: slot.index, args, preview };
    if (!slot.frame) {
      slot.frame = await this.#send(session, turn, 'tool.call', body, { tool: { ...info, status: 'running' } });
    }
    if (session.cleared || turn.route.cancelled || !slot.frame || (status !== 'completed' && status !== 'error')) return;
    const ok = status === 'completed';
    const output = truncate(ok ? (state.output ?? '') : (state.error ?? 'failed'));
    const tool = { ...info, status: ok ? 'ok' : 'error',
      duration_ms: time?.start && time?.end ? Math.max(0, time.end - time.start) : undefined,
      mime: mimeFor(name, output.body), ...output, truncated: output.truncated || state.metadata?.truncated === true };
    await this.#edit(slot.frame, 'tool.result', `${body} ${ok ? '✓' : '✗'}`, { tool });
    slot.done = true;
  }

  async onPart(part) {
    if (this.#disposed) return;
    const { type, text, tool, sessionID, messageID } = part;
    if (type === 'text') {
      if (typeof text !== 'string') return;
    } else if (type === 'reasoning') {
      if (!this.commentary || typeof text !== 'string' || !text) return;
    } else if (type !== 'tool' || tool === 'question' || tool === 'ask'
      || !['running', 'completed', 'error'].includes(part.state?.status)) return;
    const session = this.#session(sessionID);
    const turn = this.#turn(session, messageID);
    if (!turn || turn.closing) return;
    if (type === 'text') {
      turn.text = text;
      if (text && session.executionRoute === turn.route) session.executionLastText = text;
      this.#scheduleText(session, turn);
    } else if (type === 'reasoning') {
      await this.#enqueue(turn, () => this.#send(session, turn, 'commentary', text, { text }));
    } else {
      await this.#enqueue(turn, () => this.#tool(session, turn, part));
    }
  }

  hasPendingApproval(eventId, roomId) {
    const frame = this.#pending.get(eventId)?.frame;
    return Boolean(frame && (roomId === undefined || frame.roomId === roomId));
  }

  async onPermission(permission) {
    if (this.#disposed || this.#permissions.has(permission.id)) return;
    const session = this.#session(permission.sessionID);
    const standalone = !permission.messageID || session.completed.has(permission.messageID)
      || session.turns.get(permission.messageID)?.closing;
    const messageId = standalone ? Symbol(permission.id) : permission.messageID;
    const turn = this.#turn(session, messageId);
    const request = { permission, session, frame: null, replied: false, responding: false };
    this.#permissions.set(permission.id, request);
    try {
      const { command, cwd } = permission.metadata ?? {};
      const approval = { id: permission.id, kind: permission.type,
        command: typeof command === 'string' ? command : permission.title,
        cwd: typeof cwd === 'string' ? cwd : undefined, reactions: APPROVAL_REACTIONS };
      request.frame = await this.#enqueue(turn, () => this.#send(session, turn, 'approval.request',
        `⚠ ${permission.title} — approve?`, { approval }));
      if (session.cleared) return;
      if (!request.frame) this.#permissions.delete(permission.id);
      else if (request.replied) await this.#resolve(request, 'approve', undefined, 'answered elsewhere');
      else this.#pending.set(request.frame.eventId, request);
    } catch (error) {
      if (this.#permissions.get(permission.id) === request) this.#permissions.delete(permission.id);
      if (session.cleared) return;
      throw error;
    } finally {
      if (standalone) session.turns.delete(messageId);
    }
  }

  async onPermissionReplied(permissionId) {
    const request = this.#permissions.get(permissionId);
    // An in-flight Matrix reaction is resolved only by its correlated ack.
    if (!request || request.responding) return;
    request.replied = true;
    if (request.frame) await this.#resolve(request, 'approve', undefined, 'answered elsewhere');
  }

  async handleReaction(eventId, key, sender) {
    const request = this.#pending.get(eventId);
    const choice = typeof key === 'string' ? reactionChoices.get(key.replace(/\uFE0F/g, '')) : undefined;
    if (!request || request.session.cleared || !choice) return false;
    const decision = choice === 'approve' ? 'once' : choice === 'always' ? 'always' : 'reject';
    request.responding = true;
    this.#pending.delete(eventId);
    try {
      await this.respond(request.permission, decision);
    } catch {
      if (request.session.cleared) return false;
      this.log('Could not pass the Matrix approval response to OpenCode');
      request.responding = false;
      this.#pending.set(eventId, request);
      return false;
    }
    await this.#resolve(request, choice === 'deny' ? 'deny' : 'approve', sender, decision);
    return true;
  }

  async #resolve(request, choice, by, detail) {
    if (request.session.cleared) return;
    const { permission, frame } = request;
    this.#pending.delete(frame.eventId);
    this.#permissions.delete(permission.id);
    await this.#edit(frame, 'approval.resolved', `${choice === 'approve' ? '✓' : '✗'} ${permission.title} — ${detail}`,
      { approval: { id: permission.id, kind: permission.type, choice, by } });
  }

  async onMessageComplete(sessionId, messageId, { modelID, cost, tokens, final = true } = {}) {
    if (this.#disposed) return;
    const session = this.#session(sessionId);
    const turn = this.#turn(session, messageId);
    if (!turn || turn.closing) return;
    turn.closing = true;
    const { route } = turn;
    const hadPriorOutput = session.executionRoute === route && session.executionEmitted;
    const priorText = session.executionRoute === route ? session.executionLastText : '';
    if (session.executionRoute === route && turn.text.trim()) {
      const clipped = clipText(turn.text, EXECUTION_TEXT_CHAR_LIMIT);
      session.executionTexts.push(clipped);
      session.executionTextChars += clipped.length;
      while (session.executionTexts.length > EXECUTION_TEXT_LIMIT ||
        (session.executionTexts.length > 1 && session.executionTextChars > EXECUTION_TEXT_CHAR_LIMIT)) {
        session.executionTextChars -= session.executionTexts.shift().length;
      }
    }
    const executionTexts = session.executionRoute === route
      ? [...session.executionTexts]
      : (turn.text.trim() ? [clipText(turn.text, EXECUTION_TEXT_CHAR_LIMIT)] : []);
    // The step has ended even if Matrix is slow to acknowledge it. Its queued
    // work uses turn.route; the next execution can claim its own route now.
    if (session.activeMessageId === messageId) {
      if (final) this.#releaseExecution(session, route);
      else if (final === false) session.expectingNextStep = true;
    }
    turn.model = modelID ?? turn.model;
    this.#cancelTimer(turn);
    let completed;
    try {
      completed = await this.#enqueue(turn, async () => {
        await this.#flushText(session, turn);
        // An empty step still closes an execution that emitted earlier steps.
        if (!turn.emitted && !hadPriorOutput) return;
        if (this.emitUsage && (tokens || cost !== undefined)) {
          const micros = Math.round(cost * 1_000_000);
          const usage = { input_tokens: tokens?.input, output_tokens: tokens?.output,
            cost_micro_usd: Number.isSafeInteger(micros) ? micros : undefined };
          const body = [tokens?.input === undefined ? null : `${tokens.input} in`,
            tokens?.output === undefined ? null : `${tokens.output} out`,
            cost === undefined ? null : `$${cost.toFixed(4)}`].filter(Boolean).join(' / ');
          await this.#send(session, turn, 'usage', body, { usage });
        }
        if (this.emitTurnStop) await this.#send(session, turn, 'message.stop', '— end of turn —', { final });
        return { roomId: route.roomId };
      });
    } finally {
      this.#finish(session, messageId);
    }
    if (completed && !session.cleared && !route.cancelled) {
      // A silent final step has no frame to record its thread, but still routes hops there.
      const canonicalDmThread = this.threadPerSession && completed.roomId === this.defaultRoomId;
      const threadRoot = turn.emitted ? turn.threadRoot : (canonicalDmThread ? session.threadRoot : route.threadRoot);
      await this.onTurnComplete?.({ agentId: this.agentId, roomId: completed.roomId, threadRoot,
        sessionId, messageId, finalText: turn.text || priorText, executionTexts, final,
        ...(route.metadata === undefined ? {} : { routeMetadata: route.metadata }) });
    }
  }

  #flushTurns(entries) {
    return Promise.all(entries.map(([session, turn]) => {
      this.#cancelTimer(turn);
      return this.#enqueue(turn, () => this.#flushText(session, turn));
    }));
  }

  async flushAll(sessionId) {
    const sessions = sessionId === undefined ? [...this.#sessions.values()] : [this.#sessions.get(sessionId)].filter(Boolean);
    await this.#flushTurns(sessions.flatMap(session => [...session.turns.values()].map(turn => [session, turn])));
  }

  async onExecutionEnd(sessionId) {
    const session = this.#sessions.get(sessionId);
    if (!session) return;
    // An execution can end after inbox delivery but before its first step.
    // Drop that prompt's correlation without touching undelivered wakes.
    if (session.deliveredPromptId) {
      session.routes = session.routes.filter(route => route.promptMessageID !== session.deliveredPromptId);
    }
    session.deliveredPromptId = null;
    session.mixedDelivery = false;
    const route = session.executionRoute;
    if (!route) return;
    this.#releaseExecution(session, route);
    const turns = [...session.turns].filter(([, turn]) => turn.route === route);
    const unfinished = turns.filter(([, turn]) => !turn.closing);
    for (const [, turn] of unfinished) turn.closing = true;
    try {
      await this.#flushTurns(turns.map(([, turn]) => [session, turn]));
    } finally {
      for (const [messageId] of unfinished) this.#finish(session, messageId);
    }
  }

  async onSessionIdle(sessionId) {
    await this.onExecutionEnd(sessionId);
  }

  clearSession(sessionId) {
    const session = this.#sessions.get(sessionId);
    if (!session) return;
    session.cleared = true;
    for (const turn of session.turns.values()) this.#cancelTimer(turn);
    for (const [id, request] of this.#permissions) {
      if (request.session !== session) continue;
      if (request.frame) this.#pending.delete(request.frame.eventId);
      this.#permissions.delete(id);
    }
    this.#sessions.delete(sessionId);
  }

  dispose() {
    this.#disposed = true;
    for (const id of this.#sessions.keys()) this.clearSession(id);
    this.#pending.clear();
    this.#permissions.clear();
  }
}
