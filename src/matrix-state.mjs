import { readFileSync } from 'node:fs';
import { writePrivateJson } from './private-files.mjs';
import { requireValue } from './protocol.mjs';

const empty = () => ({ version: 1, inboxRoomId: null, inboxMuted: false, agents: Object.create(null),
  rooms: Object.create(null), inboxQuestions: Object.create(null) });
const entries = value => value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : [];
const dictionary = (pairs = []) => Object.assign(Object.create(null), Object.fromEntries(pairs));
const id = value => typeof value === 'string' && value.length > 0;
const lru = (value, limit) => dictionary(entries(value).filter(([, item]) => id(item)).slice(-limit));

function touch(map, key, value, limit) {
  delete map[key];
  map[key] = value;
  const keys = Object.keys(map);
  if (keys.length > limit) delete map[keys[0]];
}

export class MatrixState {
  constructor(file) {
    this.file = file;
    this.data = empty();
    if (!file) return;
    let stored;
    try { stored = JSON.parse(readFileSync(file, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') return;
      requireValue(false, 'invalid_matrix_state', 'Cannot read Matrix routing state');
    }
    requireValue(stored?.version === 1, 'invalid_matrix_state', 'Unsupported Matrix routing state version');
    this.data = { version: 1, inboxRoomId: id(stored.inboxRoomId) ? stored.inboxRoomId : null, inboxMuted: stored.inboxMuted === true,
      agents: dictionary(entries(stored.agents).filter(([, a]) => id(a?.username) && id(a.mxid)).map(([key, a]) => [key, {
        username: a.username, mxid: a.mxid, dmRoomId: id(a.dmRoomId) ? a.dmRoomId : null,
        displayName: typeof a.displayName === 'string' ? a.displayName : '', greeted: a.greeted === true, threadRoots: lru(a.threadRoots, 20),
      }])),
      rooms: dictionary(entries(stored.rooms).filter(([, room]) => Array.isArray(room?.agents))
        .map(([key, room]) => [key, { agents: [...new Set(room.agents.filter(id))] }])),
      inboxQuestions: lru(stored.inboxQuestions, 200),
    };
  }

  save() { if (this.file) writePrivateJson(this.file, this.data); }

  getThreadRoot(agentId, sessionId) {
    const roots = this.data.agents[agentId]?.threadRoots;
    const value = roots?.[sessionId];
    if (id(value) && Object.keys(roots).at(-1) !== sessionId) this.setThreadRoot(agentId, sessionId, value);
    return value;
  }

  setThreadRoot(agentId, sessionId, eventId) {
    const agent = this.data.agents[agentId];
    if (agent && id(sessionId) && id(eventId)) { touch(agent.threadRoots, sessionId, eventId, 20); this.save(); }
  }

  getInboxQuestion(eventId) {
    const value = this.data.inboxQuestions[eventId];
    if (id(value) && Object.keys(this.data.inboxQuestions).at(-1) !== eventId) this.setInboxQuestion(eventId, value);
    return value;
  }

  setInboxQuestion(eventId, questionId) {
    if (id(eventId) && id(questionId)) { touch(this.data.inboxQuestions, eventId, questionId, 200); this.save(); }
  }
}
