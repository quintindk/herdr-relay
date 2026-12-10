import { randomUUID } from 'node:crypto';

const segment = encodeURIComponent;
const room = roomId => `/rooms/${segment(roomId)}`;
const localpart = /^[a-z0-9._=-]+$/;

export class MatrixClient {
  #config;
  #signal;
  #fetch;

  constructor(config, { signal, fetchImpl = fetch } = {}) {
    this.#config = config;
    this.#signal = signal;
    this.#fetch = fetchImpl;
  }

  #guard(mxid) {
    if (mxid !== undefined && typeof mxid !== 'string') throw Error('Matrix sender must be a user ID');
    if (mxid === this.#config.ownerMxid) throw Error('Matrix appservice cannot masquerade as the owner');
  }

  async #request(method, path, { mxid, body, query, tolerate, notFound = false } = {}) {
    this.#guard(mxid);
    const url = new URL(`${this.#config.homeserverUrl}/_matrix/client/v3${path}`);
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
    if (mxid !== undefined) url.searchParams.set('user_id', mxid);
    const signal = AbortSignal.timeout(10_000);
    let response, data;
    try {
      response = await this.#fetch(url, { method, redirect: 'error',
        signal: this.#signal ? AbortSignal.any([signal, this.#signal]) : signal,
        headers: { Authorization: `Bearer ${this.#config.asToken}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body) });
      if (notFound && response.status === 404) {
        await response.body?.cancel();
        return null;
      }
      data = await response.json();
    } catch { throw Error('Matrix homeserver request failed'); }
    if (response.ok || tolerate && (typeof tolerate === 'function' ? tolerate(response.status, data) : data?.errcode === tolerate)) return data;
    // Homeserver diagnostics can reflect request credentials. Do not propagate them.
    const error = Error(`Matrix homeserver returned HTTP ${response.status}`);
    if (data?.errcode === 'M_ROOM_IN_USE') error.code = 'M_ROOM_IN_USE';
    throw error;
  }

  async ensureUser(username, displayName) {
    if (typeof username !== 'string' || !localpart.test(username)) throw Error('Invalid Matrix username');
    const mxid = `@${username}:${this.#config.serverName}`;
    this.#guard(mxid);
    await this.#request('POST', '/register', { body: { type: 'm.login.application_service', username }, tolerate: 'M_USER_IN_USE' });
    await this.setDisplayName(mxid, displayName);
    return mxid;
  }

  setDisplayName(mxid, displayName) {
    return this.#request('PUT', `/profile/${segment(mxid)}/displayname`, { mxid, body: { displayname: displayName } });
  }

  async #createRoom(mxid, body) {
    const result = await this.#request('POST', '/createRoom', { mxid, body });
    if (typeof result?.room_id !== 'string' || !result.room_id) throw Error('Matrix homeserver did not return a room ID');
    return result.room_id;
  }

  async resolveRoomAlias(mxid, alias) {
    const result = await this.#request('GET', `/directory/room/${segment(alias)}`, { mxid, notFound: true });
    if (result === null) return null;
    if (typeof result?.room_id !== 'string' || !result.room_id) throw Error('Matrix homeserver did not return a room ID');
    return result.room_id;
  }

  async createDirectRoom(agentMxid, ownerMxid, displayName, { aliasLocalpart } = {}) {
    try {
      return await this.#createRoom(agentMxid, { preset: 'trusted_private_chat', visibility: 'private',
        is_direct: true, name: displayName, invite: [ownerMxid], ...(aliasLocalpart ? { room_alias_name: aliasLocalpart } : {}) });
    } catch (error) {
      if (!aliasLocalpart || error.code !== 'M_ROOM_IN_USE') throw error;
      const existing = await this.resolveRoomAlias(agentMxid, `#${aliasLocalpart}:${this.#config.serverName}`);
      if (!existing) throw error;
      return existing;
    }
  }

  async createInboxRoom(inboxMxid, ownerMxid) {
    const localpart = this.#config.inboxLocalpart ?? 'inbox';
    try {
      return await this.#createRoom(inboxMxid, { preset: 'private_chat', visibility: 'private', name: 'Relay Inbox',
        room_alias_name: localpart, invite: [ownerMxid] });
    } catch (error) {
      if (error.code !== 'M_ROOM_IN_USE') throw error;
      const alias = `#${localpart}:${this.#config.serverName}`;
      const existing = await this.resolveRoomAlias(inboxMxid, alias);
      if (!existing) throw error;
      return existing;
    }
  }

  joinRoom(mxid, roomId) {
    return this.#request('POST', `/join/${segment(roomId)}`, { mxid, body: {} });
  }

  async inviteUser(mxid, roomId, targetUserId) {
    let alreadyJoined = false;
    await this.#request('POST', `${room(roomId)}/invite`, { mxid, body: { user_id: targetUserId },
      tolerate: (status, data) => (alreadyJoined = status === 403 && data?.errcode === 'M_FORBIDDEN' && /already in the room/i.test(data.error)) });
    return alreadyJoined ? { invited: false, alreadyJoined: true } : { invited: true };
  }

  async leaveRoom(mxid, roomId) {
    let alreadyLeft = false;
    await this.#request('POST', `${room(roomId)}/leave`, { mxid, body: {}, tolerate: (status, data) =>
      (alreadyLeft = [403, 404].includes(status) && (data?.errcode === 'M_NOT_FOUND' || data?.errcode === 'M_FORBIDDEN' &&
        typeof data.error === 'string' && /not in (?:this |the )?room|not a member|already left|unknown room/i.test(data.error))) });
    return alreadyLeft ? { left: false, alreadyLeft: true } : { left: true };
  }

  async sendMessage(mxid, roomId, content, { txnId = randomUUID() } = {}) {
    const result = await this.#request('PUT', `${room(roomId)}/send/m.room.message/${segment(txnId)}`, { mxid, body: content });
    if (typeof result?.event_id !== 'string' || !result.event_id) throw Error('Matrix homeserver did not return an event ID');
    return { event_id: result.event_id };
  }

  async openThread(mxid, roomId, title) {
    return (await this.sendMessage(mxid, roomId, { msgtype: 'm.text', body: title })).event_id;
  }

  async setTyping(mxid, roomId, typing, timeoutMs = 30000) {
    this.#guard(mxid);
    try { await this.#request('PUT', `${room(roomId)}/typing/${segment(mxid)}`, { mxid, body: { typing, ...(typing ? { timeout: timeoutMs } : {}) } }); }
    catch { /* Typing is cosmetic. */ }
  }

  async getRecentMessages(mxid, roomId, limit = 20) {
    const result = await this.#request('GET', `${room(roomId)}/messages`, { mxid, query: { dir: 'b', limit } });
    return (Array.isArray(result?.chunk) ? result.chunk : []).filter(event => event?.type === 'm.room.message' &&
      typeof event.sender === 'string' && typeof event.event_id === 'string' && typeof event.content?.body === 'string' &&
      event.content.body.trim() && event.content['m.relates_to']?.rel_type !== 'm.replace')
      .slice(0, limit).reverse().map(event => ({ sender: event.sender, body: event.content.body, eventId: event.event_id }));
  }
}
