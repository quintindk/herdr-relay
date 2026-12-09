import assert from 'node:assert/strict';
import test from 'node:test';
import { renderMatrixHtml } from '../src/matrix-markdown.mjs';

test('plain single-line text, blank strings and non-strings need no HTML', () => {
  for (const text of ['ok', 'Hello', 'Coffee & tea', 'He said "yes"', '  Coffee & tea  ', 'snake_case_identifier',
    'unfinished **bold', '', ' \r\n ', undefined, null, 42]) {
    assert.equal(renderMatrixHtml(text), null);
  }
  assert.equal(renderMatrixHtml('Coffee & **tea**'), '<p>Coffee &amp; <strong>tea</strong></p>');
});

test('headings, thematic breaks, paragraphs and line breaks render as Matrix HTML', () => {
  const headings = Array.from({ length: 6 }, (_, i) => `${'#'.repeat(i + 1)} Heading ${i + 1}`);
  assert.equal(renderMatrixHtml([...headings, '---', '***', '___', 'line 1', 'line 2', '', 'New paragraph'].join('\r\n')),
    Array.from({ length: 6 }, (_, i) => `<h${i + 1}>Heading ${i + 1}</h${i + 1}>`).join('') +
    '<hr><hr><hr><p>line 1<br>line 2</p><p>New paragraph</p>');
});

test('inline formatting honours nesting, code spans and word boundaries', () => {
  assert.equal(renderMatrixHtml('**bold and *italic*** _also italic_ ~~removed~~ snake_case_identifier `**x**` ``a ` b``'),
    '<p><strong>bold and <em>italic</em></strong> <em>also italic</em> <del>removed</del> snake_case_identifier <code>**x**</code> <code>a ` b</code></p>');
  assert.equal(renderMatrixHtml('`"<x>&"`'), '<p><code>&quot;&lt;x&gt;&amp;&quot;</code></p>');
});

test('backtick and tilde fences escape code and accept only valid language tags', () => {
  assert.equal(renderMatrixHtml('```ts\nconst x = "<&>";\n```\n~~~js" onclick="x\n**not bold**\n~~~'),
    '<pre><code class="language-ts">const x = &quot;&lt;&amp;&gt;&quot;;\n</code></pre><pre><code>**not bold**\n</code></pre>');
  assert.equal(renderMatrixHtml('~~~~c++\n~~~\n~~~~'), '<pre><code class="language-c++">~~~\n</code></pre>');
});

test('incomplete streaming fences close cleanly without inventing source line endings', () => {
  assert.equal(renderMatrixHtml('Some code:\n```ts\nconst x = "<'), '<p>Some code:</p><pre><code class="language-ts">const x = &quot;&lt;</code></pre>');
  assert.equal(renderMatrixHtml('~~~\nx\n'), '<pre><code>x\n</code></pre>');
  assert.equal(renderMatrixHtml('```ts'), '<pre><code class="language-ts"></code></pre>');
});

test('lists, nested blockquotes and GFM tables render with allowed attributes', () => {
  assert.equal(renderMatrixHtml('- a\n* b\n+ **c**\n3. three\n4. four\n\n1. one'),
    '<ul><li>a</li><li>b</li><li><strong>c</strong></li></ul><ol start="3"><li>three</li><li>four</li></ol><ol><li>one</li></ol>');
  assert.equal(renderMatrixHtml('> # Quote\n> > nested\n>\n> - list'),
    '<blockquote><h1>Quote</h1><blockquote><p>nested</p></blockquote><ul><li>list</li></ul></blockquote>');
  assert.equal(renderMatrixHtml('| **a** | b |\n| :--- | ---: |\n| x \\| y | `z` |\n| lone |'),
    '<table><thead><tr><th><strong>a</strong></th><th>b</th></tr></thead><tbody><tr><td>x | y</td><td><code>z</code></td></tr><tr><td>lone</td><td></td></tr></tbody></table>');
});

test('indented list blocks nest inside their parent items and preserve ordered starts', () => {
  assert.equal(renderMatrixHtml('- parent\n  - child\n- sibling'), '<ul><li>parent<ul><li>child</li></ul></li><li>sibling</li></ul>');
  assert.equal(renderMatrixHtml('3. parent\n   - child\n     5. grandchild\n   - other child\n4. sibling'),
    '<ol start="3"><li>parent<ul><li>child<ol start="5"><li>grandchild</li></ol></li><li>other child</li></ul></li><li>sibling</li></ol>');
});

test('list depth stops at eight and deeper items remain visible', () => {
  const lines = Array.from({ length: 10 }, (_, i) => `${'  '.repeat(i)}- item ${i + 1}`);
  lines.push('- final');
  const html = renderMatrixHtml(lines.join('\n'));
  const outer = Array.from({ length: 7 }, (_, i) => `<ul><li>item ${i + 1}`).join('');
  assert.equal(html, `${outer}<ul><li>item 8</li><li>item 9</li><li>item 10</li></ul>${'</li></ul>'.repeat(6)}</li><li>final</li></ul>`);
});

test('HTML budget counts UTF-8 bytes and includes enclosing tags', () => {
  const expected = '<p><strong>🚀 &amp;</strong></p>';
  const bytes = Buffer.byteLength(expected, 'utf8');
  assert.equal(renderMatrixHtml('**🚀 &**', { maxBytes: bytes - 1 }), null);
  assert.equal(renderMatrixHtml('**🚀 &**', { maxBytes: bytes }), expected);
});

test('sparse table padding stops at the HTML budget', () => {
  const table = `|${' column |'.repeat(200)}\n|${' --- |'.repeat(200)}\n${'| cell |\n'.repeat(500)}`;
  const started = performance.now();
  assert.equal(renderMatrixHtml(table), null);
  assert.ok(performance.now() - started < 1000, 'should stop at the byte budget instead of padding every row');
});

test('only HTTP(S) and mailto destinations become links, with escaped attributes and labels', () => {
  assert.equal(renderMatrixHtml('[**site**](https://example.org/a_(b)?x="hi"&y=2) [HTTP](http://example.org) [mail](mailto:hi@example.org)'),
    '<p><a href="https://example.org/a_(b)?x=&quot;hi&quot;&amp;y=2"><strong>site</strong></a> <a href="http://example.org">HTTP</a> <a href="mailto:hi@example.org">mail</a></p>');
  const invalid = '[click](javascript:alert(1)) [rel](/etc/passwd) [data](data:text/html,x) [remote](//example.org) [obfuscated](java\tscript:x)';
  assert.equal(renderMatrixHtml(`# Links\n${invalid}`), `<h1>Links</h1><p>${invalid}</p>`);
});

test('raw HTML, entities and quotes cannot produce tags or attributes', () => {
  const raw = '<script>alert("x&y")</script> <img src=x onerror="y"> <a href="javascript:alert(1)">x</a> &lt;';
  assert.equal(renderMatrixHtml(raw), null);
  assert.equal(renderMatrixHtml(`# Raw HTML\n${raw}`),
    '<h1>Raw HTML</h1><p>&lt;script&gt;alert(&quot;x&amp;y&quot;)&lt;/script&gt; &lt;img src=x onerror=&quot;y&quot;&gt; &lt;a href=&quot;javascript:alert(1)&quot;&gt;x&lt;/a&gt; &amp;lt;</p>');
  assert.equal(renderMatrixHtml('`<a` title="x&y">'), '<p><code>&lt;a</code> title=&quot;x&amp;y&quot;&gt;</p>');
});
