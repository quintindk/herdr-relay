import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { clipText } from './matrix-protocol.mjs';
import { buildStyleSystemPrompt, resolveVoicePersona } from './matrix-voice-personas.mjs';

const MAX_STYLE_INPUT_CHARS = 256_000;
const MAX_JSON_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_AUDIO_RESPONSE_BYTES = 50 * 1024 * 1024;
const MAX_TTS_WAITERS = 32;
const DEFAULT_MAX_TTS_CHARS = 4000;

const MIME_TO_EXT = Object.freeze({
  'audio/ogg': '.ogg',
  'audio/opus': '.opus',
  'audio/mp4': '.m4a',
  'audio/m4a': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/wave': '.wav',
  'audio/vnd.wave': '.wav',
  'audio/webm': '.webm',
  'audio/flac': '.flac',
  'audio/x-flac': '.flac',
  'audio/aac': '.aac',
  'audio/x-aac': '.aac',
  'audio/3gpp': '.3gp',
});

const FORMAT_TO_MIME = Object.freeze({
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
});

const AUDIO_EXTENSIONS = new Set(['.ogg', '.oga', '.opus', '.m4a', '.mp4', '.mp3', '.wav', '.webm', '.flac', '.aac', '.3gp']);

const LEADING_MODIFIERS =
  'deep|long|heavy|soft|quiet|brief|nervous|loud|awkward|dramatic|tired|weary|slight|audible|' +
  'short|big|small|dry|light|gentle|faint|sharp|quick|slow|little';

const TRAILING_MODIFIERS =
  'quietly|softly|loudly|nervously|wearily|heavily|awkwardly|dramatically|briefly|' +
  'deeply|lightly|gently|faintly|sharply|quickly|slowly|slightly|audibly';

const ACTION_TERMS =
  'sighs?|sighing|burps?|burping|belch(?:es|ing)?|laughs?|laughing|laughter|chuckles?|chuckling|' +
  'giggles?|giggling|coughs?|coughing|groans?|groaning|snickers?|snickering|snorts?|snorting|' +
  'yawns?|yawning|gasps?|gasping|sobs?|sobbing|sniffs?|sniffing|sniffling|' +
  'pauses|pausing|(?:brief|long|awkward|dramatic|short|quiet|slight)\\s+pause|' +
  'beat|silence|clears?\\s+throat|throat\\s+clear(?:ing)?|hiccups?|hiccupping|hics?|ahem|' +
  'hmph|hmpf|pfft|u+r+p+s?|b+u+r+p+s?|whispers?|whispering|mutters?|muttering|shrugs?|shrugging|' +
  'winks?|winking|smiles?|smiling|grins?|grinning|nods?|nodding|applause|claps?|clapping|' +
  'cheers?|cheering|hums?|humming|scoffs?|scoffing|tuts?|tutting|grumbles?|grumbling|' +
  'mumbles?|mumbling|wheezes?|wheezing|gulps?|gulping|sips?|sipping|shakes?\\s+head';

const ACTION_EXPR = `(?:(?:${LEADING_MODIFIERS})\\s+){0,2}(?:${ACTION_TERMS})(?:\\s+(?:${TRAILING_MODIFIERS})){0,1}`;
const ACTION_PAREN_RE = new RegExp(`\\(\\s*${ACTION_EXPR}\\s*[!?.,]*\\s*\\)`, 'gi');
const ACTION_ASTERISK_RE = new RegExp(`(?<!\\*)\\*\\s*${ACTION_EXPR}\\s*[!?.,]*\\s*\\*(?!\\*)`, 'gi');

function makeError(code, message, { status, retryable = false } = {}) {
  const error = new Error(message);
  error.code = code;
  if (status !== undefined) error.status = status;
  error.retryable = retryable;
  return error;
}

function isSecureOrLoopback(url) {
  return url.protocol === 'https:' ||
    url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname.toLowerCase());
}

function endpointUrl(baseUrl, v1Path) {
  const url = new URL(baseUrl);
  const basePath = url.pathname.replace(/\/+$/, '').replace(/\/v1$/i, '');
  url.pathname = `${basePath}${v1Path}`;
  return url;
}

function cloudflareHeaders(access, url, label) {
  if (!access) return {};
  if (!isSecureOrLoopback(url)) {
    throw makeError('voice_insecure_credentials', `${label} Cloudflare Access credentials require HTTPS or loopback`, { retryable: false });
  }
  return { 'CF-Access-Client-Id': access.clientId, 'CF-Access-Client-Secret': access.clientSecret };
}

function bearerHeaders(apiKey, url, label) {
  if (!apiKey) return {};
  if (!isSecureOrLoopback(url)) {
    throw makeError('voice_insecure_credentials', `${label} bearer API key requires HTTPS or loopback`, { retryable: false });
  }
  return { Authorization: `Bearer ${apiKey}` };
}

function hasValidAudioMagic(buffer, format) {
  switch (format) {
    case 'ogg':
      return buffer.length >= 4 && buffer.subarray(0, 4).equals(Buffer.from('OggS'));
    case 'wav':
      return buffer.length >= 12 &&
        buffer.subarray(0, 4).equals(Buffer.from('RIFF')) &&
        buffer.subarray(8, 12).equals(Buffer.from('WAVE'));
    case 'flac':
      return buffer.length >= 4 && buffer.subarray(0, 4).equals(Buffer.from('fLaC'));
    case 'mp3':
      return (buffer.length >= 3 && buffer.subarray(0, 3).equals(Buffer.from('ID3'))) ||
        (buffer.length >= 2 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0);
    default:
      return false;
  }
}

function combineSignals(primary, secondary) {
  if (primary && secondary) return AbortSignal.any([primary, secondary]);
  return primary ?? secondary ?? null;
}

function candidateAudioName(raw) {
  if (typeof raw !== 'string') return null;
  const base = raw.split(/[\\/]/).pop()?.trim() ?? '';
  if (!base) return null;
  const extMatch = /(\.[a-z0-9]{1,8})$/i.exec(base);
  if (!extMatch) return null;
  const ext = extMatch[1].toLowerCase();
  if (!AUDIO_EXTENSIONS.has(ext)) return null;
  const stem = base.slice(0, -ext.length)
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 64) || 'audio';
  return `${stem}${ext}`;
}

export function audioFilenameFor(contentType, filename, body) {
  const fromFilename = candidateAudioName(filename);
  if (fromFilename) return fromFilename;
  const fromBody = candidateAudioName(body);
  if (fromBody) return fromBody;
  if (typeof contentType === 'string') {
    const mime = contentType.split(';')[0].trim().toLowerCase();
    const ext = MIME_TO_EXT[mime];
    if (ext) return `audio${ext}`;
  }
  return 'audio.ogg';
}

function stripFencedCodeBlocks(text) {
  const kept = [];
  let fenceChar = null;
  let fenceLen = 0;
  for (const line of text.split('\n')) {
    if (fenceChar) {
      const close = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    const open = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (open && !(open[1][0] === '`' ? open[2].includes('`') : open[2].includes(open[1]))) {
      fenceChar = open[1][0];
      fenceLen = open[1].length;
      continue;
    }
    kept.push(line);
  }
  return kept.join('\n');
}

export function sanitiseSpokenText(text, maxChars = DEFAULT_MAX_TTS_CHARS) {
  if (typeof text !== 'string' || !text.trim()) return '';
  const limit = Number.isSafeInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_MAX_TTS_CHARS;
  let value = text.replace(/\r\n?/g, '\n');

  // Strip reasoning blocks (complete and unclosed trailing blocks).
  value = value
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, ' ')
    .replace(/<think\b[^>]*>[\s\S]*$/gi, ' ')
    .replace(/<\/think>/gi, ' ');

  // Strip fenced code blocks (multiline blocks including empty/unclosed, plus inline triple fences).
  value = stripFencedCodeBlocks(value)
    .replace(/```[^\n`]*```/g, ' ')
    .replace(/~~~[^\n~]*~~~/g, ' ');

  // Convert Markdown images and links to their spoken labels before stripping URLs and brackets.
  value = value
    .replace(/!\[([^\]]*)\]\([^)\n]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\((?:[^()\n]|\([^()\n]*\))+\)/g, '$1');

  // Remove inline code backticks while retaining readable identifiers.
  value = value
    .replace(/`+([^`\n]*)`+/g, '$1')
    .replace(/`/g, '');

  // Strip raw URLs.
  value = value
    .replace(/\b(?:https?|mxc):\/\/[^\s<>()]+/gi, ' ')
    .replace(/\bwww\.[^\s<>()]+/gi, ' ');

  // Strip HTML and angle-bracket stage tags (for example <laugh/>, <sigh>, <b>).
  value = value
    .replace(/<[^\s<>][^<>\n]{0,120}>/g, ' ')
    .replace(/[<>]/g, ' ');

  // Strip Markdown block syntax: headings, horizontal rules, blockquotes, list bullets, table borders and pipes.
  value = value
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/gm, ' ')
    .replace(/^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-{3,}:?[ \t]*\|?[ \t]*$/gm, ' ')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gm, '')
    .replace(/\|/g, ' ');

  // Unwrap Markdown bold/strikethrough before stripping single-asterisk stage directions.
  value = value
    .replace(/\*{2,3}([^*\n]+?)\*{2,3}/g, '$1')
    .replace(/~~([^~\n]+?)~~/g, '$1');

  // Strip ZONOS3-unsafe stage directions (*action*, [...], and short parenthetical action cues),
  // then unwrap remaining single-asterisk Markdown emphasis so ordinary italicised words are kept.
  value = value
    .replace(ACTION_ASTERISK_RE, ' ')
    .replace(/(?<!\*)\*(?!\s)([^*\n]+?)(?<!\s)\*(?!\*)/g, '$1')
    .replace(/\[[^\]\n]{0,80}\]/g, ' ')
    .replace(ACTION_PAREN_RE, ' ');

  // Unwrap underscore emphasis, turn remaining underscores into spaces, and strip stray formatting delimiters.
  value = value
    .replace(/(^|[^\p{L}\p{N}])_+([^\n_]+?)_+(?=[^\p{L}\p{N}]|$)/gu, '$1$2')
    .replace(/_/g, ' ')
    .replace(/[*~[\]]/g, '');

  // Strip Unicode Private Use Area codepoints (cause HTTP 400 in ZONOS3-Mini), emoji, and control characters.
  value = value
    .replace(/[\uE000-\uF8FF\u{F0000}-\u{10FFFF}]/gu, '')
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{1F1E6}-\u{1F1FF}\uFE0E\uFE0F\u200D\u20E3]/gu, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\u200B-\u200F\uFEFF]/g, '');

  // Collapse empty parens left by stripped URLs/tags, normalise whitespace and punctuation spacing.
  value = value
    .replace(/\(\s*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/^[,;:]+\s*/, '')
    .trim();

  if (value.length <= limit) return value;

  const prefix = clipText(value, limit);
  const probe = value.slice(0, prefix.length + 1);
  let sentenceEnd = -1;
  for (const match of probe.matchAll(/[.!?…](?=\s|$)/g)) {
    const end = match.index + 1;
    if (end <= prefix.length) sentenceEnd = end;
  }
  if (sentenceEnd >= Math.floor(limit * 0.4)) return value.slice(0, sentenceEnd).trim();

  const space = probe.lastIndexOf(' ');
  if (space > 0) {
    const trimmed = value.slice(0, space).replace(/[,;:\-]+$/, '').trim();
    if (trimmed.length > 0) return trimmed;
  }
  return prefix.trim();
}

class Semaphore {
  #max;
  #maxQueue;
  #active = 0;
  #queue = [];

  constructor(max, maxQueue = MAX_TTS_WAITERS) {
    this.#max = max;
    this.#maxQueue = maxQueue;
  }

  acquire(signal) {
    if (signal?.aborted) return Promise.reject(makeError('voice_aborted', 'Voice synthesis aborted', { retryable: false }));
    if (this.#active < this.#max) {
      this.#active++;
      return Promise.resolve(this.#releaser());
    }
    if (this.#queue.length >= this.#maxQueue) {
      return Promise.reject(makeError('voice_queue_full', 'Voice synthesis queue is full', { retryable: true }));
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, onAbort: null };
      if (signal) {
        waiter.onAbort = () => {
          const index = this.#queue.indexOf(waiter);
          if (index !== -1) this.#queue.splice(index, 1);
          reject(makeError('voice_aborted', 'Voice synthesis aborted', { retryable: false }));
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.#queue.push(waiter);
    });
  }

  #releaser() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#release();
    };
  }

  #release() {
    while (this.#queue.length > 0) {
      const next = this.#queue.shift();
      if (next.onAbort) next.signal?.removeEventListener('abort', next.onAbort);
      if (next.signal?.aborted) continue;
      next.resolve(this.#releaser());
      return;
    }
    this.#active--;
  }
}

function voiceHttpRequest({
  url,
  method = 'POST',
  headers = {},
  body,
  connectTimeoutMs = 15_000,
  timeoutMs = 300_000,
  maxResponseBytes = MAX_JSON_RESPONSE_BYTES,
  signal,
  label = 'Voice service',
  requestImpl,
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeError('voice_aborted', `${label} request aborted`, { retryable: false }));
      return;
    }
    let settled = false;
    let connectTimer = null;
    let readTimer = null;
    let req = null;
    let res = null;

    const cleanup = () => {
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
      if (readTimer) { clearTimeout(readTimer); readTimer = null; }
      signal?.removeEventListener('abort', onAbort);
    };
    const fail = error => {
      if (settled) return;
      settled = true;
      cleanup();
      res?.destroy();
      req?.destroy();
      reject(error);
    };
    const succeed = value => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const onAbort = () => fail(makeError('voice_aborted', `${label} request aborted`, { retryable: false }));
    const startReadTimer = () => {
      if (settled || readTimer) return;
      readTimer = setTimeout(() => {
        fail(makeError('voice_timeout', `${label} request timed out`, { retryable: true }));
      }, timeoutMs);
      readTimer.unref();
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    const transport = requestImpl ?? (url.protocol === 'https:' ? httpsRequest : httpRequest);
    const requestHeaders = {
      ...headers,
      ...(body ? { 'Content-Length': String(body.length) } : {}),
    };

    try {
      req = transport({
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method,
        agent: false,
        headers: requestHeaders,
      }, response => {
        startReadTimer();
        res = response;
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          fail(makeError('voice_redirect', `${label} returned an unexpected redirect`, { status, retryable: false }));
          return;
        }
        if (status !== 200) {
          res.resume();
          const retryable = status === 408 || status === 429 || (status >= 500 && status !== 503);
          fail(makeError('voice_http_error', `${label} returned HTTP ${status}`, { status, retryable }));
          return;
        }
        const lengthHeader = res.headers['content-length'];
        if (typeof lengthHeader === 'string' && /^\d+$/.test(lengthHeader.trim()) && Number(lengthHeader.trim()) > maxResponseBytes) {
          fail(makeError('voice_response_too_large', `${label} response exceeds maximum size`, { status, retryable: false }));
          return;
        }
        const chunks = [];
        let bytes = 0;
        res.on('data', chunk => {
          if (settled) return;
          bytes += chunk.length;
          if (bytes > maxResponseBytes) {
            fail(makeError('voice_response_too_large', `${label} response exceeds maximum size`, { status, retryable: false }));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', () => fail(makeError('voice_transport_error', `${label} request failed`, { retryable: true })));
        res.on('end', () => {
          if (!res.complete) {
            fail(makeError('voice_transport_error', `${label} response was truncated`, { retryable: true }));
            return;
          }
          succeed({ status, headers: res.headers, buffer: Buffer.concat(chunks, bytes) });
        });
        res.on('close', () => {
          if (!settled && !res.complete) {
            fail(makeError('voice_transport_error', `${label} connection closed prematurely`, { retryable: true }));
          }
        });
      });

      req.once('socket', socket => {
        if (settled) return;
        if (!socket.connecting) {
          startReadTimer();
          return;
        }
        connectTimer = setTimeout(() => {
          fail(makeError('voice_connect_timeout', `${label} connection timed out`, { retryable: true }));
        }, connectTimeoutMs);
        connectTimer.unref();
        const clearConnect = () => {
          if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
        };
        socket.once('connect', () => {
          clearConnect();
          startReadTimer();
        });
        socket.once('error', clearConnect);
        socket.once('close', clearConnect);
      });

      req.on('error', () => fail(makeError('voice_transport_error', `${label} request failed`, { retryable: true })));
      if (body) req.end(body);
      else req.end();
    } catch {
      fail(makeError('voice_transport_error', `${label} request failed`, { retryable: true }));
    }
  });
}

function buildMultipartBody({ buffer, filename, contentType, model, language, keywords }) {
  const boundary = `----herdr-relay-${randomBytes(16).toString('hex')}`;
  const partType = typeof contentType === 'string' && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(contentType.split(';')[0].trim())
    ? contentType.split(';')[0].trim().toLowerCase()
    : 'application/octet-stream';
  const parts = [];
  const pushField = (name, value) => {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      'utf8',
    ));
  };
  parts.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${partType}\r\n\r\n`,
    'utf8',
  ));
  parts.push(buffer);
  parts.push(Buffer.from('\r\n', 'utf8'));
  if (model) pushField('model', model);
  if (language) pushField('language', language);
  if (keywords?.length) pushField('keywords', JSON.stringify(keywords));
  pushField('response_format', 'json');
  parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return { boundary, body: Buffer.concat(parts) };
}

function parseJsonResponse(response, label) {
  const mime = String(response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (mime !== 'application/json' && !mime.endsWith('+json')) {
    throw makeError('voice_invalid_response', `${label} returned a non-JSON response`, { status: response.status, retryable: false });
  }
  let data;
  try { data = JSON.parse(response.buffer.toString('utf8')); }
  catch {
    throw makeError('voice_invalid_response', `${label} returned invalid JSON`, { status: response.status, retryable: false });
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw makeError('voice_invalid_response', `${label} returned an invalid JSON payload`, { status: response.status, retryable: false });
  }
  return data;
}

export class MatrixVoice {
  #config;
  #signal;
  #requestImpl;
  #semaphore;

  constructor(config = {}, { signal, requestImpl } = {}) {
    const maxConcurrency = Number.isSafeInteger(config.maxConcurrency)
      ? Math.min(4, Math.max(1, config.maxConcurrency))
      : 2;
    this.#config = {
      baseUrl: config.baseUrl ?? 'http://127.0.0.1:8795',
      sttModel: config.sttModel === undefined ? 'bark-3.0-pro' : config.sttModel,
      sttLanguage: config.sttLanguage === undefined ? 'en' : config.sttLanguage,
      sttKeywords: Array.isArray(config.sttKeywords) ? [...config.sttKeywords] : [],
      ttsFormat: config.ttsFormat ?? 'ogg',
      maxInputBytes: config.maxInputBytes ?? 25 * 1024 * 1024,
      maxTtsChars: config.maxTtsChars ?? DEFAULT_MAX_TTS_CHARS,
      maxConcurrency,
      connectTimeoutMs: config.connectTimeoutMs ?? 15_000,
      timeoutMs: config.timeoutMs ?? 300_000,
      cloudflareAccess: config.cloudflareAccess ?? null,
      style: {
        baseUrl: config.style?.baseUrl ?? 'http://127.0.0.1:1234/v1',
        model: config.style?.model ?? 'qwen4-35b-a3b-uncensored',
        apiKey: config.style?.apiKey ?? null,
        timeoutMs: config.style?.timeoutMs ?? 300_000,
        reasoningEffort: config.style?.reasoningEffort === undefined ? 'medium' : config.style.reasoningEffort,
        maxTokens: config.style?.maxTokens ?? null,
        cloudflareAccess: config.style?.cloudflareAccess !== undefined
          ? config.style.cloudflareAccess
          : (config.cloudflareAccess ?? null),
        defaultPrompt: config.style?.defaultPrompt ?? null,
        personas: config.style?.personas ?? {},
      },
    };
    this.#signal = signal ?? null;
    this.#requestImpl = requestImpl;
    this.#semaphore = new Semaphore(maxConcurrency, MAX_TTS_WAITERS);
  }

  async transcribe({ buffer, contentType, filename, signal } = {}) {
    if (!(buffer instanceof Uint8Array) || buffer.byteLength === 0) {
      throw makeError('voice_invalid_input', 'Audio buffer must be non-empty binary data', { retryable: false });
    }
    const audio = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    if (audio.length > this.#config.maxInputBytes) {
      throw makeError('media_too_large', 'Audio input exceeds maximum size', { retryable: false });
    }
    const url = endpointUrl(this.#config.baseUrl, '/v1/audio/transcriptions');
    const safeName = audioFilenameFor(contentType, filename);
    const { boundary, body } = buildMultipartBody({
      buffer: audio,
      filename: safeName,
      contentType,
      model: this.#config.sttModel,
      language: this.#config.sttLanguage,
      keywords: this.#config.sttKeywords,
    });
    const response = await voiceHttpRequest({
      url,
      method: 'POST',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        Accept: 'application/json',
        ...cloudflareHeaders(this.#config.cloudflareAccess, url, 'Vox STT'),
      },
      body,
      connectTimeoutMs: this.#config.connectTimeoutMs,
      timeoutMs: this.#config.timeoutMs,
      maxResponseBytes: MAX_JSON_RESPONSE_BYTES,
      signal: combineSignals(this.#signal, signal),
      label: 'Vox STT',
      requestImpl: this.#requestImpl,
    });
    const data = parseJsonResponse(response, 'Vox STT');
    if (typeof data.text !== 'string') {
      throw makeError('voice_invalid_response', 'Vox STT response missing text', { status: response.status, retryable: false });
    }
    return {
      text: data.text.trim(),
      language: typeof data.language === 'string' ? data.language : null,
      durationSec: typeof data.duration_s === 'number' && Number.isFinite(data.duration_s) ? data.duration_s : null,
    };
  }

  async summariseForSpeech({ text, agentUsername, agentName, signal } = {}) {
    const combined = combineSignals(this.#signal, signal);
    if (combined?.aborted) {
      throw makeError('voice_aborted', 'Voice style LLM request aborted', { retryable: false });
    }
    if (typeof text !== 'string' || !text.trim()) return { text: '', fallback: true };
    const fallback = () => ({ text: sanitiseSpokenText(text, this.#config.maxTtsChars), fallback: true });
    try {
      const url = endpointUrl(this.#config.style.baseUrl, '/v1/chat/completions');
      const persona = resolveVoicePersona(agentUsername, this.#config.style);
      const system = buildStyleSystemPrompt({
        persona,
        agentName: agentName ?? agentUsername,
      });
      const payload = Buffer.from(JSON.stringify({
        model: this.#config.style.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: clipText(text, MAX_STYLE_INPUT_CHARS) },
        ],
        temperature: 0.7,
        ...(this.#config.style.maxTokens !== null ? { max_tokens: this.#config.style.maxTokens } : {}),
        ...(this.#config.style.reasoningEffort !== null ? { reasoning_effort: this.#config.style.reasoningEffort } : {}),
      }), 'utf8');
      const response = await voiceHttpRequest({
        url,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...bearerHeaders(this.#config.style.apiKey, url, 'Voice style LLM'),
          ...cloudflareHeaders(this.#config.style.cloudflareAccess, url, 'Voice style LLM'),
        },
        body: payload,
        connectTimeoutMs: Math.min(this.#config.connectTimeoutMs, this.#config.style.timeoutMs),
        timeoutMs: this.#config.style.timeoutMs,
        maxResponseBytes: MAX_JSON_RESPONSE_BYTES,
        signal: combined,
        label: 'Voice style LLM',
        requestImpl: this.#requestImpl,
      });
      const data = parseJsonResponse(response, 'Voice style LLM');
      const raw = data?.choices?.[0]?.message?.content;
      if (typeof raw !== 'string') return fallback();
      const cleaned = sanitiseSpokenText(raw, this.#config.maxTtsChars);
      return cleaned ? { text: cleaned, fallback: false } : fallback();
    } catch (error) {
      if (error?.code === 'voice_insecure_credentials') throw error;
      if (error?.code === 'voice_aborted' || combined?.aborted) {
        throw error?.code === 'voice_aborted'
          ? error
          : makeError('voice_aborted', 'Voice style LLM request aborted', { retryable: false });
      }
      return fallback();
    }
  }

  async synthesise({ text, voice, signal } = {}) {
    const spoken = sanitiseSpokenText(text, this.#config.maxTtsChars);
    if (!spoken) {
      throw makeError('voice_invalid_input', 'Spoken text must be a non-empty string', { retryable: false });
    }
    const combined = combineSignals(this.#signal, signal);
    const release = await this.#semaphore.acquire(combined);
    try {
      const url = endpointUrl(this.#config.baseUrl, '/v1/audio/speech');
      const selectedVoice = typeof voice === 'string' && voice.trim() ? voice.trim() : 'default';
      // Omit `model` and `emotion` so vox resolves engine, cloning clip, speed and emotion from voices.yaml.
      const payload = Buffer.from(JSON.stringify({
        input: spoken,
        voice: selectedVoice,
        response_format: this.#config.ttsFormat,
      }), 'utf8');
      const response = await voiceHttpRequest({
        url,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'audio/*, application/octet-stream',
          ...cloudflareHeaders(this.#config.cloudflareAccess, url, 'Vox TTS'),
        },
        body: payload,
        connectTimeoutMs: this.#config.connectTimeoutMs,
        timeoutMs: this.#config.timeoutMs,
        maxResponseBytes: MAX_AUDIO_RESPONSE_BYTES,
        signal: combined,
        label: 'Vox TTS',
        requestImpl: this.#requestImpl,
      });
      const mime = String(response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      if (!mime.startsWith('audio/') && mime !== 'application/octet-stream') {
        throw makeError('voice_invalid_response', 'Vox TTS returned a non-audio response', { status: response.status, retryable: false });
      }
      if (response.buffer.length === 0) {
        throw makeError('voice_invalid_response', 'Vox TTS returned empty audio', { status: response.status, retryable: false });
      }
      if (mime === 'application/octet-stream' && !hasValidAudioMagic(response.buffer, this.#config.ttsFormat)) {
        throw makeError('voice_invalid_response', 'Vox TTS returned invalid audio payload', { status: response.status, retryable: false });
      }
      const rawDuration = response.headers['x-vox-audio-duration-s'];
      const seconds = typeof rawDuration === 'string' && rawDuration.trim() !== '' ? Number(rawDuration.trim()) : NaN;
      const durationMs = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null;
      const contentType = mime === 'application/octet-stream'
        ? (FORMAT_TO_MIME[this.#config.ttsFormat] ?? 'audio/ogg')
        : mime;
      return { buffer: response.buffer, contentType, durationMs };
    } finally {
      release();
    }
  }
}
