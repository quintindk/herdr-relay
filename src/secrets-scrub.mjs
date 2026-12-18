export function createSecretScrubber(fieldMap) {
  const needles = new Map();
  const add = (value, field) => { if (!needles.has(value)) needles.set(value, field); };
  for (const [field, raw] of Object.entries(fieldMap)) {
    if (typeof raw !== 'string' || !raw.length) continue;
    if (raw.length >= 4 || field === 'TOTP_CODE' || field.endsWith('_TOTP_CODE')) add(raw, field);
    const trimmed = raw.trim();
    if (trimmed !== raw && trimmed.length >= 4) add(trimmed, field);
    if (raw.length < 4) continue;
    try { add(encodeURIComponent(raw), field); } catch { /* No URI form for unpaired surrogates. */ }
    const bytes = Buffer.from(raw, 'utf8');
    add(bytes.toString('utf8'), field);
    add(bytes.toString('base64'), field);
    add(bytes.toString('base64url'), field);
    add(JSON.stringify(raw).slice(1, -1), field);
  }
  const pattern = [...needles.keys()].sort((a, b) => b.length - a.length).map(RegExp.escape).join('|');
  return text => {
    if (!pattern || !text) return text;
    if (pattern.length > 256 * 1024) return '[REDACTED:OUTPUT]';
    try {
      // Check overlapping ranges against the original text, not the replacement markers.
      const regex = new RegExp(pattern, 'g');
      let out = '', end = 0, label, matchedLength = 0;
      for (let match; (match = regex.exec(text)); regex.lastIndex = match.index + 1) {
        const [needle] = match;
        matchedLength += needle.length;
        if (matchedLength > 64 * 1024 * 1024) return '[REDACTED:OUTPUT]';
        if (match.index >= end) {
          if (label !== undefined) out += `[REDACTED:${label}]`;
          out += text.slice(end, match.index);
          label = needles.get(needle);
        }
        const next = match.index + needle.length;
        // Avoid needless overlap scans within a match when no further input remains.
        end = Math.max(end, next);
        if (end === text.length) break;
      }
      return label === undefined ? text : out + `[REDACTED:${label}]` + text.slice(end);
    } catch { return '[REDACTED:OUTPUT]'; }
  };
}

export const scrubSecrets = (text, fieldMap) => createSecretScrubber(fieldMap)(text);

export function scrubExecFileError(error, fieldMap) {
  // Node's message can include argv and stderr. Do not copy any part of it.
  const message = error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'Secret command exceeded the output limit' :
    error?.killed ? 'Secret command exceeded its timeout' : Number.isInteger(error?.code) || error?.signal ?
      'Secret command exited unsuccessfully' : 'Could not start secret command';
  return scrubSecrets(message, fieldMap);
}
