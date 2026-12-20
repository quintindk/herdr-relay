import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';

const segment = encodeURIComponent;
const room = roomId => `/rooms/${segment(roomId)}`;
const localpart = /^[a-z0-9._=-]+$/;
const mediaIdPattern = /^[A-Za-z0-9_-]+$/;

export function parseMxcUrl(mxcUrl) {
  if (typeof mxcUrl !== 'string' || mxcUrl.length > 2048 || !mxcUrl.startsWith('mxc://') || /[\s\x00-\x1f\x7f?#\\]/.test(mxcUrl)) {
    throw Error('Invalid Matrix media URL');
  }
  const parts = mxcUrl.slice(6).split('/');
  if (parts.length !== 2) throw Error('Invalid Matrix media URL');
  const [server, mediaId] = parts;
  const serverMatch = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([0-9]{1,5}))?$/i.exec(server);
  if (!serverMatch || serverMatch[2] && (Number(serverMatch[2]) < 1 || Number(serverMatch[2]) > 65535) ||
    (serverMatch[1].startsWith('[') ? isIP(serverMatch[1].slice(1, -1)) !== 6 :
      serverMatch[1].startsWith('.') || serverMatch[1].endsWith('.') || serverMatch[1].includes('..'))) {
    throw Error('Invalid Matrix media URL');
  }
  if (!mediaIdPattern.test(mediaId)) {
    throw Error('Invalid Matrix media URL');
  }
  return { server, mediaId };
}

function mediaTooLarge() {
  const error = Error('Matrix media exceeds maximum size');
  error.code = 'media_too_large';
  return error;
}

async function readBoundedBytes(response, maxBytes) {
  const lengthHeader = response.headers.get('content-length');
  if (lengthHeader !== null && /^\d+$/.test(lengthHeader.trim()) && Number(lengthHeader.trim()) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw mediaTooLarge();
  }
  const chunks = [];
  let size = 0;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel().catch(() => {});
          throw mediaTooLarge();
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } catch (error) {
      if (error?.code === 'media_too_large') throw error;
      await reader.cancel().catch(() => {});
      throw Error('Matrix homeserver request failed');
    }
  }
  return { buffer: Buffer.concat(chunks, size), size };
}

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

  async #request(method, path, { mxid, body, query, tolerate, notFound = false, timeoutMs = 10_000, signal, ignoreShutdown = false } = {}) {
    this.#guard(mxid);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw Error('Invalid Matrix request timeout');
    const url = new URL(`${this.#config.homeserverUrl}/_matrix/client/v3${path}`);
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
    if (mxid !== undefined) url.searchParams.set('user_id', mxid);
    let response, data;
    try {
      response = await this.#fetch(url, { method, redirect: 'error',
        signal: this.#combinedSignal(timeoutMs, signal, ignoreShutdown),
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

  async setTyping(mxid, roomId, typing, timeoutMs = 30000, { requestTimeoutMs } = {}) {
    this.#guard(mxid);
    try {
      // Finish both sides of the typing update sequence during gateway shutdown.
      await this.#request('PUT', `${room(roomId)}/typing/${segment(mxid)}`, {
        mxid, body: { typing, ...(typing ? { timeout: timeoutMs } : {}) },
        timeoutMs: requestTimeoutMs, ignoreShutdown: true,
      });
    }
    catch { /* Typing is cosmetic. */ }
  }

  async getRecentMessages(mxid, roomId, limit = 20, { signal } = {}) {
    const result = await this.#request('GET', `${room(roomId)}/messages`, { mxid, query: { dir: 'b', limit }, signal });
    return (Array.isArray(result?.chunk) ? result.chunk : []).filter(event => event?.type === 'm.room.message' &&
      typeof event.sender === 'string' && typeof event.event_id === 'string' && typeof event.content?.body === 'string' &&
      event.content.body.trim() && event.content['m.relates_to']?.rel_type !== 'm.replace')
      .slice(0, limit).reverse().map(event => ({ sender: event.sender, body: event.content.body, eventId: event.event_id }));
  }

  async getJoinedMembers(mxid, roomId, { timeoutMs = 10_000, signal } = {}) {
    this.#guard(mxid);
    if (!mxid) throw Error('Matrix sender must be a user ID');
    const result = await this.#request('GET', `${room(roomId)}/joined_members`, { mxid, timeoutMs, signal });
    const joined = result?.joined;
    if (!joined || typeof joined !== 'object' || Array.isArray(joined)) {
      throw Error('Matrix homeserver returned invalid room membership');
    }
    return Object.keys(joined);
  }

  #combinedSignal(timeoutMs, signal, ignoreShutdown = false) {
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (this.#signal && !ignoreShutdown) signals.push(this.#signal);
    if (signal) signals.push(signal);
    return signals.length === 1 ? signals[0] : AbortSignal.any(signals);
  }

  async downloadMedia(mxid, mxcUrl, { maxBytes = 25 * 1024 * 1024, timeoutMs = 30_000, signal } = {}) {
    this.#guard(mxid);
    if (!mxid) throw Error('Matrix sender must be a user ID');
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw Error('Invalid media size limit');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw Error('Invalid media timeout');
    const { server, mediaId } = parseMxcUrl(mxcUrl);
    const combined = this.#combinedSignal(timeoutMs, signal);
    const fetchMedia = async prefix => {
      const url = new URL(`${this.#config.homeserverUrl}${prefix}/${segment(server)}/${segment(mediaId)}?user_id=${segment(mxid)}`);
      try {
        return await this.#fetch(url, { method: 'GET', redirect: 'error', signal: combined,
          headers: { Authorization: `Bearer ${this.#config.asToken}` } });
      } catch { throw Error('Matrix homeserver request failed'); }
    };
    let response = await fetchMedia('/_matrix/client/v1/media/download');
    if (response.status === 404) {
      let data = null;
      const type = response.headers.get('content-type')?.toLowerCase() ?? '';
      if (!type || type.includes('json')) {
        try {
          const { buffer } = await readBoundedBytes(response, 64 * 1024);
          data = JSON.parse(buffer.toString('utf8'));
        } catch { /* Non-JSON or oversized 404 body is not an M_UNRECOGNIZED fallback. */ }
      } else await response.body?.cancel().catch(() => {});
      if (data?.errcode === 'M_UNRECOGNIZED') response = await fetchMedia('/_matrix/media/v3/download');
      else throw Error('Matrix homeserver returned HTTP 404');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw Error(`Matrix homeserver returned HTTP ${response.status}`);
    }
    const { buffer, size } = await readBoundedBytes(response, maxBytes);
    const contentType = response.headers.get('content-type')?.trim() || 'application/octet-stream';
    return { buffer, contentType, size };
  }

  async uploadMedia(mxid, buffer, { contentType = 'audio/ogg', filename = 'voice.ogg', timeoutMs = 30_000, signal } = {}) {
    this.#guard(mxid);
    if (!mxid) throw Error('Matrix sender must be a user ID');
    if (!(buffer instanceof Uint8Array)) throw Error('Matrix media body must be binary data');
    if (typeof contentType !== 'string' || !contentType.trim() || /[\r\n\x00-\x1f\x7f]/.test(contentType)) {
      throw Error('Invalid media content type');
    }
    if (typeof filename !== 'string' || !filename.trim() || /[\r\n\x00-\x1f\x7f]/.test(filename)) {
      throw Error('Invalid media filename');
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw Error('Invalid media timeout');
    const url = new URL(`${this.#config.homeserverUrl}/_matrix/media/v3/upload?filename=${segment(filename)}&user_id=${segment(mxid)}`);
    let response, data;
    try {
      response = await this.#fetch(url, { method: 'POST', redirect: 'error', signal: this.#combinedSignal(timeoutMs, signal),
        headers: { Authorization: `Bearer ${this.#config.asToken}`, 'Content-Type': contentType }, body: buffer });
      if (!response.ok) await response.body?.cancel().catch(() => {});
      else {
        const { buffer: jsonBuf } = await readBoundedBytes(response, 64 * 1024);
        data = JSON.parse(jsonBuf.toString('utf8'));
      }
    } catch { throw Error('Matrix homeserver request failed'); }
    if (!response.ok) throw Error(`Matrix homeserver returned HTTP ${response.status}`);
    try { parseMxcUrl(data?.content_uri); }
    catch { throw Error('Matrix homeserver did not return a valid media URI'); }
    return { contentUri: data.content_uri };
  }
}
