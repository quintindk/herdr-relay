import { RelayError, requireValue } from './protocol.mjs';
import { originMatchesAllowed } from './secrets-origins.mjs';
export { originMatchesAllowed } from './secrets-origins.mjs';

const endpointError = () => new RelayError('invalid_cdp_endpoint', 'CDP endpoint must be a local loopback http:// URL', 400);
const originError = () => new RelayError('origin_mismatch', 'Active browser tab origin does not match allowed secret origins', 403);
const cdpError = () => new RelayError('cdp_unavailable', 'Could not complete the local browser operation', 502);
const fillingTargets = new Set();

function loopbackUrl(input, protocol) {
  // Match the literal authority as URL normalises aliases such as 127.1 and 0x7f000001.
  const authority = typeof input === 'string' && /^(?:http|ws):\/\/(127\.0\.0\.1|\[::1\]|localhost)(?::([0-9]{1,5}))?(?=[/]|$)/i.exec(input);
  if (!authority || /[\s\\?#]/.test(input) || (authority[2] !== undefined && +authority[2] === 0)) throw endpointError();
  let url;
  try { url = new URL(input); } catch { throw endpointError(); }
  if (url.protocol !== protocol || url.hostname !== authority[1].toLowerCase() || url.username || url.password) throw endpointError();
  return url;
}

export const validateLoopbackCdpUrl = (cdpUrl = 'http://127.0.0.1:9222') => loopbackUrl(cdpUrl, 'http:');

async function findListedTarget({ cdpUrl, tabUrlContains, allowedOrigins }, signal) {
  const url = validateLoopbackCdpUrl(cdpUrl);
  if (!Array.isArray(allowedOrigins) || !allowedOrigins.length) throw originError();
  let targets;
  try {
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/json/list`;
    const response = await fetch(url, { signal, redirect: 'error' });
    if (!response.ok) { await response.body?.cancel(); throw cdpError(); }
    targets = await response.json();
  } catch { throw cdpError(); }
  if (!Array.isArray(targets)) throw cdpError();
  const target = targets.find(item => item?.type === 'page' && typeof item.url === 'string' &&
    (tabUrlContains === undefined || item.url.includes(tabUrlContains)) && originMatchesAllowed(item.url, allowedOrigins));
  if (!target) throw originError();
  loopbackUrl(target.webSocketDebuggerUrl, 'ws:');
  return target;
}

function waitFor(socket, event, signal, accept = () => true) {
  return new Promise((resolve, reject) => {
    const fail = () => { cleanup(); reject(signal.reason instanceof RelayError ? signal.reason : cdpError()); };
    const receive = message => {
      let result;
      try { result = accept(message); } catch { fail(); return; }
      if (result === false) return;
      cleanup(); resolve(result);
    };
    const cleanup = () => {
      socket.removeEventListener(event, receive);
      socket.removeEventListener('error', fail);
      socket.removeEventListener('close', fail);
      signal.removeEventListener('abort', fail);
    };
    if (signal.aborted) { fail(); return; }
    socket.addEventListener(event, receive);
    socket.addEventListener('error', fail);
    socket.addEventListener('close', fail);
    signal.addEventListener('abort', fail, { once: true });
  });
}

async function withTarget(target, deadline, use) {
  if (deadline.aborted) throw cdpError();
  const endpoint = loopbackUrl(target.webSocketDebuggerUrl, 'ws:');
  const navigation = new AbortController();
  const signal = AbortSignal.any([deadline, navigation.signal]);
  const socket = new WebSocket(endpoint);
  const contexts = new Map();
  let topFrame, boundContext, sequence = 0;
  const observe = ({ data }) => {
    let event;
    try { event = JSON.parse(data); } catch { return; }
    const { method, params } = event;
    if (method === 'Target.detachedFromTarget' || method === 'Inspector.detached' ||
        method === 'Page.frameNavigated' && !params?.frame?.parentId ||
        method === 'Page.navigatedWithinDocument' && (!topFrame || params?.frameId === topFrame) ||
        method === 'Page.frameDetached' && topFrame && params?.frameId === topFrame) navigation.abort(originError());
    if (method === 'Runtime.executionContextCreated' && params?.context?.name === 'herdr-relay-secrets') {
      const { id, uniqueId, auxData } = params.context;
      contexts.set(id, { uniqueId, frameId: auxData?.frameId });
    }
    if (method === 'Runtime.executionContextDestroyed') {
      if (boundContext && (params?.executionContextId === boundContext.id || params?.executionContextUniqueId === boundContext.uniqueId)) navigation.abort(originError());
      contexts.delete(params?.executionContextId);
    }
    if (method === 'Runtime.executionContextsCleared') {
      if (boundContext) navigation.abort(originError());
      contexts.clear();
    }
  };
  socket.addEventListener('message', observe);
  const assertActive = () => {
    if (navigation.signal.aborted) throw navigation.signal.reason;
    if (deadline.aborted) throw cdpError();
  };
  try {
    await waitFor(socket, 'open', signal);
    const call = async (method, params) => {
      assertActive();
      const id = ++sequence;
      const reply = waitFor(socket, 'message', signal, event => {
        const data = JSON.parse(event.data);
        if (data.id !== id) return false;
        if (data.error || !data.result) throw cdpError();
        return data.result;
      });
      try { socket.send(JSON.stringify({ id, method, params })); }
      catch { void reply.catch(() => {}); throw cdpError(); }
      return reply;
    };
    await call('Page.enable');
    const { frameTree } = await call('Page.getFrameTree');
    const frame = frameTree?.frame;
    if (!frame?.id || !frame.loaderId || typeof frame.url !== 'string') throw cdpError();
    topFrame = frame.id;
    const url = frame.url + (frame.urlFragment ?? '');
    const bindContext = id => {
      const context = contexts.get(id);
      if (!context?.uniqueId || context.frameId !== frame.id) throw originError();
      boundContext = { id, uniqueId: context.uniqueId };
      return context.uniqueId;
    };
    return await use({ url, frame, call, bindContext, assertActive });
  } catch (error) {
    if (error instanceof RelayError) throw error;
    throw cdpError();
  } finally {
    socket.removeEventListener('message', observe);
    socket.close();
  }
}

export async function findCdpTarget(options, timeoutMs = 10_000) {
  const signal = AbortSignal.timeout(timeoutMs);
  const target = await findListedTarget(options, signal);
  return withTarget(target, signal, ({ url, frame, assertActive }) => {
    assertActive();
    if (!originMatchesAllowed(url, options.allowedOrigins) || options.tabUrlContains !== undefined && !url.includes(options.tabUrlContains)) throw originError();
    return { webSocketDebuggerUrl: target.webSocketDebuggerUrl, url, frameId: frame.id, loaderId: frame.loaderId };
  });
}

// Chrome runs this synchronously in an isolated world of the pinned top frame.
// Do not interpolate credentials (or any caller input) into this declaration.
function fillElement(expectedOrigin, selector, value, clear, submit) {
  const current = () => window.location.protocol === 'https:' && window.location.origin === expectedOrigin;
  if (!current()) return { originMismatch: true };
  let el;
  try { el = document.querySelector(selector); } catch { return { ok: false }; }
  const input = el instanceof HTMLInputElement, textarea = el instanceof HTMLTextAreaElement;
  const editable = input && !['hidden', 'file', 'button', 'submit', 'reset', 'image', 'checkbox', 'radio'].includes(el.type) || textarea || el?.isContentEditable;
  const visible = () => !el.closest('[hidden], [inert]') && el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible';
  const writable = () => el.isConnected && !el.matches(':disabled, [readonly], [aria-disabled="true"]') && visible();
  if (!editable || !writable()) return { ok: false };
  el.focus();
  // Focus can synchronously trigger handlers that replace or disable the element.
  if (!current()) return { originMismatch: true };
  if (!writable() || document.activeElement !== el) return { ok: false };
  const control = input || textarea;
  const next = (clear ? '' : control ? el.value : el.textContent) + value;
  if (control) {
    const prototype = input ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(el, next);
  } else el.textContent = next;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  if (submit && current() && el.isConnected && document.activeElement === el) {
    const init = { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true };
    const accepted = el.dispatchEvent(new KeyboardEvent('keydown', init));
    if (current() && el.isConnected && document.activeElement === el) {
      el.dispatchEvent(new KeyboardEvent('keyup', init));
      if (accepted && current() && el.isConnected && document.activeElement === el && el.form) HTMLFormElement.prototype.requestSubmit.call(el.form);
    }
  }
  return { ok: true, origin: window.location.origin, tag: el.tagName };
}

export async function cdpBrowserFill({ cdpUrl, tabUrlContains, selector, value, field, allowedOrigins, clear = true,
  submit = false, timeoutMs = 10_000, target, expectedOrigin, assertReceiver = () => {} }) {
  validateLoopbackCdpUrl(cdpUrl);
  requireValue(typeof selector === 'string' && selector.trim() && selector.length <= 512 && typeof value === 'string',
    'invalid_request', 'A valid browser selector and secret field are required');
  const signal = AbortSignal.timeout(timeoutMs);
  target ??= await findCdpTarget({ cdpUrl, tabUrlContains, allowedOrigins }, timeoutMs);
  if (!originMatchesAllowed(target.url, allowedOrigins)) throw originError();
  expectedOrigin ??= new URL(target.url).origin;
  if (new URL(target.url).origin !== expectedOrigin) throw originError();
  const listener = loopbackUrl(target.webSocketDebuggerUrl, 'ws:').port || '80';
  requireValue(!fillingTargets.has(listener) && fillingTargets.size < 8, 'resource_busy', 'Local browser fill is already in progress', 409);
  fillingTargets.add(listener);
  try {
    return await withTarget(target, signal, async ({ url, frame, call, bindContext, assertActive }) => {
      if (!originMatchesAllowed(url, allowedOrigins) || new URL(url).origin !== expectedOrigin || url !== target.url ||
          target.frameId && frame.id !== target.frameId || target.loaderId && frame.loaderId !== target.loaderId) throw originError();
      await call('Runtime.enable');
      const { executionContextId } = await call('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'herdr-relay-secrets' });
      const uniqueContextId = bindContext(executionContextId);
      assertActive();
      assertReceiver();
      const reply = await call('Runtime.callFunctionOn', { uniqueContextId, functionDeclaration: fillElement.toString(),
        arguments: [expectedOrigin, selector, value, clear, submit].map(value => ({ value })), returnByValue: true });
      assertActive();
      const result = reply.result?.value;
      if (result?.originMismatch || result?.ok && result.origin !== expectedOrigin) throw originError();
      if (reply.exceptionDetails) throw cdpError();
      requireValue(result?.ok === true, 'invalid_request', 'Browser selector did not match a focused editable element');
      return { filled: true, origin: expectedOrigin, field };
    });
  } finally { fillingTargets.delete(listener); }
}
