// Render only the Matrix HTML tags and attributes generated here. Input is
// always text, including Markdown code and anything that looks like HTML.
const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const escapeHtml = text => text.replace(/[&<>"]/g, char => entities[char]);
const word = /[\p{L}\p{N}\p{M}_]/u;
const whitespace = /\s/u;
const schemes = new Set(['https:', 'http:', 'mailto:']);
const punctuation = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;

function safeHref(text) {
  if (!text || /[\s\x00-\x1f\x7f]/u.test(text)) return null;
  try { return schemes.has(new URL(text).protocol) ? escapeHtml(text) : null; }
  catch { return null; }
}

function inline(text, links = true) {
  const pairs = new Map(), brackets = [], parens = [], ticks = new Map();
  // Index delimiter runs and bracket pairs once, even for incomplete streams.
  for (const { 0: token, index } of text.matchAll(/`+/g)) {
    const previous = ticks.get(token.length);
    if (previous !== undefined) pairs.set(previous, index);
    ticks.set(token.length, index);
  }
  if (links) for (const { 0: token, index } of text.matchAll(/\\[\s\S]|[[\]()]/g)) {
    if (token === '[' || token === '(') {
      (token === '[' ? brackets : parens).push(index);
    } else if (token === ']' || token === ')') {
      const previous = (token === ']' ? brackets : parens).pop();
      if (previous !== undefined) pairs.set(previous, index);
    }
  }

  const parts = [], open = [];
  const tokens = /\\[\s\S]|`+|\*+|_+|~+|\[|<\/?[a-z][^<>]*>|<!--[^<>]*-->|[&<>"]/gi;
  let consumed = 0;
  let match;
  while ((match = tokens.exec(text))) {
    const { 0: token, index } = match;
    parts.push(escapeHtml(text.slice(consumed, index)));
    consumed = index + token.length;
    const char = token[0], end = pairs.get(index);
    if (char === '\\' && punctuation.test(token[1])) {
      parts.push(escapeHtml(token[1]));
    } else if (char === '`' && end !== undefined) {
      parts.push(`<code>${escapeHtml(text.slice(consumed, end))}</code>`);
      consumed = end + token.length;
    } else if (char === '[' && end !== undefined && text[end + 1] === '(' && pairs.has(end + 1)) {
      const close = pairs.get(end + 1);
      const href = safeHref(text.slice(end + 2, close));
      parts.push(href === null ? escapeHtml(text.slice(index, close + 1)) :
        `<a href="${href}">${inline(text.slice(index + 1, end), false)}</a>`);
      consumed = close + 1;
    } else if (char === '*' || char === '_' || char === '~') {
      const before = text[index - 1] ?? ' ', after = text[consumed] ?? ' ';
      const canOpen = !whitespace.test(after) && (char !== '_' || !word.test(before));
      const canClose = !whitespace.test(before) && (char !== '_' || !word.test(after));
      let remaining = token.length;
      while (canClose && remaining) {
        const slot = open.findLastIndex(item => item.char === char && item.width <= remaining);
        if (slot === -1) break;
        const { width, part, tag } = open[slot];
        open.length = slot;
        parts[part] = `<${tag}>`;
        parts.push(`</${tag}>`);
        remaining -= width;
      }
      while (canOpen && remaining >= (char === '~' ? 2 : 1) && open.length < 32) {
        const width = remaining >= 2 ? 2 : 1;
        const tag = char === '~' ? 'del' : width === 2 ? 'strong' : 'em';
        open.push({ char, width, tag, part: parts.length });
        parts.push(char.repeat(width));
        remaining -= width;
      }
      if (remaining) parts.push(char.repeat(remaining));
    } else {
      parts.push(escapeHtml(token));
    }
    tokens.lastIndex = consumed;
  }
  parts.push(escapeHtml(text.slice(consumed)));
  return parts.join('');
}

const fence = /^ {0,3}(`{3,}|~{3,})[\t ]*(.*)$/;
const heading = /^ {0,3}(#{1,6})(?:[\t ]+|$)(.*)$/;
const rule = /^ {0,3}(?:(?:-[\t ]*){3,}|(?:\*[\t ]*){3,}|(?:_[\t ]*){3,})$/;
const quote = /^ {0,3}>[\t ]?(.*)$/;
const list = /^([\t ]*)(?:([-+*])|(\d{1,9})\.)(?:[\t ]+|$)(.*)$/;
const language = /^[a-zA-Z0-9_+-]+$/;
const maxListDepth = 8;
const overBudget = Symbol('Matrix HTML byte budget exceeded');

function listItem(line, maxIndent = Infinity) {
  const match = list.exec(line);
  if (!match) return null;
  const [, leading, , number, content] = match;
  let indent = 0;
  for (const char of leading) indent += char === '\t' ? 4 - indent % 4 : 1;
  return indent <= maxIndent ? { indent, ordered: number !== undefined, start: Number(number), content } : null;
}

function listBlock(lines, i, first, emit, depth = 1) {
  const { indent, ordered, start } = first;
  const tag = ordered ? 'ol' : 'ul';
  emit(`<${tag}${ordered && start !== 1 ? ` start="${start}"` : ''}>`);
  let item = first;
  // Flatten extra indentation at the cap rather than hiding those items.
  while (item && (item.indent === indent && item.ordered === ordered || depth === maxListDepth && item.indent > indent)) {
    emit(`<li>${inline(item.content)}`);
    i++;
    item = nextItem();
    while (depth < maxListDepth && item && item.indent > indent) {
      i = listBlock(lines, i, item, emit, depth + 1);
      item = nextItem();
    }
    emit('</li>');
  }
  emit(`</${tag}>`);
  return i;

  function nextItem() {
    return i < lines.length && !rule.test(lines[i].trimStart()) ? listItem(lines[i]) : null;
  }
}

function cells(line) {
  const result = [];
  let start = 0;
  line = line.trim();
  for (const { 0: token, index } of line.matchAll(/\\[\s\S]|\|/g)) {
    if (token !== '|') continue;
    if (index) result.push(line.slice(start, index).trim());
    start = index + 1;
  }
  if (!start) return null;
  if (start < line.length) result.push(line.slice(start).trim());
  return result;
}

function tableHeader(line, next) {
  if (next === undefined || !/^[\t :|\-]+$/.test(next)) return null;
  const header = cells(line), columns = cells(next) ?? [next.trim()];
  return header?.length && header.length === columns.length && columns.every(cell => /^:?-+:?$/.test(cell)) ? header : null;
}

function blocks(lines, emit, depth = 0) {
  for (let i = 0; i < lines.length;) {
    const line = lines[i++];
    if (!line.trim()) continue;
    const opening = fence.exec(line);
    const title = heading.exec(line);
    const item = listItem(line, 3);
    const quoted = depth < 32 && quote.exec(line);
    if (opening) {
      const [, marker, info] = opening;
      const end = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[\\t ]*$`);
      const lang = info.trim();
      emit(`<pre><code${language.test(lang) ? ` class="language-${lang}"` : ''}>`);
      while (i < lines.length && !end.test(lines[i])) {
        emit(escapeHtml(lines[i++]));
        // Preserve source line endings, including an EOF mid-line.
        if (i < lines.length) emit('\n');
      }
      if (i < lines.length) i++;
      emit('</code></pre>');
    } else if (title) {
      const level = title[1].length;
      emit(`<h${level}>${inline(title[2].replace(/(?:^|[\t ])#+[\t ]*$/, ''))}</h${level}>`);
    } else if (rule.test(line)) {
      emit('<hr>');
    } else if (quoted) {
      const inner = [quoted[1]];
      while (i < lines.length) {
        const next = quote.exec(lines[i]);
        if (!next) break;
        inner.push(next[1]);
        i++;
      }
      emit('<blockquote>');
      blocks(inner, emit, depth + 1);
      emit('</blockquote>');
    } else if (item) {
      i = listBlock(lines, i - 1, item, emit);
    } else {
      const header = tableHeader(line, lines[i]);
      if (header) {
        i++;
        emit('<table><thead><tr>');
        for (const cell of header) emit(`<th>${inline(cell)}</th>`);
        emit('</tr></thead><tbody>');
        while (i < lines.length && lines[i].trim() && !fence.test(lines[i]) && !heading.test(lines[i]) &&
          !rule.test(lines[i]) && !quote.test(lines[i]) && !listItem(lines[i], 3)) {
          const row = cells(lines[i]);
          if (!row) break;
          emit('<tr>');
          // Sparse rows are padded one cell at a time, stopping at the budget.
          for (let col = 0; col < header.length; col++) emit(row[col] ? `<td>${inline(row[col])}</td>` : '<td></td>');
          emit('</tr>');
          i++;
        }
        emit('</tbody></table>');
      } else {
        emit(`<p>${inline(line)}`);
        while (i < lines.length && lines[i].trim() && !fence.test(lines[i]) && !heading.test(lines[i]) &&
          !rule.test(lines[i]) && !(depth < 32 && quote.test(lines[i])) && !listItem(lines[i], 3) &&
          !tableHeader(lines[i], lines[i + 1])) emit(`<br>${inline(lines[i++])}`);
        emit('</p>');
      }
    }
  }
}

export function renderMatrixHtml(markdown, { maxBytes = 48_000 } = {}) {
  if (typeof markdown !== 'string' || !markdown.trim()) return null;
  const parts = [];
  let bytes = 0;
  const lines = markdown.split(/\r\n?|\n/);
  try {
    blocks(lines, chunk => {
      bytes += Buffer.byteLength(chunk, 'utf8');
      if (bytes > maxBytes) throw overBudget;
      parts.push(chunk);
    });
  } catch (error) {
    if (error === overBudget) return null;
    throw error;
  }
  const html = parts.join('');
  return lines.length === 1 && html === `<p>${escapeHtml(markdown)}</p>` ? null : html;
}
