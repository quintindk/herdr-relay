// Opt-in live browser verification. Playwright is supplied by the operator, not the package.
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { mock } from 'node:test';
import { webUiFixture } from './web-ui-fixture.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.RELAY_PLAYWRIGHT_MODULE || 'playwright');
const output = process.env.RELAY_BROWSER_OUTPUT || '/tmp/opencode';
await mkdir(output, { recursive: true });
const f = await webUiFixture({ activeTask: true, pendingRepair: true, largeAttachments: true, taskIdentityCollision: true, matrixGateway: true });
let browser;
try {
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, permissions: ['clipboard-read', 'clipboard-write'],
    extraHTTPHeaders: { 'CF-Access-Authenticated-User-Email': 'operator@example.com' } });
  context.setDefaultTimeout(8000);
  const page = await context.newPage(), errors = [], requested = [];
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', req => requested.push(new URL(req.url()).pathname));
  const button = (name, root = page) => root.getByRole('button', { name, exact: true });
  const clickLink = name => page.getByRole('link', { name, exact: true }).click();
  const banner = action => page.locator(`[role=status][data-action="${action}"]`).waitFor();
  const ui = path => `${f.webOrigin}${path}`;
  await page.goto(ui('/agent'));
  await page.getByRole('heading', { name: 'Command Home' }).waitFor();
  await page.getByLabel('Search query').fill('Serve Relay');
  await button('Find tasks').click();
  await page.getByRole('link', { name: `Open task ${f.parent.reference} — ${f.parent.title}` }).click();
  await page.getByRole('heading', { name: 'Subtasks' }).waitFor();
  const copy = button(`Copy task ${f.parent.reference} + comments to clipboard`);
  const clipboard = page.getByRole('textbox', { name: `Canonical Markdown for ${f.parent.reference}` });
  await copy.click();
  const text = await clipboard.inputValue();
  await page.waitForFunction(() => document.getElementById('copy-status').textContent.startsWith('Copied '));
  assert.equal(await page.locator('#copy-status').textContent(), `Copied ${text.length} characters to clipboard`);
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), text);
  await page.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('Permission denied')) }, configurable: true }); });
  await page.evaluate(() => { document.getElementById('copy-status').textContent = ''; });
  await copy.click();
  await page.waitForFunction(() => document.getElementById('copy-status').textContent.startsWith('Copied '));
  await clipboard.evaluate(textarea => { textarea.setSelectionRange(0, 0); textarea.blur(); });
  await page.evaluate(() => scrollTo(0, 0));
  const attachmentTable = page.locator('table.attachments');
  assert.deepEqual(await attachmentTable.locator('tbody td:nth-child(3)').evaluateAll(cells =>
    cells.map(cell => [...cell.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join('').trim()).sort()),
  ['1048576 bytes', '39 bytes', '67108864 bytes']);
  const screenshots = { 375: 'verify-agent-ui-narrow.png', 800: 'verify-agent-ui-800.png', 1440: 'verify-agent-ui.png' };
  const widths = [375, 480, 761, 800, 1024, 1440];
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    const problems = await attachmentTable.evaluate((table, { stacked, wide }) => {
      const errors = [];
      const viewportWidth = window.innerWidth;
      if (document.documentElement.scrollWidth > viewportWidth + 1) errors.push('Page has horizontal overflow');
      const visibleRows = stacked ? [...table.tBodies[0].rows] : [...table.rows];
      for (const row of visibleRows) {
        const cells = [...row.cells];
        for (const [index, cell] of cells.entries()) {
          const bounds = cell.getBoundingClientRect();
          const label = table.tHead.rows[0].cells[index].textContent;
          if (!bounds.width || bounds.left < 0 || bounds.right > viewportWidth + 1 || cell.scrollWidth > cell.clientWidth + 1) {
            errors.push(`${label}: cell overflows (${cell.scrollWidth}/${cell.clientWidth}px)`);
          }
          const contents = document.createRange();
          contents.selectNodeContents(cell);
          for (const rect of contents.getClientRects()) {
            if (rect.width && (rect.left < bounds.left - 1 || rect.right > bounds.right + 1 || rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1)) {
              errors.push(`${label}: content outside cell bounds`);
            }
          }
          for (const sibling of cells.slice(index + 1)) {
            const other = sibling.getBoundingClientRect();
            if (Math.min(bounds.right, other.right) > Math.max(bounds.left, other.left) &&
                Math.min(bounds.bottom, other.bottom) > Math.max(bounds.top, other.top)) errors.push(`${label}: sibling cells overlap`);
          }
          if (wide && (row.parentElement === table.tHead || ['Size', 'State'].includes(label))) {
            if (contents.getClientRects().length !== 1) errors.push(`${label}: desktop label is not on one line`);
          } else if (stacked && getComputedStyle(cell.querySelector('.cell-label')).display !== 'block') {
            errors.push(`${label}: missing stacked label`);
          }
        }
      }
      return errors;
    }, { stacked: width <= 760, wide: width === 1440 });
    assert.deepEqual(problems, [], `Attachment layout at ${width}px`);
    await attachmentTable.getByRole('columnheader', { name: 'SHA-256', exact: true }).waitFor();
    const subtasks = page.locator('table.subtasks');
    await subtasks.getByRole('columnheader', { name: 'Status / Attention', exact: true }).waitFor();
    assert.equal(await subtasks.locator('tbody .cell-label').first().isVisible(), width <= 760, `Subtasks layout at ${width}px`);
    if (screenshots[width]) await page.screenshot({ path: join(output, screenshots[width]), fullPage: true });
  }
  const [download] = await Promise.all([page.waitForEvent('download'), clickLink(`Download verification.txt (${f.parent.reference})`)]);
  assert.equal(download.suggestedFilename(), 'verification.txt');
  assert.deepEqual(await readFile(await download.path()), f.bytes);

  const longTask = f.cmd('task.create', { id: 'long-markdown-fixture', title: 'Long Markdown verification',
    description: Array.from({ length: 40 }, (_, i) => `Description line ${i + 1}: ${'A long line that wraps at narrow viewport widths. '.repeat(6)}`).join('\n') });
  f.cmd('comment.create', { id: 'long-markdown-comment', taskId: longTask.id, body: 'First comment line\n' + 'More multiline evidence for the task.\n'.repeat(20) });
  await page.goto(ui(`/agent/tasks/${longTask.reference}`));
  const noInnerScroll = async () => page.waitForFunction(() => {
    const textarea = document.getElementById('task-markdown-copy');
    return textarea.clientHeight > 0 && textarea.scrollHeight <= textarea.clientHeight + 2;
  });
  assert.match(await page.locator('#task-markdown-copy').inputValue(), /First comment line\nMore multiline evidence/);
  await noInnerScroll();
  await page.setViewportSize({ width: 480, height: 900 });
  await noInnerScroll();
  await page.setViewportSize({ width: 1440, height: 900 });

  await page.getByRole('navigation').getByRole('link', { name: 'New task', exact: true }).click();
  await page.getByLabel('Title', { exact: true }).fill('Browser verification task');
  await page.getByLabel('Description', { exact: true }).fill('Created from the agent console.');
  await page.getByRole('combobox', { name: 'Parent task', exact: true }).selectOption({ label: 'REL-1 (simple) — First task' });
  await button('Create task').click();
  await banner('create');
  const created = f.store.all('task').find(task => task.title === 'Browser verification task');
  assert.ok(created);
  assert.equal(created.parentId, 'simple');
  await page.getByRole('heading', { name: 'Assign / Hand back' }).waitFor();
  await page.getByLabel('Assignee', { exact: true }).selectOption('milhouse');
  await page.getByLabel('Handover instructions').fill('Own the browser verification.');
  await button(`Assign ${created.reference}`).click();
  await banner('assign');
  assert.equal(f.store.all('execution').find(x => x.taskId === created.id).targetAgentId, 'milhouse');
  await clickLink('Agents');
  await page.getByRole('heading', { name: 'Agent Directory' }).waitFor();
  await page.getByRole('cell', { name: 'triage-bot', exact: true }).first().waitFor();
  await clickLink('Messages (Milhouse) · milhouse');
  await page.getByText('Peer note: test the agent workbench too.', { exact: true }).waitFor();
  await page.getByLabel('Message body').fill('Browser-verified direct message.');
  await button('Send message to Milhouse').click();
  await banner('message');
  await page.getByText('Browser-verified direct message.', { exact: true }).waitFor();
  assert.ok(f.store.all('message').some(message => message.body === 'Browser-verified direct message.'));
  const opaqueTasks = [['.', '~b64:Lg', 'Browser dot task'], ['..', '~b64:Li4', 'Browser double-dot task'],
    ['~b64:literal', '~b64:fmI2NDpsaXRlcmFs', 'Browser prefixed task']].map(([id, segment, title]) =>
    ({ task: f.cmd('task.create', { id, title }), segment }));
  for (const { task, segment } of opaqueTasks) {
    await clickLink('Tasks');
    await clickLink(`Open task ${task.reference} — ${task.title}`);
    await page.getByRole('heading', { name: `${task.reference} · ${task.title}`, exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, `/agent/tasks/${segment}`);
    if (task.id.startsWith('~b64:')) continue;
    const body = `Browser form comment for ${task.title}`;
    await page.getByLabel('Comment body').fill(body);
    await button(`Add comment to ${task.reference}`).click();
    await banner('comments');
    assert.equal(new URL(page.url()).pathname, `/agent/tasks/${segment}`);
    assert.equal(f.store.all('comment').find(item => item.body === body).taskId, task.id);
  }
  assert.ok(!requested.includes('/api/events'), 'Agent UI must not open SSE');

  await page.goto(ui('/'));
  await page.locator('#connection').getByText(/LIVE.*SAST/).waitFor();
  await page.locator('#fleet').getByText('Milhouse', { exact: true }).waitFor();
  await page.getByRole('button', { name: new RegExp(`^${f.parent.reference}.*Serve Relay`) }).first().click();
  const inspector = page.getByRole('complementary', { name: 'Inspector' });
  await inspector.getByRole('heading', { name: f.parent.title }).waitFor();
  await page.getByText('operator@example.com', { exact: true }).waitFor();
  await page.screenshot({ path: join(output, 'verify-human-spa.png') });
  const rows = page.locator('#rows');
  await page.keyboard.press('Space');
  await rows.getByText(f.child.title, { exact: true }).waitFor({ state: 'detached' });
  await page.keyboard.press('Space');
  await rows.getByText(f.child.title, { exact: true }).waitFor();
  const taskRow = task => rows.locator(`[data-id="${task.id}"]`);
  await taskRow(f.child).locator('.row-label').click();
  await inspector.getByRole('heading', { name: f.child.title, exact: true }).waitFor();
  const childDraft = 'Do not submit the child comment to the parent.';
  await inspector.getByLabel('Comment body').fill(childDraft);
  await taskRow(f.parent).getByRole('button', { name: `Fold or expand ${f.parent.reference}` }).click();
  assert.equal(await rows.locator('[data-selected]').getAttribute('data-id'), f.parent.id);
  await inspector.getByRole('heading', { name: f.parent.title, exact: true }).waitFor();
  assert.equal(await inspector.getByLabel('Comment body').inputValue(), '');
  const parentComment = 'Comment submitted after folding the selected child.';
  await inspector.getByLabel('Comment body').fill(parentComment);
  await button('Add comment', inspector).click();
  await inspector.getByText(parentComment, { exact: true }).waitFor();
  assert.equal(f.store.all('comment').find(item => item.body === parentComment).taskId, f.parent.id);
  await taskRow(f.parent).getByRole('button', { name: `Fold or expand ${f.parent.reference}` }).click();
  await taskRow(f.child).locator('.row-label').click();
  await inspector.getByRole('heading', { name: f.child.title, exact: true }).waitFor();
  assert.equal(await inspector.getByLabel('Comment body').inputValue(), childDraft);
  await taskRow(f.parent).locator('.row-label').click();
  await inspector.getByRole('heading', { name: f.parent.title, exact: true }).waitFor();
  await page.keyboard.press('2');
  await inspector.getByRole('heading', { name: 'Messages' }).waitFor();
  const search = page.locator('#search'), fleet = page.locator('#fleet');
  await search.fill('ralph');
  await inspector.getByRole('heading', { name: 'Ralph', exact: true }).waitFor();
  await fleet.getByRole('button', { name: /^Milhouse/ }).click();
  await inspector.getByRole('heading', { name: 'Milhouse', exact: true }).waitFor();
  assert.equal(await search.inputValue(), '');
  assert.equal(await rows.locator('[data-selected]').getAttribute('data-id'), 'milhouse');
  assert.equal(await fleet.getByRole('button', { name: /^Milhouse/ }).getAttribute('aria-current'), 'true');
  await inspector.getByText('Matrix: off', { exact: true }).waitFor();
  const matrixMutation = enabled => page.waitForRequest(req => {
    if (req.method() !== 'POST' || new URL(req.url()).pathname !== '/api/agents/milhouse/remote') return false;
    assert.equal(req.postDataJSON().enabled, enabled);
    assert.match(req.postDataJSON().key, /^[0-9a-f-]{36}$/);
    return true;
  });
  await Promise.all([matrixMutation(true), button('Enable Matrix', inspector).click()]);
  await inspector.getByText('Matrix: @milhouse', { exact: true }).waitFor();
  await Promise.all([matrixMutation(false), button('Disable Matrix', inspector).click()]);
  await inspector.getByText('Matrix: off', { exact: true }).waitFor();
  await inspector.getByLabel('Message body').fill('Fleet rail routes the owner message to Milhouse.');
  await button('Send message to Milhouse', inspector).click();
  await inspector.getByText('Fleet rail routes the owner message to Milhouse.', { exact: true }).waitFor();
  assert.equal(f.store.all('message').find(item => item.body === 'Fleet rail routes the owner message to Milhouse.').recipient.agentId, 'milhouse');

  const advertiseBart = availability => {
    const agent = f.store.get('agent', 'bart');
    f.cmd('agent.advertise', { id: agent.id, availability, expectedRevision: agent.revision,
      conversationId: agent.conversationId, bindingRevision: agent.bindingRevision }, f.remote);
  };
  const bart = fleet.getByRole('button', { name: /^Bart/ });
  await page.clock.install();
  f.cmd('node.heartbeat', { id: f.remote.id }, f.remote);
  advertiseBart('available');
  await bart.getByText(/Available \(reported\)/).waitFor();
  await bart.click();
  const draft = 'Availability changes must retain this message draft.';
  await inspector.getByLabel('Message body').fill(draft);
  const highWater = f.store.highWaterSeq();
  advertiseBart('busy');
  await bart.getByText(/Busy \(reported\)/).waitFor();
  await inspector.locator('[data-presence="availability"]').getByText('Busy (reported)', { exact: true }).waitFor();
  mock.timers.enable({ apis: ['Date'] });
  try {
    mock.timers.tick(15_000);
    await page.clock.runFor(5200);
    await bart.getByText(/Unknown or stale/).waitFor();
    await inspector.locator('[data-presence="availability"]').getByText('Unknown or stale', { exact: true }).waitFor();
    assert.equal(await inspector.getByLabel('Message body').inputValue(), draft);
    assert.equal(f.store.highWaterSeq(), highWater, 'No durable event may drive the presence updates');
  } finally { mock.timers.reset(); }
  await search.focus();
  await page.keyboard.press('Escape');
  await page.keyboard.press('3');
  await inspector.getByRole('heading', { name: 'Content' }).waitFor();
  await search.fill('rename');
  await page.locator('#attention').getByRole('button', { name: /Two peer reviews are ready/ }).click();
  await inspector.getByText('Two peer reviews are ready. No failing checks.', { exact: true }).waitFor();
  assert.equal(await search.inputValue(), '');
  assert.equal(await rows.locator('[data-selected]').getAttribute('data-id'), `owner-message:${f.incoming.id}`);
  await page.keyboard.press('1');
  await page.getByRole('button', { name: /^Blocked \d+$/ }).click();
  await page.keyboard.press('3');
  await search.fill('automatic');
  await inspector.getByRole('button', { name: /^Open task REL-/ }).click();
  await inspector.getByRole('heading', { name: 'Sync Herdr workspace label on rename', exact: true }).waitFor();
  assert.equal(await search.inputValue(), '');
  assert.equal(await page.getByRole('button', { name: /^Open \d+$/ }).getAttribute('aria-pressed'), 'true');
  await page.keyboard.press('4');
  await page.getByRole('button', { name: /Pending/ }).waitFor();
  const repairPreview = inspector.locator('section').filter({ has: page.getByRole('heading', { name: 'Interactive repair preview' }) });
  await repairPreview.getByText(f.repair.operation.preparationId, { exact: true }).waitFor();
  await repairPreview.getByText('directory', { exact: true }).waitFor();
  const scopeChange = repairPreview.locator('.record').filter({ hasText: 'Scope change: maxAgents' });
  assert.deepEqual(await scopeChange.locator('dd').allTextContents(), ['3', '8']);
  assert.equal(await inspector.getByLabel('Decision').locator('option').first().textContent(), 'Approve once');
  assert.ok(await repairPreview.evaluate(preview => Boolean(preview.compareDocumentPosition(preview.parentElement.querySelector('form')) & Node.DOCUMENT_POSITION_FOLLOWING)));
  const { preparation } = f.blockPreparation({ id: 'browser-blocked-preparation', name: 'Browser repair lab' });
  await page.getByRole('button', { name: /^History / }).click();
  await rows.getByRole('button', { name: /Preparation · Browser repair lab/ }).click();
  await inspector.getByRole('combobox', { name: 'Blocked preparation', exact: true }).selectOption(preparation.id);
  await inspector.getByLabel('Node-wide enrolment ceiling', { exact: true }).fill('8');
  await button('Preview repair', inspector).click();
  await repairPreview.getByText(preparation.id, { exact: true }).waitFor();
  await repairPreview.getByText('directory', { exact: true }).waitFor();
  assert.deepEqual(await scopeChange.locator('dd').allTextContents(), ['3', '8']);
  const repairReason = 'Raise capacity for the browser preparation.';
  await inspector.getByLabel('Repair reason (optional)', { exact: true }).fill(repairReason);
  await button('Request repair approval', inspector).click();
  await inspector.getByRole('heading', { name: 'Repair permission requested · Browser repair lab', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: /^Pending / }).getAttribute('aria-pressed'), 'true');
  const repairRequest = f.store.all('grant_request').find(item => item.reason === repairReason);
  assert.equal(repairRequest.operation.preparationId, preparation.id);
  assert.equal(await rows.locator('[data-selected]').getAttribute('data-id'), `request:${repairRequest.id}`);
  await page.keyboard.press('5');
  await inspector.getByRole('heading', { name: 'Occurrences' }).waitFor();
  await page.keyboard.press('c');
  await page.getByRole('heading', { name: 'Create schedule' }).waitFor();
  await button('Preview cron').click();
  await inspector.getByRole('status').getByText(/SAST/).waitFor();
  await page.keyboard.press('Escape');
  await inspector.getByRole('heading', { name: 'Occurrences' }).waitFor();
  await page.keyboard.press('1');
  await taskRow(f.parent).locator('.row-label').click();
  await inspector.getByRole('heading', { name: f.parent.title }).waitFor();
  await inspector.getByLabel('Comment body').fill('Human comment draft retained during a live update.');
  f.cmd('task.create', { id: 'live-browser-event', title: 'SSE delivered a persisted task' });
  await rows.getByText('SSE delivered a persisted task', { exact: true }).waitFor();
  assert.equal(await inspector.getByLabel('Comment body').inputValue(), 'Human comment draft retained during a live update.');
  await button('Add comment', inspector).click();
  await inspector.getByText('Human comment draft retained during a live update.', { exact: true }).waitFor();
  await taskRow(f.backlog).locator('.row-label').click();
  await inspector.getByRole('heading', { name: f.backlog.title, exact: true }).waitFor();
  const draftOnCompletion = 'Unsent draft for the task that just left Open.';
  await inspector.getByLabel('Comment body').fill(draftOnCompletion);
  f.cmd('task.update', { id: f.backlog.id, expectedRevision: f.store.get('task', f.backlog.id).revision, changes: { status: 'done' } });
  await taskRow(f.backlog).waitFor({ state: 'detached' });
  await inspector.getByText(/keeping your editor open/).waitFor();
  assert.equal(await inspector.getByLabel('Comment body').inputValue(), draftOnCompletion);
  assert.equal(await inspector.getByRole('heading', { name: f.backlog.title, exact: true }).count(), 1);
  await button('h · Show done').click();
  await taskRow(f.backlog).waitFor();
  await taskRow(f.parent).locator('.row-label').click();
  await inspector.getByRole('heading', { name: f.parent.title, exact: true }).waitFor();
  await taskRow(f.backlog).locator('.row-label').click();
  await inspector.getByRole('heading', { name: f.backlog.title, exact: true }).waitFor();
  assert.equal(await inspector.getByLabel('Comment body').inputValue(), draftOnCompletion);

  f.completeReview();
  await taskRow(f.reviewTask).locator('.row-label').click();
  const result = inspector.locator('section').filter({ has: page.getByRole('heading', { name: 'Result', exact: true }) });
  await result.getByText('Morning brief is ready to review.', { exact: true }).waitFor();
  await result.getByText('fixture-candidate', { exact: true }).waitFor();
  await result.getByText('completed', { exact: true }).waitFor();
  const activity = inspector.locator('section').filter({ has: page.getByRole('heading', { name: 'Activity', exact: true }) });
  await activity.getByText('Answered: Include the fleet summary? — Include the fleet summary.', { exact: true }).waitFor();
  await activity.getByText('Review accept: The fleet summary is complete.', { exact: true }).waitFor();
  await page.locator('#new-task').click();
  await inspector.getByLabel('Title', { exact: true }).fill('SPA child of first task');
  await inspector.getByRole('combobox', { name: 'Parent task', exact: true }).selectOption({ label: 'REL-1 (simple) — First task' });
  await button('Create task', inspector).click();
  await inspector.getByRole('heading', { name: 'SPA child of first task', exact: true }).waitFor();
  assert.equal(f.store.all('task').find(task => task.title === 'SPA child of first task').parentId, 'simple');
  for (const { task, segment } of opaqueTasks) {
    await taskRow(task).locator('.row-label').click();
    await inspector.getByRole('heading', { name: task.title, exact: true }).waitFor();
    const body = `SPA comment for ${task.title}`;
    await inspector.getByLabel('Comment body').fill(body);
    await button('Add comment', inspector).click();
    await inspector.getByText(body, { exact: true }).waitFor();
    assert.equal(f.store.all('comment').find(item => item.body === body).taskId, task.id);
    assert.ok(requested.includes(`/api/tasks/${segment}/comments`));
  }
  await taskRow({ id: 'REL-1' }).locator('.row-label').click();
  await inspector.getByRole('heading', { name: 'Second task', exact: true }).waitFor();
  await taskRow({ id: 'simple' }).locator('.row-label').click();
  await inspector.getByRole('heading', { name: 'First task', exact: true }).waitFor();
  await button('Assign a', inspector).click();
  await inspector.getByRole('combobox', { name: 'Assignee', exact: true }).selectOption('milhouse');
  await inspector.getByLabel('Handover instructions').fill('Ask Ralph to check the board and report back.');
  await inspector.getByRole('combobox', { name: 'Collaboration peer', exact: true }).selectOption('ralph');
  await inspector.getByLabel('Peer round budget', { exact: true }).fill('3');
  await button('Save assignment', inspector).click();
  await inspector.getByRole('heading', { name: /Active execution/ }).waitFor();
  const handover = f.store.all('execution').find(item => item.taskId === 'simple');
  assert.equal(handover.targetAgentId, 'milhouse');
  assert.equal(handover.allowDelegation, true);
  assert.equal(handover.collaboration.maxRounds, 3);
  assert.equal(handover.collaboration.timeoutSeconds, 600);
  assert.deepEqual(handover.collaboration.peerAgentIds, ['ralph']);
  assert.ok(!f.store.all('execution').some(item => item.taskId === 'REL-1'));
  assert.ok(requested.includes('/api/events'));
  assert.deepEqual(errors, [], 'Browser console and page errors');
  console.log(`Playwright live verification passed: exact parent pickers and opaque task paths in both UIs, Agent SSR workflows, clipboard fallback, no nested Markdown scroll, and attachment/subtask layouts at ${widths.join(', ')}px. Human tabs, canonical IDs, rail targeting, live/stale presence, draft retention, bounded handover, completed result and activity, repair request, cron preview, and SSE. Zero browser errors.`);
  console.log(`Screenshots: ${['verify-human-spa.png', ...Object.values(screenshots)].map(name => join(output, name)).join(', ')}`);
} finally {
  try { await browser?.close(); } finally { await f.backend.close(); }
}
