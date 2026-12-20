import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { MatrixClient, parseMxcUrl } from './matrix-client.mjs';
import { MatrixState } from './matrix-state.mjs';
import { loadMatrixConfig } from './matrix-config.mjs';
import { MatrixAgentBridge } from './matrix-bridge.mjs';
import { MatrixV2Adapter } from './matrix-v2-adapter.mjs';
import { DEFAULT_MAX_CONTENT_BYTES, buildEditContent, buildInboxContent, buildMediaMessageContent, buildMessageContent, buildVoiceNoteContent, clipText } from './matrix-protocol.mjs';
import { MatrixMediaStore, detectMediaMime, extractMediaCaption, isMatrixMediaMsgtype, matrixMsgtypeForMime, mediaKindFor,
  boundedDimension, isParsedImageMime, parseImageDimensions, sanitizeMediaFilename } from './matrix-media.mjs';
import { RelayError, requireValue } from './protocol.mjs';
import { MatrixVoice, audioFilenameFor } from './matrix-voice.mjs';
import { VOICE_PERSONAS } from './matrix-voice-personas.mjs';
import { ROUTE_ACTIVATED, ROUTE_CANCELLED } from './node-stream.mjs';
import { logTelemetry } from './telemetry.mjs';
import { safeErrorCode } from './telemetry-policy.mjs';

const capMessage = '[turn cap reached — @mention an agent to continue]';
const closedQuestion = 'Question already answered or closed.';
const cannotTranscribe = 'Could not transcribe that voice note — please send it as text.';
const audioTooLarge = 'Voice note is too large to transcribe — please send text.';
const text = value => typeof value === 'string' && value.length > 0;
const hash = value => createHash('sha256').update(value).digest();
const dmAlias = (id, sender) => `relay-dm-${hash(JSON.stringify([id, sender])).toString('hex')}`;
function boundedEventKey(prefix, eventId) {
  const key = `${prefix}:${eventId}`;
  return key.length <= 256 && !/\s/.test(key) ? key : `${prefix}:${hash(eventId).toString('hex')}`;
}
const active = agent => agent?.remote === true && !agent.deletedAt && !agent.archivedAt;
const mediaTicketTtlMs = 120_000;
const mediaTicketLimit = 256;
const threadRelation = root => root && { rel_type: 'm.thread', event_id: root, is_falling_back: true,
  'm.in_reply_to': { event_id: root } };
const inboxQuestionRoots = relation => [relation?.rel_type === 'm.thread' && relation.event_id, relation?.['m.in_reply_to']?.event_id].filter(text);
const typingKey = (sender, roomId) => `${sender}\0${roomId}`;
const typingRequestTimeoutMs = 2000;

function fitTranscript(rawText, threadRoot, { maxChars = 10_000, includeMarker = false } = {}) {
  const noticeBytes = body => Buffer.byteLength(JSON.stringify({
    msgtype: 'm.notice',
    body,
    ...(threadRoot ? { 'm.relates_to': threadRelation(threadRoot) } : {}),
  }), 'utf8');
  const fullEcho = `🎙️ ${rawText}`;
  if (rawText.length <= maxChars && noticeBytes(fullEcho) <= DEFAULT_MAX_CONTENT_BYTES) {
    return { dispatched: rawText, echoBody: fullEcho, truncated: false };
  }
  const suffix = '… [truncated]';
  const cap = Math.min(rawText.length, maxChars - (includeMarker ? suffix.length : 0));
  let low = 0, high = cap, best = '';
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const prefix = clipText(rawText, mid);
    if (noticeBytes(`🎙️ ${prefix}${suffix}`) <= DEFAULT_MAX_CONTENT_BYTES) {
      best = prefix;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return { dispatched: includeMarker ? `${best}${suffix}` : best, echoBody: `🎙️ ${best}${suffix}`, truncated: true };
}

function messageBody(event) {
  const body = event.content?.body;
  if (!text(body)) return '';
  // Matrix's plain-text reply fallback quotes the original sender and message.
  return event.content['m.relates_to']?.['m.in_reply_to'] ? body.replace(/^(?:>[^\n]*\n)+\n/, '') : body;
}

function roomMentions(body, formatted, serverName, agents) {
  const found = new Set();
  const usernames = new Set(agents.map(agent => agent.matrixUsername));
  const collect = (value, bare) => {
    for (const match of value.matchAll(/(?:^|[^a-z0-9._=@/-])@([a-z0-9._=-]+)(?::(\[[a-f0-9:.]+\](?::\d+)?|[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::\d+)?))?/gi)) {
      const [, username, domain] = match;
      if (domain === serverName || !domain && bare) found.add(usernames.has(username) ? username : username.replace(/\.+$/, ''));
    }
  };
  collect(body, true);
  const unquoted = text(formatted) ? formatted.replace(/^\s*<mx-reply>[\s\S]*?<\/mx-reply>/i, '') : '';
  if (unquoted) {
    for (const link of unquoted.matchAll(/https:\/\/matrix\.to\/#\/([^\s"'<>?]+)/g)) {
      try { collect(decodeURIComponent(link[1]), false); } catch { /* Bad URL escape. */ }
    }
  }
  // A mention of somebody else (including a remote server) is not a general wake.
  return { agents: agents.filter(agent => found.has(agent.matrixUsername)), explicit: found.size > 0 ||
    /(?:^|[^a-z0-9._=/-])@[a-z0-9._=-]+/i.test(body) || /https:\/\/matrix\.to\/#\/(?:@|%40)/i.test(unquoted) };
}

function enqueue(queues, key, work) {
  const result = (queues.get(key) ?? Promise.resolve()).then(work);
  const tail = result.catch(() => {});
  queues.set(key, tail);
  void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return result;
}

export async function startMatrixGateway({ config: input, store, streamHub, stateFile, mediaDirectory, mediaStagingMaxTotalBytes,
  client: providedClient, voice: providedVoice }) {
  const config = loadMatrixConfig(input);
  if (!config.enabled) return null;
  const controller = new AbortController();
  const client = providedClient ?? new MatrixClient(config, { signal: controller.signal });
  const voice = providedVoice ?? (config.vox?.enabled ? new MatrixVoice(config.vox, { signal: controller.signal }) : null);
  const state = new MatrixState(stateFile);
  const mediaStore = config.media.enabled ? new MatrixMediaStore({ directory: mediaDirectory, ttlMs: config.media.stagingTtlMs,
    maxTotalBytes: mediaStagingMaxTotalBytes }) : null;
  const { ownerMxid, serverName } = config;
  const mxid = username => `@${username}:${serverName}`;
  const inboxMxid = mxid(config.inboxLocalpart);
  const senderMxid = mxid(config.senderLocalpart);
  const tokenHash = hash(config.hsToken);
  const agents = new Map(), provisioningEpochs = new Map(), routeEpochs = new Map(), roomGenerations = new Map();
  const roomVoiceGenerations = new Map();
  const dispatchedChats = new Map();
  const rooms = new Map(), outbound = new Map(), lifecycle = new Map();
  const voiceControllers = new Map(), voiceTasks = new Set();
  const activeVoiceTyping = new Map(), voiceTypingChains = new Map();
  const pendingInboxQuestionVoiceSends = new Set();
  const transactions = new Set(), retryAgents = new Set(), sharedLeavesInFlight = new Set();
  const sharedLeaveConcurrency = 16;
  const MAX_PENDING_VOICE = 64;
  let sharedLeaveCursor = 0;
  const inboxQueue = Symbol('inbox');
  let closed = false, closing, inboxPending, retryInbox = false;
  let pendingEvents = 0, pendingBytes = 0, pendingBatches = 0, pendingNotices = 0, pendingVoice = 0, pendingInboxMutes = 0;
  let pendingMediaDownloads = 0;
  let pendingAgentUploads = 0;
  const pendingUploads = new Map();

  const current = id => store.get('agent', id, false);
  const usable = agent => active(agent) && text(agent.matrixUsername) &&
    ![ownerMxid, inboxMxid, senderMxid].includes(mxid(agent.matrixUsername));
  const roomAgents = roomId => (state.data.rooms[roomId]?.agents ?? []).map(current).filter(usable);
  const directAgent = roomId => Object.entries(state.data.agents).find(([id, info]) => info.dmRoomId === roomId && usable(current(id)))?.[0];
  const send = (sender, roomId, body, { thread, notice = false, txnId } = {}) => client.sendMessage(sender, roomId, {
    msgtype: notice ? 'm.notice' : 'm.text', body, ...(thread ? { 'm.relates_to': threadRelation(thread) } : {}),
  }, { txnId });
  const sendInbox = (roomId, body) => client.sendMessage(inboxMxid, roomId, buildInboxContent(body, state.data.inboxMuted));

  function ensureInbox() {
    if (state.data.inboxRoomId) return Promise.resolve(state.data.inboxRoomId);
    if (closed) return Promise.resolve(null);
    return inboxPending ??= (async () => {
      try {
        await client.ensureUser(config.inboxLocalpart, 'Relay Inbox');
        if (closed) return null;
        state.data.inboxRoomId = await client.createInboxRoom(inboxMxid, ownerMxid);
        if (!closed) state.save();
        retryInbox = false;
        return state.data.inboxRoomId;
      } catch { retryInbox = !closed; return null; }
    })().finally(() => { inboxPending = null; });
  }

  function voiceGenerationFor(roomId) {
    let token = roomVoiceGenerations.get(roomId);
    if (!token) {
      token = Symbol();
      roomVoiceGenerations.set(roomId, token);
    }
    return token;
  }

  function registerVoiceController(roomId, kind) {
    const jobController = new AbortController();
    let jobs = voiceControllers.get(roomId);
    if (!jobs) {
      jobs = new Map();
      voiceControllers.set(roomId, jobs);
    }
    jobs.set(jobController, kind);
    const combined = AbortSignal.any([controller.signal, jobController.signal]);
    const cleanup = () => {
      jobs.delete(jobController);
      if (!jobs.size && voiceControllers.get(roomId) === jobs) voiceControllers.delete(roomId);
    };
    return { jobController, combined, cleanup };
  }

  function abortRoomVoice(roomId, kind) {
    if (!roomId) return;
    if (!kind) roomVoiceGenerations.delete(roomId);
    const jobs = voiceControllers.get(roomId);
    if (!jobs) return;
    for (const [jobController, jobKind] of jobs) {
      if (kind && jobKind !== kind) continue;
      jobs.delete(jobController);
      jobController.abort();
    }
    if (!jobs.size) voiceControllers.delete(roomId);
  }

  function enqueueVoiceTyping(key, update) {
    const previous = voiceTypingChains.get(key) ?? Promise.resolve();
    const tail = previous.then(update, update).catch(() => {
      // Typing is cosmetic. A failed update must not block the next one.
    }).finally(() => {
      if (voiceTypingChains.get(key) === tail) voiceTypingChains.delete(key);
    });
    voiceTypingChains.set(key, tail);
    return tail;
  }

  async function startVoiceTyping(sender, roomId, durationMs, signal) {
    if (closed || signal.aborted) return false;
    const key = typingKey(sender, roomId);
    const entry = activeVoiceTyping.get(key) ?? { sender, roomId, count: 0 };
    entry.count++;
    activeVoiceTyping.set(key, entry);
    const start = enqueueVoiceTyping(key, () => {
      if (!closed && !signal.aborted) return client.setTyping(sender, roomId, true, durationMs, { requestTimeoutMs: typingRequestTimeoutMs });
    });
    const { promise: aborted, resolve: onAbort } = Promise.withResolvers();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      // Cancel the voice task's wait, not the request. The reset must follow its response.
      await Promise.race([start, aborted]);
    } finally { signal.removeEventListener('abort', onAbort); }
    return true;
  }

  function resetVoiceTyping(key, { sender, roomId }) {
    activeVoiceTyping.delete(key);
    enqueueVoiceTyping(key, () => client.setTyping(sender, roomId, false, undefined, { requestTimeoutMs: typingRequestTimeoutMs }));
  }

  function stopVoiceTyping(sender, roomId) {
    const key = typingKey(sender, roomId);
    const entry = activeVoiceTyping.get(key);
    if (entry && --entry.count === 0) resetVoiceTyping(key, entry);
  }

  async function isStrictDirectRoom(agentMxid, roomId, signal) {
    try {
      const members = await client.getJoinedMembers(agentMxid, roomId, { signal });
      return members.length === 2 && members.includes(ownerMxid) && members.includes(agentMxid);
    } catch {
      return false;
    }
  }

  function dispose(id) {
    const pair = agents.get(id);
    pair?.adapter.dispose();
    pair?.bridge.dispose();
    agents.delete(id);
    for (const [chatId, chat] of dispatchedChats) if (chat.agentId === id) dispatchedChats.delete(chatId);
  }

  function ensureBridge(agent) {
    const info = state.data.agents[agent.id];
    if (closed || !usable(agent) || !info?.dmRoomId || info.username !== agent.matrixUsername) return null;
    const existing = agents.get(agent.id);
    if (existing?.mxid === info.mxid && existing.roomId === info.dmRoomId && existing.directory === agent.directory) return existing;
    dispose(agent.id);
    const sender = info.mxid;
    const bridge = new MatrixAgentBridge({ agentId: agent.id, agentName: agent.name, defaultRoomId: info.dmRoomId,
      commentary: config.emitCommentary, emitUsage: config.emitUsage, emitTurnStop: config.emitTurnStop,
      threadPerSession: config.threadPerSession,
      transport: {
        send: async (roomId, thread, body, frame) => (await client.sendMessage(sender, roomId, buildMessageContent(thread, body, frame))).event_id,
        edit: (roomId, eventId, body, frame) => client.sendMessage(sender, roomId, buildEditContent(eventId, body, frame)),
        openThread: (roomId, title) => client.openThread(sender, roomId, title),
      },
      threadStore: {
        getThreadRoot: (id, _room, sessionId) => state.getThreadRoot(id, sessionId),
        setThreadRoot: (id, _room, sessionId, root) => state.setThreadRoot(id, sessionId, root),
      },
      respond: async (permission, decision) => {
        const latest = current(agent.id);
        if (closed || !usable(latest)) throw Error('Node offline');
        await streamHub.sendPermissionReply(latest.nodeId, { id: randomUUID(),
          agentId: agent.id, sessionId: permission.sessionID, requestId: permission.id, decision });
      },
      onTurnComplete: completed => {
        if (!closed && completed.final && completed.routeMetadata?.generation && pendingEvents < 2048) {
          pendingEvents++;
          // Do not wait on a room queue from inside the agent's outbound queue.
          void enqueue(rooms, completed.roomId, () => completeHop({ ...completed, routeMetadata: completed.routeMetadata.generation }))
            .catch(() => {}).finally(() => { pendingEvents--; });
        }
        if (!closed && completed.final && completed.routeMetadata?.voiceReply === true && voice &&
          Boolean(completed.routeMetadata.voiceGeneration) &&
          roomVoiceGenerations.get(completed.roomId) === completed.routeMetadata.voiceGeneration &&
          pendingVoice < MAX_PENDING_VOICE) {
          scheduleVoiceReply(completed);
        }
      },
    });
    const adapter = new MatrixV2Adapter({ bridge, directory: agent.directory });
    const pair = { bridge, adapter, mxid: sender, roomId: info.dmRoomId, directory: agent.directory, streamEpochs: new Map() };
    agents.set(agent.id, pair);
    return pair;
  }

  function reconcile(id) {
    if (closed) return Promise.resolve();
    return enqueue(lifecycle, id, async () => {
      let agent = current(id);
      if (closed || !usable(agent)) return;
      const epoch = provisioningEpochs.get(id), username = agent.matrixUsername, sender = mxid(username);
      const live = () => {
        const latest = closed ? null : current(id);
        return usable(latest) && latest.matrixUsername === username && provisioningEpochs.get(id) === epoch ? latest : null;
      };
      try {
        let info = state.data.agents[id];
        if (info?.mxid !== sender || !info.dmRoomId) {
          await client.ensureUser(username, agent.name);
          if (!live()) return;
          const dmRoomId = await client.createDirectRoom(sender, ownerMxid, agent.name, { aliasLocalpart: dmAlias(id, sender) });
          if (closed) return;
          // Preserve the room if opted out during the request, but do not greet or route.
          if (info && info.mxid !== sender) {
            for (const [roomId, binding] of Object.entries(state.data.rooms)) {
              binding.agents = binding.agents.filter(member => member !== id);
              if (!binding.agents.length) { delete state.data.rooms[roomId]; roomGenerations.delete(roomId); }
            }
          }
          const previous = info?.mxid === sender ? info : null;
          info = state.data.agents[id] = { username, mxid: sender, dmRoomId, displayName: agent.name,
            greeted: Boolean(previous?.greeted), threadRoots: previous?.threadRoots ?? Object.create(null) };
          state.save();
        } else if (info.needsInvite === true) {
          if (!live()) return;
          await client.inviteUser(sender, info.dmRoomId, ownerMxid);
          if (!live()) return;
          delete info.needsInvite;
          state.save();
        }
        agent = live();
        if (!agent) return;
        if (!info.greeted) {
          const node = store.get('node', agent.nodeId, false);
          const txnId = `relay-greeting-${hash(JSON.stringify([id, info.dmRoomId, sender])).toString('hex')}`;
          await send(sender, info.dmRoomId, `Hey Quintin — ${agent.name} is online on ${node?.name ?? agent.nodeId} (${agent.directory}).`, { txnId });
          if (closed) return;
          info.greeted = true;
          state.save();
          agent = live();
          if (!agent) return;
        }
        if (agent.name !== info.displayName) {
          await client.setDisplayName(sender, agent.name);
          const latest = live();
          if (!latest) return;
          info.displayName = agent.name;
          state.save();
          agent = latest;
        }
        ensureBridge(agent)?.bridge.setAgentName(agent.name);
        retryAgents.delete(id);
      } catch { if (live()) retryAgents.add(id); }
    });
  }

  function stopAgent(agent, roomId) {
    streamHub.sendToNode(agent.nodeId, { type: 'agent.stop', id: randomUUID(), agentId: agent.id, ...(roomId ? { roomId } : {}) });
  }

  function disableAgent(id, prefix, eventId) {
    store.command({ type: 'user', id: store.owner }, { key: boundedEventKey(prefix, eventId),
      action: 'agent.remote', payload: { id, enabled: false } });
  }

  async function leaveSharedRoom(entry) {
    if (closed || !state.data.pendingLeaves.includes(entry)) return;
    if (usable(current(entry.agentId)) || state.data.rooms[entry.roomId]?.agents.includes(entry.agentId)) {
      state.removePendingLeave(entry);
      return;
    }
    try { await client.leaveRoom(entry.mxid, entry.roomId); }
    catch { return; } // Retain the intent for the next retry or restart.
    state.removePendingLeave(entry);
  }

  function queueSharedLeave(entry) {
    if (closed || !entry || sharedLeavesInFlight.has(entry) || sharedLeavesInFlight.size >= sharedLeaveConcurrency) return;
    sharedLeavesInFlight.add(entry);
    return enqueue(rooms, entry.roomId, () => leaveSharedRoom(entry)).catch(() => {})
      .finally(() => sharedLeavesInFlight.delete(entry));
  }

  function retrySharedLeaves() {
    const entries = state.data.pendingLeaves;
    const attempts = [];
    for (let i = 0; i < entries.length && sharedLeavesInFlight.size < sharedLeaveConcurrency; i++) {
      sharedLeaveCursor %= entries.length;
      const attempt = queueSharedLeave(entries[sharedLeaveCursor++]);
      if (attempt) attempts.push(attempt);
    }
    return Promise.all(attempts);
  }

  function exitSharedRooms(agent) {
    const info = state.data.agents[agent.id];
    const sender = info?.mxid ?? (agent.matrixUsername ? mxid(agent.matrixUsername) : null);
    for (const [roomId, binding] of Object.entries(state.data.rooms)) {
      if (roomId === info?.dmRoomId || roomId === state.data.inboxRoomId || !binding.agents.includes(agent.id)) continue;
      const previous = binding.agents;
      binding.agents = binding.agents.filter(id => id !== agent.id);
      if (!binding.agents.length) delete state.data.rooms[roomId];
      // Persist the routing removal and leave intent together, before any HTTP call.
      const entry = sender && state.addPendingLeave({ agentId: agent.id, mxid: sender, roomId });
      if (sender && !entry) {
        // Keep an inactive binding for reconciliation when the durable queue is full.
        binding.agents = previous;
        state.data.rooms[roomId] = binding;
        continue;
      }
      if (!binding.agents.length) roomGenerations.delete(roomId);
      if (entry) void queueSharedLeave(entry);
      else state.save();
    }
  }

  function reconcileInactiveRooms() {
    const ids = new Set(Object.values(state.data.rooms).flatMap(binding => binding.agents));
    for (const id of ids) {
      const agent = current(id);
      if (!usable(agent)) exitSharedRooms(agent ?? { id });
    }
  }

  function inboxNotice(publish) {
    if (pendingNotices >= 256) return;
    pendingNotices++;
    void enqueue(rooms, inboxQueue, async () => {
      if (closed) return;
      const roomId = await ensureInbox();
      if (!roomId || closed) return;
      await publish(roomId);
    }).catch(() => {}).finally(() => { pendingNotices--; });
  }

  function resolveInboxSpeaker(agentId, fallbackName) {
    const agent = agentId ? current(agentId) : null;
    if (text(agent?.matrixUsername)) {
      const slug = agent.matrixUsername.trim().toLowerCase();
      return { voice: slug, agentUsername: slug, agentName: agent.name ?? slug };
    }
    const candidate = (agent?.name ?? fallbackName ?? '').trim().toLowerCase();
    if (Object.hasOwn(VOICE_PERSONAS, candidate) || Object.hasOwn(config.vox?.style?.personas ?? {}, candidate)) {
      return { voice: candidate, agentUsername: candidate, agentName: agent?.name ?? fallbackName ?? candidate };
    }
    return { voice: 'default', agentUsername: 'default', agentName: agent?.name ?? fallbackName ?? 'Relay Inbox' };
  }

  function publishInboxQuestion(question) {
    inboxNotice(async roomId => {
      if (Object.values(state.data.inboxQuestions).includes(question.id)) return;
      const result = await sendInbox(roomId, question.prompt);
      if (!closed) state.setInboxQuestion(result.event_id, question.id);
      scheduleInboxVoice({ roomId, rawText: question.prompt, ...resolveInboxSpeaker(question.requestingAgentId, null), questionId: question.id });
    });
  }

  const onStoreEvent = event => {
    const { type, data } = event;
    if (type === 'agent.remote' && data.remote === true) {
      const info = state.data.agents[data.id];
      if (info?.dmRoomId && info.needsInvite !== true) {
        info.needsInvite = true;
        state.save();
      }
    }
    if (type === 'agent.attach' && usable(data)) {
      if (agents.has(data.id)) resetRoutes(data.id);
      abortRoomVoice(state.data.agents[data.id]?.dmRoomId);
    } else if (type === 'agent.delete' || type === 'agent.remote' && data.remote === false ||
      ['agent.lifecycle', 'agent.archive'].includes(type) && data.archivedAt) {
      provisioningEpochs.set(data.id, Symbol());
      routeEpochs.set(data.id, Symbol());
      abortRoomVoice(state.data.agents[data.id]?.dmRoomId);
      retryAgents.delete(data.id);
      dispose(data.id);
      if (type === 'agent.delete' || type === 'agent.remote' || data.remote) stopAgent(data);
      exitSharedRooms(data);
    } else if (['agent.enrol', 'agent.remote', 'agent.rename', 'agent.lifecycle'].includes(type) && usable(data)) {
      for (const entry of state.data.pendingLeaves.filter(entry => entry.agentId === data.id)) state.removePendingLeave(entry);
      if (type === 'agent.rename') agents.get(data.id)?.bridge.setAgentName(data.name);
      return reconcile(data.id);
    } else if (type === 'question.ask' && (!data.addressedTo || data.addressedTo.type === 'user') ||
      type === 'question.forward' && data.addressedTo?.type === 'user') {
      publishInboxQuestion(data);
    } else if (['owner_message.send', 'execution.failed', 'execution.scheduled_failure'].includes(type) ||
      type === 'execution.settle' && data.state === 'failed') {
      const ownerMessage = type === 'owner_message.send';
      const body = ownerMessage ? `${data.subject}${data.sender?.name ? ` · ${data.sender.name}` : ''}\n\n${data.body}` :
        `Execution failed: ${data.id}${data.taskId ? ` (task ${data.taskId})` : ''}`;
      inboxNotice(async roomId => {
        await sendInbox(roomId, body);
        const speaker = ownerMessage ? resolveInboxSpeaker(data.sender?.agentId, data.sender?.name) : resolveInboxSpeaker(data.targetAgentId, null);
        scheduleInboxVoice({ roomId, rawText: body, ...speaker });
      });
    }
  };

  function resetRoutes(id) {
    // Fence batches already queued behind an in-flight homeserver request.
    routeEpochs.set(id, Symbol());
    const pair = agents.get(id);
    pair?.streamEpochs.clear();
    pair?.adapter.resetVolatileRoutes();
    for (const [chatId, chat] of dispatchedChats) if (chat.agentId === id) dispatchedChats.delete(chatId);
  }

  function dispatch(agent, { roomId, body, sender, thread, context, generation, attachments, peerHop = false, voiceReply = false, voiceGeneration }) {
    if (closed || !usable(agent) || !streamHub.isNodeConnected(agent.nodeId)) return false;
    if (!ensureBridge(agent)) return false;
    const id = randomUUID();
    // This is validation metadata, not an active route. The node may discard
    // the action before submitting a native prompt. Bound such unused IDs.
    dispatchedChats.set(id, {
      agentId: agent.id,
      roomId,
      thread: thread ?? null,
      generation,
      voiceReply: Boolean(voiceReply),
      voiceGeneration: voiceReply ? (voiceGeneration ?? voiceGenerationFor(roomId)) : undefined,
    });
    if (dispatchedChats.size > 4096) dispatchedChats.delete(dispatchedChats.keys().next().value);
    let delivered = false;
    try {
      ({ delivered } = streamHub.sendToNode(agent.nodeId, { type: 'agent.chat', id, agentId: agent.id,
        roomId, sender, body: body.slice(0, 10000), ...(sender === ownerMxid && !peerHop ? { ownerOriginated: true } : { peerHop: true }),
        ...(thread ? { threadRootId: thread } : {}), ...(context ? { context } : {}), ...(attachments ? { attachments } : {}) }));
    } finally { if (!delivered) dispatchedChats.delete(id); }
    return delivered;
  }

  function scheduleVoiceReply(completed) {
    const { agentId, roomId, threadRoot, finalText, executionTexts, routeMetadata } = completed;
    const voiceGeneration = routeMetadata?.voiceGeneration;
    const rawText = Array.isArray(executionTexts) && executionTexts.length
      ? executionTexts.join('\n\n')
      : (finalText ?? '');
    if (!rawText.trim()) return;
    const epoch = routeEpochs.get(agentId);
    const { jobController, combined, cleanup } = registerVoiceController(roomId);
    const stillActive = () => !closed && !jobController.signal.aborted && routeEpochs.get(agentId) === epoch &&
      Boolean(voiceGeneration) && roomVoiceGenerations.get(roomId) === voiceGeneration &&
      usable(current(agentId)) && state.data.agents[agentId]?.dmRoomId === roomId;
    if (!stillActive()) {
      cleanup();
      return;
    }
    const agent = current(agentId);
    trackVoiceTask(async () => {
      try {
        await sendSpokenReply({ sender: mxid(agent.matrixUsername), roomId, threadRoot, rawText,
          speakerVoice: agent.matrixUsername, agentUsername: agent.matrixUsername, agentName: agent.name, combined, stillActive });
      } finally { cleanup(); }
    });
  }

  function scheduleInboxVoice({ roomId, rawText, voice: speakerVoice, agentUsername, agentName, questionId }) {
    if (!voice || config.vox?.inboxVoice === false || closed || state.data.inboxMuted || pendingInboxMutes ||
      pendingVoice >= MAX_PENDING_VOICE || !rawText.trim()) return;
    const voiceGeneration = voiceGenerationFor(roomId);
    const { jobController, combined, cleanup } = registerVoiceController(roomId, 'inbox-outbound');
    const stillActive = () => !closed && !jobController.signal.aborted && !state.data.inboxMuted &&
      Boolean(voiceGeneration) && roomVoiceGenerations.get(roomId) === voiceGeneration && state.data.inboxRoomId === roomId;
    trackVoiceTask(async () => {
      try {
        await sendSpokenReply({ sender: inboxMxid, roomId, rawText, speakerVoice, agentUsername, agentName, combined, stillActive, questionId });
      } finally { cleanup(); }
    });
  }

  function trackVoiceTask(work) {
    pendingVoice++;
    const tracked = work().catch(() => {
      // Degrade silently: the text is already delivered.
    }).finally(() => {
      pendingVoice--;
      voiceTasks.delete(tracked);
    });
    voiceTasks.add(tracked);
  }

  async function sendInboxQuestionVoice(roomId, content, questionId) {
    const pending = client.sendMessage(inboxMxid, roomId, content).then(voiceSent => {
      if (text(voiceSent?.event_id) && !closed) state.setInboxQuestion(voiceSent.event_id, questionId);
    });
    pendingInboxQuestionVoiceSends.add(pending);
    try { await pending; }
    finally { pendingInboxQuestionVoiceSends.delete(pending); }
  }

  async function sendSpokenReply({ sender, roomId, threadRoot, rawText, speakerVoice, agentUsername, agentName, combined, stillActive, questionId }) {
    let typingStarted = false;
    try {
      if (!stillActive()) return;
      const timeoutMs = config.vox?.timeoutMs ?? 300_000;
      const format = config.vox?.ttsFormat ?? 'ogg';
      if (!await isStrictDirectRoom(sender, roomId, combined) || !stillActive()) return;
      typingStarted = await startVoiceTyping(sender, roomId, Math.max(timeoutMs, config.vox?.style?.timeoutMs ?? 300_000), combined);
      if (!typingStarted || !stillActive()) return;
      const { text: spoken } = await voice.summariseForSpeech({ text: rawText, agentUsername, agentName, signal: combined });
      if (!stillActive() || !spoken) return;
      const audio = await voice.synthesise({ text: spoken, voice: speakerVoice, signal: combined });
      if (!stillActive() || !await isStrictDirectRoom(sender, roomId, combined) || !stillActive()) return;
      const { contentUri } = await client.uploadMedia(sender, audio.buffer, {
        contentType: audio.contentType,
        filename: `voice.${format}`,
        timeoutMs,
        signal: combined,
      });
      if (!stillActive() || !await isStrictDirectRoom(sender, roomId, combined) || !stillActive()) return;
      const content = buildVoiceNoteContent({
        mxcUrl: contentUri,
        size: audio.buffer.length,
        durationMs: audio.durationMs,
        mimetype: audio.contentType,
        threadRoot,
      });
      if (questionId) await sendInboxQuestionVoice(roomId, content, questionId);
      else await client.sendMessage(sender, roomId, content);
    } finally {
      if (typingStarted) stopVoiceTyping(sender, roomId);
    }
  }

  const recent = async (sender, roomId, signal) => (await client.getRecentMessages(sender, roomId, 20, { signal }))
    .map(item => ({ eventId: item.eventId, sender: item.sender, body: item.body.slice(0, 1200) }));

  async function completeHop({ roomId, routeMetadata: generation, agentId, threadRoot: thread, finalText }) {
    const live = () => !closed && roomGenerations.get(roomId) === generation && usable(current(agentId));
    if (!live()) return;
    const senderAgent = current(agentId), members = roomAgents(roomId);
    if (members.length < 2 || !members.some(agent => agent.id === agentId)) return;
    const targets = roomMentions(finalText, null, serverName, members.filter(agent => agent.id !== agentId)).agents;
    if (!targets.length) return;
    const sender = mxid(senderAgent.matrixUsername);
    const reportCap = async () => {
      if (!generation.reported && live()) {
        generation.reported = true;
        await send(sender, roomId, capMessage, { thread, notice: true });
      }
    };
    if (generation.hops >= config.maxHops) return reportCap();
    const context = await recent(sender, roomId);
    for (const target of targets) {
      if (!live()) break;
      if (generation.hops >= config.maxHops) { await reportCap(); break; }
      if (dispatch(current(target.id), { roomId, body: finalText, sender, thread, context, generation, peerHop: true }) === true) generation.hops++;
    }
  }

  function findInboxQuestionTarget(relation) {
    for (const root of inboxQuestionRoots(relation)) {
      const id = state.getInboxQuestion(root);
      if (id) return { root, id };
    }
  }

  async function resolveInboxQuestionTarget(relation) {
    const target = findInboxQuestionTarget(relation);
    if (target || !pendingInboxQuestionVoiceSends.size || !inboxQuestionRoots(relation).length) return target;
    // The homeserver can deliver a reply to the voice note before returning its event ID to us.
    await Promise.allSettled([...pendingInboxQuestionVoiceSends]);
    if (!closed) return findInboxQuestionTarget(relation);
  }

  function answerInboxQuestion(eventId, id, body) {
    const question = store.get('question', id, false);
    if (question?.status !== 'open') return closedQuestion;
    try {
      store.command({ type: 'user', id: store.owner }, { key: boundedEventKey('matrix-question-answer', eventId),
        action: 'question.answer', payload: { id, expectedRevision: question.revision, body } });
      return '✓ Answered';
    } catch (error) {
      return error.code === 'question_closed' ? closedQuestion : 'Could not answer the question. Reply again with a message of 1–4,000 characters.';
    }
  }

  async function inboxMessage(event, body) {
    const { room_id: roomId, content } = event;
    if (body === '/mute' || body === '/unmute') {
      const mute = body === '/mute';
      if (mute) abortRoomVoice(roomId, 'inbox-outbound');
      state.data.inboxMuted = mute;
      state.save();
      await send(inboxMxid, roomId, mute ? '[inbox muted]' : '[inbox unmuted]', { notice: mute });
      return;
    }
    const target = await resolveInboxQuestionTarget(content['m.relates_to']);
    if (!target || closed) return;
    const reply = answerInboxQuestion(event.event_id, target.id, body);
    await send(inboxMxid, roomId, reply, { thread: target.root, notice: state.data.inboxMuted });
  }

  const isThirdPartyInboxMembership = event => event.type === 'm.room.member' && event.room_id === state.data.inboxRoomId &&
    text(event.state_key) && event.state_key !== ownerMxid && event.state_key !== inboxMxid &&
    ['invite', 'join'].includes(event.content?.membership);

  async function membership(event) {
    const { room_id: roomId, state_key: target, sender, content } = event;
    if (roomId === state.data.inboxRoomId) {
      if (isThirdPartyInboxMembership(event)) abortRoomVoice(roomId);
      return;
    }
    if (!text(target)) return;
    const directId = directAgent(roomId);
    if (directId && ['invite', 'join'].includes(content?.membership) &&
      target !== ownerMxid && target !== state.data.agents[directId]?.mxid) {
      abortRoomVoice(roomId);
      return;
    }
    const binding = state.data.rooms[roomId];
    if (['leave', 'ban'].includes(content?.membership)) {
      if (target === ownerMxid) {
        if (sender === ownerMxid && content.membership === 'leave' && !binding) {
          const id = Object.entries(state.data.agents).find(([, info]) => info.dmRoomId === roomId)?.[0];
          const agent = id && current(id);
          if (agent && !agent.deletedAt && agent.remote === true) disableAgent(agent.id, 'matrix-leave-disable', event.event_id);
        }
        return;
      }
      // We already pruned appservice-initiated leaves. A delayed echo must not undo a rejoin.
      if (content.membership === 'leave' && sender === target) return;
      if (!binding) return;
      const kept = binding.agents.filter(id => state.data.agents[id]?.mxid !== target);
      if (kept.length === binding.agents.length) return;
      if (!kept.length) { delete state.data.rooms[roomId]; roomGenerations.delete(roomId); }
      else binding.agents = kept;
      state.save();
      return;
    }
    if (content?.membership !== 'invite' || sender !== ownerMxid) return;
    const agent = store.all('agent').find(agent => usable(agent) && mxid(agent.matrixUsername) === target);
    if (!agent || binding?.agents.includes(agent.id) || Object.values(state.data.agents).some(info => info.dmRoomId === roomId)) return;
    const epoch = provisioningEpochs.get(agent.id);
    const live = () => {
      const latest = current(agent.id);
      return !closed && usable(latest) && mxid(latest.matrixUsername) === target && provisioningEpochs.get(agent.id) === epoch;
    };
    if (!state.data.agents[agent.id]?.dmRoomId) await reconcile(agent.id);
    if (!live()) return;
    await client.joinRoom(target, roomId);
    if (!live()) {
      if (usable(current(agent.id))) return;
      const entry = state.addPendingLeave({ agentId: agent.id, mxid: target, roomId });
      if (entry) await leaveSharedRoom(entry);
      else {
        (state.data.rooms[roomId] ??= { agents: [] }).agents.push(agent.id);
        state.save();
      }
      return;
    }
    (state.data.rooms[roomId] ??= { agents: [] }).agents.push(agent.id);
    state.save();
  }

  const isStop = event => event.type === 'm.room.message' && event.sender === ownerMxid &&
    ['m.text', 'm.notice'].includes(event.content?.msgtype) && event.content?.['m.relates_to']?.rel_type !== 'm.replace' &&
    messageBody(event).trim() === '/stop';

  const isDirectDisconnect = event => event.type === 'm.room.message' && event.sender === ownerMxid &&
    ['m.text', 'm.notice'].includes(event.content?.msgtype) && event.content?.['m.relates_to']?.rel_type !== 'm.replace' &&
    Boolean(directAgent(event.room_id)) && messageBody(event).trim() === '/disconnect';

  const isInboxMute = event => event.type === 'm.room.message' && event.sender === ownerMxid &&
    ['m.text', 'm.notice'].includes(event.content?.msgtype) && event.content?.['m.relates_to']?.rel_type !== 'm.replace' &&
    event.room_id === state.data.inboxRoomId && messageBody(event).trim() === '/mute';

  function stopRoom(roomId) {
    abortRoomVoice(roomId);
    const id = directAgent(roomId);
    if (id) { const agent = current(id); stopAgent(agent, roomId); return { body: '[stopped queued messages]', sender: mxid(agent.matrixUsername) }; }
    const members = roomAgents(roomId);
    if (!members.length) return null;
    for (const agent of members) stopAgent(agent, roomId);
    return { body: '[stopped]', sender: mxid(members[0].matrixUsername) };
  }

  async function readVoiceTranscript(sender, roomId, content, combined, stillActive) {
    const maxInputBytes = config.vox?.maxInputBytes ?? 25 * 1024 * 1024;
    if (content.file && !content.url) return { error: 'Encrypted voice notes are not supported — please send text.' };
    if (typeof content.info?.size === 'number' && content.info.size > maxInputBytes) return { error: audioTooLarge };
    if (!text(content.url)) return { error: cannotTranscribe };
    const timeoutMs = config.vox?.timeoutMs ?? 300_000;
    let typingStarted = false;
    try {
      typingStarted = await startVoiceTyping(sender, roomId, timeoutMs, combined);
      if (!typingStarted || !stillActive()) return null;
      const downloaded = await client.downloadMedia(sender, content.url, { maxBytes: maxInputBytes, timeoutMs, signal: combined });
      if (!stillActive()) return null;
      const mimeType = downloaded.contentType.toLowerCase().startsWith('audio/')
        ? downloaded.contentType
        : (typeof content.info?.mimetype === 'string' && content.info.mimetype.trim() ? content.info.mimetype.trim() : downloaded.contentType);
      const filename = audioFilenameFor(mimeType, content.filename ?? content['org.matrix.msc1767.file']?.name, content.body);
      return await voice.transcribe({ buffer: downloaded.buffer, contentType: mimeType, filename, signal: combined });
    } catch (error) {
      if (!stillActive() || error?.code === 'voice_aborted') return null;
      return { error: error?.code === 'media_too_large' ? audioTooLarge : cannotTranscribe };
    } finally {
      if (typingStarted) stopVoiceTyping(sender, roomId);
    }
  }

  async function handleInboxAudioMessage(event, relation) {
    if (!voice || config.vox?.inboxVoice === false) return;
    const { content, room_id: roomId } = event;
    const voiceGeneration = voiceGenerationFor(roomId);
    const target = await resolveInboxQuestionTarget(relation);
    if (!target || closed || roomVoiceGenerations.get(roomId) !== voiceGeneration) return;
    const thread = target.root;
    const { jobController, combined, cleanup } = registerVoiceController(roomId);
    const stillActive = () => !closed && !jobController.signal.aborted &&
      roomVoiceGenerations.get(roomId) === voiceGeneration && state.data.inboxRoomId === roomId;
    const reply = body => send(inboxMxid, roomId, body, { thread, notice: state.data.inboxMuted });
    const notice = body => send(inboxMxid, roomId, body, { thread, notice: true });
    try {
      if (!await isStrictDirectRoom(inboxMxid, roomId, combined) || !stillActive()) return;
      if (store.get('question', target.id, false)?.status !== 'open') {
        await reply(closedQuestion);
        return;
      }
      const transcript = await readVoiceTranscript(inboxMxid, roomId, content, combined, stillActive);
      if (!transcript || !stillActive() || !await isStrictDirectRoom(inboxMxid, roomId, combined) || !stillActive()) return;
      if (!transcript.text?.trim()) {
        await notice(transcript.error ?? cannotTranscribe);
        return;
      }
      const { dispatched, echoBody } = fitTranscript(transcript.text, thread, { maxChars: 4000, includeMarker: true });
      if (config.vox?.echoTranscript !== false) await notice(echoBody).catch(() => {});
      if (!stillActive()) return;
      await reply(answerInboxQuestion(event.event_id, target.id, dispatched));
    } finally { cleanup(); }
  }

  async function handleAudioMessage(event, relation) {
    const { sender, content, room_id: roomId } = event;
    if (roomId === state.data.inboxRoomId) return handleInboxAudioMessage(event, relation);
    const id = directAgent(roomId);
    if (!id || !voice) return;
    const thread = relation?.rel_type === 'm.thread' && text(relation.event_id) ? relation.event_id : undefined;
    const agent = current(id);
    if (!usable(agent)) return;
    const agentMxid = mxid(agent.matrixUsername);
    const epoch = routeEpochs.get(id);
    const voiceGeneration = voiceGenerationFor(roomId);
    const { jobController, combined, cleanup } = registerVoiceController(roomId);
    const stillActive = () => !closed && !jobController.signal.aborted && routeEpochs.get(id) === epoch &&
      Boolean(voiceGeneration) && roomVoiceGenerations.get(roomId) === voiceGeneration &&
      usable(current(id)) && state.data.agents[id]?.dmRoomId === roomId;
    try {
      if (!await isStrictDirectRoom(agentMxid, roomId, combined) || !stillActive()) return;
      if (!streamHub.isNodeConnected(agent.nodeId)) {
        await send(agentMxid, roomId, `${agent.name} is currently offline (node disconnected).`, { thread });
        return;
      }
      const transcript = await readVoiceTranscript(agentMxid, roomId, content, combined, stillActive);
      if (!transcript || !stillActive() || !await isStrictDirectRoom(agentMxid, roomId, combined) || !stillActive()) return;
      if (!transcript.text) {
        await send(agentMxid, roomId, transcript.error ?? cannotTranscribe, { thread, notice: true });
        return;
      }
      const { dispatched, echoBody } = fitTranscript(transcript.text, thread);
      if (!dispatched.trim()) {
        await send(agentMxid, roomId, cannotTranscribe, { thread, notice: true });
        return;
      }
      if (config.vox?.echoTranscript !== false) {
        await send(agentMxid, roomId, echoBody, { thread, notice: true }).catch(() => {});
      }
      if (!stillActive()) return;
      const latest = current(id);
      if (!usable(latest)) return;
      if (dispatch(latest, { roomId, body: dispatched, sender, thread, voiceReply: true, voiceGeneration }) !== true) {
        await send(agentMxid, roomId, `${latest.name} is currently offline (node disconnected).`, { thread });
      }
    } finally {
      cleanup();
    }
  }

  async function handleMediaMessage(event, relation, fenceEntry) {
    if (!mediaStore) return;
    const { sender, content, room_id: roomId } = event;
    const thread = relation?.rel_type === 'm.thread' && text(relation.event_id) ? relation.event_id : undefined;
    if (roomId === state.data.inboxRoomId) {
      await send(inboxMxid, roomId, 'Media attachments in #inbox are not supported; message an agent directly or mention one in a shared room.',
        { thread, notice: true });
      return;
    }
    const { filename: originalName, caption, formattedBody } = extractMediaCaption(content);
    const id = directAgent(roomId);
    const members = id ? [current(id)].filter(usable) : roomAgents(roomId);
    if (!id && members.length < 2) return;
    const mentions = id ? null : roomMentions(caption && messageBody(event).trim(), formattedBody, serverName, members);
    const targets = id ? members : mentions.explicit ? mentions.agents : members.filter(agent => agent.matrixUsername === 'smithers');
    if (!targets.length) return;
    const generation = id ? undefined : { hops: 0, reported: false };
    if (generation) roomGenerations.set(roomId, generation);
    const downloader = targets[0], downloaderMxid = mxid(downloader.matrixUsername);
    const notify = body => send(downloaderMxid, roomId, body, { thread, notice: true });
    const offline = () => send(downloaderMxid, roomId, `${downloader.name} is currently offline (node disconnected).`, { thread });
    const tooLarge = () => notify(`Matrix attachment exceeds the ${config.media.maxInboundBytes}-byte limit.`);
    const fence = fenceEntry.token;
    const epoch = id && routeEpochs.get(id);
    const job = new AbortController();
    const signal = AbortSignal.any([controller.signal, job.signal]);
    const live = () => !closed && !signal.aborted && fenceEntry.token === fence &&
      (id ? routeEpochs.get(id) === epoch && directAgent(roomId) === id && current(id)?.matrixUsername === downloader.matrixUsername :
        roomGenerations.get(roomId) === generation && roomAgents(roomId).length >= 2);
    fenceEntry.mediaJob = job;
    try {
      if (id && (!await isStrictDirectRoom(downloaderMxid, roomId, signal) || !live())) return;
      if (id && !streamHub.isNodeConnected(downloader.nodeId)) return await offline();
      if (!text(content.url) && content.file) return await notify('Encrypted Matrix media is not supported; send attachments in an unencrypted room.');
      try { parseMxcUrl(content.url); }
      catch { return await notify('Matrix attachment has an invalid media URL.'); }
      const { maxInboundBytes } = config.media;
      if (typeof content.info?.size === 'number' && content.info.size > maxInboundBytes) return await tooLarge();
      if (pendingMediaDownloads >= 4) return await notify('Matrix media downloads are busy; please try again.');
      pendingMediaDownloads++;
      try {
        const downloaded = await client.downloadMedia(downloaderMxid, content.url, { maxBytes: maxInboundBytes, timeoutMs: 60_000, signal });
        if (!live()) return;
        if (id && (!await isStrictDirectRoom(downloaderMxid, roomId, signal) || !live())) return;
        const { buffer } = downloaded;
        if (buffer.length > maxInboundBytes) return await tooLarge();
        const mime = detectMediaMime(buffer);
        const filename = sanitizeMediaFilename(originalName, mime);
        const kind = mediaKindFor(mime);
        const { width, height } = (isParsedImageMime(mime) ? parseImageDimensions(buffer, mime) :
          { width: boundedDimension(content.info?.w), height: boundedDimension(content.info?.h) }) ?? {};
        const durationMs = content.info?.duration;
        const body = caption || `[Attached ${kind}: ${filename}]`;
        const context = id ? undefined : await recent(downloaderMxid, roomId, signal).catch(() => undefined);
        if (!live()) return;
        const joined = id ? new Set([id]) : new Set(roomAgents(roomId).map(member => member.id));
        const eligible = targets.map(target => current(target.id))
          .filter(agent => usable(agent) && joined.has(agent.id) && streamHub.isNodeConnected(agent.nodeId));
        if (!eligible.length) {
          if (id) await offline();
          return;
        }
        const scoped = mediaStore.stageBatch({ targets: eligible.map(agent => ({ nodeId: agent.nodeId, agentId: agent.id })),
          buffer, filename, mime, kind, width, height, durationMs });
        for (let i = 0; i < eligible.length; i++) {
          const { nodeId: _nodeId, agentId: _agentId, expiresAt: _expiresAt, ...attachment } = scoped[i];
          if (!dispatch(eligible[i], { roomId, body, sender, thread, context, generation, attachments: [attachment] }) && id) await offline();
        }
      } catch (error) {
        if (live()) {
          if (error?.code === 'media_too_large') await tooLarge();
          else await notify('Could not deliver the Matrix attachment.');
        }
      } finally { pendingMediaDownloads--; }
    } finally { fenceEntry.mediaJob = null; }
  }

  function sweepMediaTickets(now = Date.now()) {
    for (const [id, ticket] of pendingUploads) if (ticket.expiresAt <= now) pendingUploads.delete(id);
  }

  async function checkAgentMediaRoom({ agentId, targetRoomId, direct, sender }) {
    const authorized = () => {
      const latest = current(agentId);
      const currentDm = state.data.agents[agentId]?.dmRoomId;
      return !closed && usable(latest) && mxid(latest.matrixUsername) === sender && text(targetRoomId) &&
        direct === (targetRoomId === currentDm) && (direct || roomAgents(targetRoomId).some(member => member.id === agentId));
    };
    const forbid = () => new RelayError('matrix_room_forbidden', 'Agent is not a member of that Matrix room', 403);
    if (!authorized()) throw forbid();
    let joined;
    try { joined = await client.getJoinedMembers(sender, targetRoomId); }
    catch { throw forbid(); }
    if (!authorized() || !Array.isArray(joined) || !joined.includes(ownerMxid) || !joined.includes(sender) || direct && joined.length !== 2) throw forbid();
  }

  async function uploadAgentMedia({ agentId, nodeId, receiverKey, roomId, buffer, filename, width, height, durationMs, assertAuthorised, signal }) {
    requireValue(mediaStore && !closed, 'matrix_media_disabled', 'Matrix media is disabled', 503);
    const agent = current(agentId);
    requireValue(usable(agent), 'forbidden', 'Remote Matrix agent required', 403);
    requireValue(Buffer.isBuffer(buffer) && buffer.length > 0, 'invalid_request', 'Non-empty binary media is required');
    requireValue(buffer.length <= config.media.maxOutboundBytes, 'media_too_large', 'Matrix media exceeds the upload limit', 413);
    const targetRoomId = roomId ?? state.data.agents[agent.id]?.dmRoomId;
    const direct = text(targetRoomId) && targetRoomId === state.data.agents[agent.id]?.dmRoomId;
    const sender = mxid(agent.matrixUsername);
    const destination = { agentId, targetRoomId, direct, sender };
    sweepMediaTickets();
    requireValue(pendingUploads.size + pendingAgentUploads < mediaTicketLimit, 'resource_busy', 'Matrix media uploads are busy; please try again', 503);
    pendingAgentUploads++;
    try {
      await checkAgentMediaRoom(destination);
      const mime = detectMediaMime(buffer), name = sanitizeMediaFilename(filename, mime);
      const msgtype = matrixMsgtypeForMime(mime);
      const { width: w, height: h } = (isParsedImageMime(mime) ? parseImageDimensions(buffer, mime) :
        { width: boundedDimension(width), height: boundedDimension(height) }) ?? {};
      let mxcUrl;
      assertAuthorised?.();
      try {
        ({ contentUri: mxcUrl } = await client.uploadMedia(sender, buffer, { contentType: mime, filename: name, timeoutMs: 60_000, signal }));
        parseMxcUrl(mxcUrl);
      } catch { throw new RelayError('matrix_media_failed', 'Could not upload Matrix media', 502); }
      signal?.throwIfAborted();
      requireValue(!closed, 'matrix_media_disabled', 'Matrix media is disabled', 503);
      const ticketId = randomUUID();
      const receipt = { roomId: targetRoomId, msgtype, mimetype: mime, size: buffer.length, filename: name };
      pendingUploads.set(ticketId, { ...destination, ...receipt, nodeId, receiverKey, mxcUrl, width: w, height: h, durationMs,
        expiresAt: Date.now() + mediaTicketTtlMs });
      return { ticketId, ...receipt };
    } finally { pendingAgentUploads--; }
  }

  async function commitAgentMedia({ ticketId, nodeId, agentId, receiverKey, caption, threadRootId, assertAuthorised }) {
    requireValue(mediaStore && !closed, 'matrix_media_disabled', 'Matrix media is disabled', 503);
    requireValue(caption === undefined || typeof caption === 'string' && caption.length <= 10_000,
      'invalid_request', 'Invalid Matrix media caption');
    sweepMediaTickets();
    const ticket = pendingUploads.get(ticketId);
    requireValue(ticket && ticket.nodeId === nodeId && ticket.agentId === agentId && ticket.receiverKey === receiverKey,
      'matrix_media_ticket_invalid', 'Matrix media ticket is missing, expired, or out of scope', 404);
    // Consume synchronously before any network call. Retries cannot publish twice.
    pendingUploads.delete(ticketId);
    await checkAgentMediaRoom(ticket);
    const { sender, targetRoomId, mxcUrl, msgtype, mimetype, filename, size, width, height, durationMs } = ticket;
    const content = buildMediaMessageContent({ msgtype, mxcUrl, filename, caption, mimetype,
      size, width, height, durationMs, threadRoot: threadRootId });
    let sent;
    assertAuthorised?.();
    try { sent = await client.sendMessage(sender, targetRoomId, content); }
    catch { throw new RelayError('matrix_media_failed', 'Could not send Matrix media', 502); }
    return { eventId: sent.event_id, roomId: targetRoomId, msgtype, mimetype, size, filename,
      ...(width ? { width } : {}), ...(height ? { height } : {}) };
  }

  async function sendAgentMedia(options) {
    const { ticketId } = await uploadAgentMedia(options);
    return commitAgentMedia({ ...options, ticketId });
  }

  async function handleEvent(event, preempted, fenceEntry) {
    if (closed) return;
    const { sender, content, room_id: roomId } = event;
    if (event.type === 'm.room.member') return membership(event);
    if (sender !== ownerMxid) return;
    if (event.type === 'm.reaction') {
      const relation = content?.['m.relates_to'];
      if (relation?.rel_type !== 'm.annotation' || !text(relation.event_id)) return;
      const ids = [directAgent(roomId), ...roomAgents(roomId).map(agent => agent.id)].filter(Boolean);
      const match = () => ids.map(id => agents.get(id)?.bridge).find(bridge => bridge?.hasPendingApproval(relation.event_id, roomId));
      let bridge = match();
      // A homeserver can deliver the reaction before its send response.
      if (!bridge) {
        await Promise.all(ids.map(id => outbound.get(id)));
        bridge = match();
      }
      return bridge?.handleReaction(relation.event_id, relation.key, sender);
    }
    const relation = content?.['m.relates_to'];
    if (event.type !== 'm.room.message' || relation?.rel_type === 'm.replace') return;
    if (content?.msgtype === 'm.audio') return handleAudioMessage(event, relation);
    if (isMatrixMediaMsgtype(content?.msgtype)) return handleMediaMessage(event, relation, fenceEntry);
    if (!['m.text', 'm.notice'].includes(content?.msgtype)) return;
    const body = messageBody(event).trim();
    if (!body) return;
    if (roomId === state.data.inboxRoomId) return inboxMessage(event, body);
    const thread = relation?.rel_type === 'm.thread' && text(relation.event_id) ? relation.event_id : undefined;
    if (body === '/stop') {
      const stopped = preempted ?? stopRoom(roomId);
      if (stopped) await send(stopped.sender, roomId, stopped.body, { thread, notice: true });
      return;
    }
    const id = directAgent(roomId);
    if (id) {
      const agent = current(id);
      if (body === '/disconnect') {
        const notice = send(mxid(agent.matrixUsername), roomId, '[disconnected from Matrix]', {
          notice: true, txnId: boundedEventKey('matrix-disconnect', event.event_id),
        }).catch(() => {});
        disableAgent(id, 'matrix-disconnect', event.event_id);
        return notice;
      }
      const result = dispatch(agent, { roomId, body, sender, thread });
      if (result !== true) await send(mxid(agent.matrixUsername), roomId, `${agent.name} is currently offline (node disconnected).`, { thread });
      return;
    }
    const members = roomAgents(roomId);
    if (members.length < 2) return;
    const generation = { hops: 0, reported: false };
    roomGenerations.set(roomId, generation);
    const mentions = roomMentions(body, content.formatted_body, serverName, members);
    const targets = mentions.explicit ? mentions.agents : members.filter(agent => agent.matrixUsername === 'smithers');
    if (!targets.length) return;
    const context = await recent(mxid(targets[0].matrixUsername), roomId);
    if (closed || roomGenerations.get(roomId) !== generation) return;
    for (const target of targets) dispatch(current(target.id), { roomId, body, sender, thread, context, generation });
  }

  // A /stop is applied before asynchronous context reads can dispatch old work.
  // Earlier owner messages in the same room queue also carry this stop fence.
  // Third-party membership changes fence earlier queued attachments without fencing text.
  const stopFences = new Map();
  function routeEvent(event) {
    const roomId = event.room_id;
    if (event.type === 'm.room.member' && event.sender === ownerMxid && event.content?.membership === 'invite' && text(event.state_key)) {
      for (const entry of state.data.pendingLeaves.filter(entry => entry.roomId === roomId && entry.mxid === event.state_key)) {
        state.removePendingLeave(entry);
      }
    }
    const entry = stopFences.get(roomId) ?? { token: null, voiceToken: null, pending: 0 };
    if (isThirdPartyInboxMembership(event)) {
      abortRoomVoice(roomId);
      entry.voiceToken = Symbol();
    } else if (event.type === 'm.room.member' && text(event.state_key) && ['invite', 'join'].includes(event.content?.membership)) {
      const directId = directAgent(roomId);
      if (directId && event.state_key !== ownerMxid && event.state_key !== state.data.agents[directId]?.mxid) {
        abortRoomVoice(roomId);
        entry.mediaJob?.abort();
        entry.voiceToken = Symbol();
      }
    }
    let stopped;
    const directDisconnect = isDirectDisconnect(event);
    const inboxMute = isInboxMute(event);
    if (inboxMute) {
      // A pending send must not start a new voice job while /mute waits behind it.
      pendingInboxMutes++;
      abortRoomVoice(roomId, 'inbox-outbound');
    }
    if (isStop(event) && roomId !== state.data.inboxRoomId) {
      entry.token = Symbol();
      entry.mediaJob?.abort();
      roomGenerations.delete(roomId);
      stopped = stopRoom(roomId);
    } else if (directDisconnect) {
      entry.token = Symbol();
      entry.mediaJob?.abort();
      abortRoomVoice(roomId);
    }
    const fence = entry.token;
    const voiceFence = entry.voiceToken;
    entry.pending++;
    stopFences.set(roomId, entry);
    pendingEvents++;
    return enqueue(rooms, roomId === state.data.inboxRoomId ? inboxQueue : roomId, () => {
      if (event.type === 'm.room.message' && voiceFence !== entry.voiceToken &&
          (event.content?.msgtype === 'm.audio' || isMatrixMediaMsgtype(event.content?.msgtype))) return;
      if (event.type !== 'm.room.message' || fence === entry.token || isStop(event) || directDisconnect) return handleEvent(event, stopped, entry);
    }).catch(() => {}).finally(() => {
      if (inboxMute) pendingInboxMutes--;
      if (!--entry.pending) stopFences.delete(roomId);
      pendingEvents--;
    });
  }

  const reply = (res, status, data = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  };
  async function request(req, res) {
    const url = new URL(req.url, 'http://matrix-appservice');
    const token = req.headers.authorization ? /^Bearer (\S+)$/i.exec(req.headers.authorization)?.[1] : url.searchParams.get('access_token');
    if (!token) return reply(res, 401, { errcode: 'M_UNAUTHORIZED', error: 'Missing appservice token' });
    if (!timingSafeEqual(hash(token), tokenHash)) return reply(res, 403, { errcode: 'M_FORBIDDEN', error: 'Invalid appservice token' });
    const match = /^(?:\/_matrix\/app\/v1)?\/(transactions|users|rooms)\/([^/]+)$/.exec(url.pathname);
    if (!match) return reply(res, 404, { errcode: 'M_NOT_FOUND' });
    let id;
    try { id = decodeURIComponent(match[2]); }
    catch { return reply(res, 400, { errcode: 'M_INVALID_PARAM' }); }
    if (id.length > 512) return reply(res, 400, { errcode: 'M_INVALID_PARAM' });
    if (req.method === 'GET' && match[1] === 'users') {
      const known = id === inboxMxid || id === senderMxid || store.all('agent').some(agent => usable(agent) && mxid(agent.matrixUsername) === id);
      return known ? reply(res, 200) : reply(res, 404, { errcode: 'M_NOT_FOUND' });
    }
    if (req.method === 'GET' && match[1] === 'rooms') {
      const known = state.data.inboxRoomId && id === `#${config.inboxLocalpart}:${serverName}` ||
        id.startsWith('#relay-dm-') && Object.entries(state.data.agents).some(([agentId, info]) => info.dmRoomId &&
          id === `#${dmAlias(agentId, info.mxid)}:${serverName}`);
      return known ? reply(res, 200) : reply(res, 404, { errcode: 'M_NOT_FOUND' });
    }
    if (req.method !== 'PUT' || match[1] !== 'transactions') return reply(res, 405, { errcode: 'M_UNRECOGNIZED' });
    if (transactions.has(id)) { req.resume(); return reply(res, 200); }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      bytes += chunk.length;
      if (bytes > 4 * 1024 * 1024) {
        res.setHeader('Connection', 'close');
        return reply(res, 413, { errcode: 'M_TOO_LARGE' });
      }
      chunks.push(chunk);
    }
    let data;
    try { data = JSON.parse(Buffer.concat(chunks)); } catch { return reply(res, 400, { errcode: 'M_BAD_JSON' }); }
    if (!Array.isArray(data?.events)) return reply(res, 400, { errcode: 'M_BAD_JSON' });
    if (transactions.has(id)) return reply(res, 200);
    const events = data.events.filter(event => text(event?.room_id) && text(event.event_id) &&
      (event.type === 'm.room.member' || event.sender === ownerMxid && ['m.room.message', 'm.reaction'].includes(event.type)));
    if (closed || pendingEvents + events.length > 2048 || pendingBytes + bytes > 16 * 1024 * 1024) {
      return reply(res, 503, { errcode: 'M_LIMIT_EXCEEDED' });
    }
    transactions.add(id);
    if (transactions.size > 1000) transactions.delete(transactions.values().next().value);
    reply(res, 200);
    if (events.length) {
      pendingBytes += bytes;
      void Promise.allSettled(events.map(async event => routeEvent(event))).then(() => { pendingBytes -= bytes; });
    }
  }

  const server = createServer((req, res) => {
    void request(req, res).catch(() => { if (!res.headersSent && !res.destroyed) reply(res, 500, { errcode: 'M_UNKNOWN' }); });
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  const listen = () => new Promise((resolve, reject) => {
    const { signal } = controller;
    signal.throwIfAborted();
    const cleanup = () => {
      server.off('error', failed);
      server.off('listening', listening);
      signal.removeEventListener('abort', aborted);
    };
    const failed = error => { cleanup(); reject(error); };
    const listening = () => { cleanup(); resolve(); };
    const aborted = () => failed(signal.reason);
    server.once('error', failed);
    server.once('listening', listening);
    signal.addEventListener('abort', aborted, { once: true });
    try { server.listen(config.appservicePort, config.appserviceBind); }
    catch (error) { failed(error); }
  });
  const onDisconnect = nodeId => {
    for (const id of agents.keys()) if (current(id)?.nodeId === nodeId) resetRoutes(id);
  };
  const onOutbound = ({ nodeId, agentId, sessionId, streamEpoch, events }) => {
    if (closed || pendingBatches >= 256) return;
    const epoch = routeEpochs.get(agentId);
    pendingBatches++;
    return enqueue(outbound, agentId, async () => {
      const live = () => {
        if (closed || routeEpochs.get(agentId) !== epoch) return false;
        const agent = current(agentId);
        return usable(agent) && agent.nodeId === nodeId;
      };
      if (!live()) return;
      await lifecycle.get(agentId);
      if (!live()) return;
      const pair = ensureBridge(current(agentId));
      if (!pair) return;
      if (Number.isInteger(streamEpoch)) {
        const lastStreamEpoch = pair.streamEpochs.get(sessionId);
        if (lastStreamEpoch !== undefined && streamEpoch !== lastStreamEpoch) pair.adapter.resetVolatileRoutes(sessionId);
        pair.streamEpochs.set(sessionId, streamEpoch);
      }
      for (const event of events) {
        if (closed || routeEpochs.get(agentId) !== epoch) break;
        try {
          if (event.type === ROUTE_ACTIVATED) {
            const { chatId, roomId, threadRoot } = event.data;
            const chat = dispatchedChats.get(chatId);
            if (chat?.agentId !== agentId || chat.roomId !== roomId || chat.thread !== threadRoot) continue;
            dispatchedChats.delete(chatId);
            const routeMetadata = chat.generation || chat.voiceReply
              ? {
                ...(chat.generation ? { generation: chat.generation } : {}),
                ...(chat.voiceReply ? { voiceReply: true, voiceGeneration: chat.voiceGeneration } : {}),
              }
              : undefined;
            await pair.adapter.onEvent({ ...event, ...(routeMetadata ? { routeMetadata } : {}) });
          } else {
            if (event.type === ROUTE_CANCELLED && dispatchedChats.get(event.data.chatId)?.agentId === agentId) dispatchedChats.delete(event.data.chatId);
            await pair.adapter.onEvent(event);
          }
        } catch { /* Never log homeserver bodies or V2 frames. */ }
      }
    }).finally(() => { pendingBatches--; });
  };
  let removeStoreListener, removeDisconnect, removeOutbound, retryTimer;
  async function activate() {
    if (closed) return;
    removeStoreListener = store.addEventListener(onStoreEvent);
    removeDisconnect = streamHub.onNodeDisconnect(onDisconnect);
    removeOutbound = streamHub.onOutbound(onOutbound);
    retryTimer = setInterval(() => {
      sweepMediaTickets();
      if (retryInbox && !inboxPending) void ensureInbox();
      for (const id of retryAgents) if (!lifecycle.has(id)) { void reconcile(id); break; }
      reconcileInactiveRooms();
      void retrySharedLeaves();
    }, 5000).unref();
    const startup = store.all('agent').filter(usable).map(agent => agent.id);
    reconcileInactiveRooms();
    const sharedLeaves = retrySharedLeaves();
    await ensureInbox();
    for (const id of startup) if (!closed) await reconcile(id);
    await sharedLeaves;
  }
  let ready;
  try { await listen(); ready = activate(); }
  catch (error) {
    if (error.code !== 'EADDRNOTAVAIL') { controller.abort(); mediaStore?.close(); throw error; }
    // The host may not have applied the Docker bridge address at boot yet.
    // The backend can serve while this optional listener is waiting to bind.
    ready = (async () => {
      const { signal } = controller;
      for (let backoff = 1000; !closed; backoff = Math.min(backoff * 2, 15000)) {
        try {
          await delay(backoff, undefined, { ref: false, signal });
          await listen();
        } catch (error) {
          if (closed) return;
          if (error.code === 'EADDRNOTAVAIL') continue;
          throw error;
        }
        return activate();
      }
    })();
  }
  void ready.catch(error => logTelemetry('error', 'matrix.gateway_start_failed', { error_code: safeErrorCode(error?.code) }));
  return { get address() { return server.address(); }, get url() {
    const address = server.address();
    if (!address) return null;
    const host = address.family === 'IPv6' ? `[${address.address}]` : address.address;
    return `http://${host}:${address.port}`;
  }, ready, mediaEnabled: Boolean(mediaStore), maxOutboundBytes: config.media.maxOutboundBytes, sendAgentMedia, uploadAgentMedia, commitAgentMedia,
  readStagedMedia: scope => mediaStore?.read(scope) ?? null, close: () => closing ??= (async () => {
    closed = true;
    removeStoreListener?.();
    removeDisconnect?.();
    removeOutbound?.();
    clearInterval(retryTimer);
    controller.abort();
    for (const roomId of [...voiceControllers.keys()]) abortRoomVoice(roomId);
    roomVoiceGenerations.clear();
    for (const id of agents.keys()) dispose(id);
    dispatchedChats.clear();
    pendingUploads.clear();
    await Promise.allSettled([new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }), ready, inboxPending,
      ...rooms.values(), ...outbound.values(), ...lifecycle.values(), ...voiceTasks]);
    for (const [key, entry] of activeVoiceTyping) resetVoiceTyping(key, entry);
    await Promise.allSettled([...voiceTypingChains.values()]);
    mediaStore?.close();
  })() };
}
