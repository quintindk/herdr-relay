// Wire format shared with the heddle OpenCode plugin (dev.heddle.agent.v1).
export const CONTENT_KEY = 'dev.heddle.agent.v1';
export const SCHEMA_VERSION = 1;
export const APPROVAL_REACTIONS = Object.freeze({ '✅': 'approve', '❌': 'deny', '♾️': 'always' });
// Matrix's entire PDU is limited to 65,536 bytes. Leave room for the other fields.
export const DEFAULT_MAX_CONTENT_BYTES = 56_000;

export function mimeFor(tool, body) {
  if (['edit', 'patch', 'multiedit'].includes(tool) && /^(---|\+\+\+|@@)/m.test(body)) return 'text/x-diff';
  if (/^[{\[]/.test(body.trimStart())) {
    try {
      JSON.parse(body);
      return 'application/json';
    } catch { /* A leading bracket does not make valid JSON. */ }
  }
  return tool === 'webfetch' ? 'text/markdown' : 'text/plain';
}

export function truncate(body, limit = 64_000) {
  return body.length <= limit ? { body, truncated: false } : { body: body.slice(0, limit), truncated: true };
}

export function previewOf(input) {
  if (typeof input !== 'object' || input === null) return undefined;
  for (const key of ['command', 'filePath', 'path', 'pattern', 'url', 'query']) {
    if (typeof input[key] === 'string' && input[key].length > 0) return input[key];
  }
  const json = JSON.stringify(input);
  if (!json || json === '{}') return undefined;
  return prefix(json, 120, '…');
}

function prefix(text, units, marker = '') {
  if (units >= text.length) return text;
  const last = text.charCodeAt(units - 1);
  const next = text.charCodeAt(units);
  const splitsPair = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
  return text.slice(0, splitsPair ? units - 1 : units) + marker;
}

const envelopeTextFields = [
  ['tool', ['preview']],
  ['approval', ['command', 'cwd']],
  ['notice', ['text']],
];

function clipFields(object, keys, units) {
  let clipped = object;
  for (const key of keys) {
    const text = object[key];
    if (typeof text !== 'string' || text.length <= units) continue;
    if (clipped === object) clipped = { ...object };
    clipped[key] = prefix(text, units, '…');
  }
  return clipped;
}

// JSON escapes and duplicated edit content make character counts insufficient.
// Rebuild each candidate so the size check sees exactly what the client sends.
function budgetContent(build, body, event, maxBytes) {
  const fits = content => Buffer.byteLength(JSON.stringify(content), 'utf8') <= maxBytes;
  let content = build(body, event);
  if (fits(content)) return content;

  function fitPrefix(length, candidate) {
    let best = candidate(0);
    if (!fits(best)) return best;
    let low = 1, high = length;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const attempt = candidate(mid);
      if (fits(attempt)) {
        best = attempt;
        low = mid + 1;
      } else high = mid - 1;
    }
    return best;
  }

  const tool = event.tool;
  if (typeof tool?.body === 'string' && tool.body.length) {
    content = fitPrefix(tool.body.length, units => build(body, {
      ...event, tool: { ...tool, body: prefix(tool.body, units), truncated: true },
    }));
    if (fits(content)) return content;
    event = content[CONTENT_KEY];
  }
  if (event.tool?.args !== undefined) {
    event = { ...event, tool: { ...event.tool, args: { truncated: true } } };
    content = build(body, event);
    if (fits(content)) return content;
  }
  // Spend the remaining budget on all visible strings together. A long command
  // appears in both the structured envelope and the fallback, and in both copies
  // on an edit. Clipping one copy at a time can discard it entirely from the card.
  const visible = [body, event.text, ...envelopeTextFields.flatMap(([key, fields]) => fields.map(field => event[key]?.[field]))];
  const maxUnits = Math.max(...visible.map(value => typeof value === 'string' ? value.length : 0));
  content = fitPrefix(maxUnits, units => {
    const clipped = { ...clipFields(event, ['text'], units) };
    for (const [key, fields] of envelopeTextFields) {
      if (event[key]) clipped[key] = clipFields(event[key], fields, units);
    }
    return build(prefix(body, units, '…'), clipped);
  });
  if (fits(content)) return content;
  // Never send an oversized event if even the non-display metadata does not fit.
  throw new RangeError('Matrix message content exceeds its byte budget after truncation');
}

export function buildMessageContent(threadRoot, body, event, maxBytes = DEFAULT_MAX_CONTENT_BYTES) {
  return budgetContent((body, event) => ({
    msgtype: 'm.notice',
    body,
    ...(threadRoot ? { 'm.relates_to': {
      rel_type: 'm.thread',
      event_id: threadRoot,
      is_falling_back: true,
      'm.in_reply_to': { event_id: threadRoot },
    } } : {}),
    [CONTENT_KEY]: event,
  }), body, event, maxBytes);
}

export function buildEditContent(targetEventId, body, event, maxBytes = DEFAULT_MAX_CONTENT_BYTES) {
  return budgetContent((body, event) => ({
    msgtype: 'm.notice',
    body: `* ${body}`,
    'm.new_content': { msgtype: 'm.notice', body, [CONTENT_KEY]: event },
    'm.relates_to': { rel_type: 'm.replace', event_id: targetEventId },
    [CONTENT_KEY]: event,
  }), body, event, maxBytes);
}
