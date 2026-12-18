import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { SecretsAudit } from '../src/secrets-audit.mjs';
import { loadSecretsConfig, readSecretsToken, redactSecretsConfig } from '../src/secrets-config.mjs';
import { agentCanAccessSecret, agentSecretModes, matchesSecretPattern, normaliseSecretsPolicy, validateSecretsPolicy } from '../src/secrets-policy.mjs';
import { createSecretsProvider } from '../src/secrets-provider.mjs';
import { generateTotp } from '../src/secrets-totp.mjs';
import { fakeBws, fixtureValue, readFixtureToken, seed, writeFixtureToken } from './fixtures/fake-bws.mjs';

function temporary(t) {
  const path = mkdtempSync(join(tmpdir(), 'relay-secret-test-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('real Node child refuses Bitwarden provider operations under child_process diagnostics', t => {
  const root = temporary(t), fake = fakeBws(root);
  const bwsBinary = join(root, 'fake-bws'), marker = join(root, 'bws-ran');
  writeFileSync(bwsBinary, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'called');\n`, { mode: 0o700 });
  const config = { ...fake.config, bwsBinary };
  const script = `
    import assert from 'node:assert/strict';
    import { createSecretsProvider } from ${JSON.stringify(new URL('../src/secrets-provider.mjs', import.meta.url).href)};
    import { fixtureValue } from ${JSON.stringify(new URL('./fixtures/fake-bws.mjs', import.meta.url).href)};
    if (process.env.PROBE_DEBUG) process.env.NODE_DEBUG = process.env.PROBE_DEBUG;
    else if (process.env.CLEAR_DEBUG) delete process.env.NODE_DEBUG;
    const provider = createSecretsProvider(${JSON.stringify(config)});
    for (const run of [() => provider.listMetadata(), () => provider.resolve({ key: 'demo' }),
      () => provider.put({ key: 'demo', fields: { PASSWORD: fixtureValue } })]) {
      await assert.rejects(run, { code: 'child_process_debug_forbidden', status: 503 });
    }
  `;
  for (const extra of [{ NODE_DEBUG: 'child_process' }, { NODE_DEBUG: '*' }, { NODE_DEBUG: '*', CLEAR_DEBUG: 'yes' },
    { NODE_DEBUG: '', PROBE_DEBUG: 'net,CHILD_*' }]) {
    const child = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { env: { ...process.env, ...extra } });
    for (const secret of [readFixtureToken, writeFixtureToken, fixtureValue]) assert.equal(child.stderr.includes(secret), false);
    assert.equal(child.status, 0, child.stderr.toString());
    assert.throws(() => statSync(marker), { code: 'ENOENT' });
  }
});

test('invalid origin metadata cannot create, replace or merge a Bitwarden secret', async t => {
  const original = { id: 'existing', key: 'existing', projectId: 'proj-personal', note: 'keep',
    value: JSON.stringify({ PASSWORD: fixtureValue, SITE_ALLOWED_ORIGINS: 'example.org' }) };
  const fake = fakeBws(temporary(t), { rows: [original] });
  const provider = createSecretsProvider(fake.config, fake.options);
  for (const [key, merge, origin] of [['new', false, 'https://evil.com/path'], ['existing', false, 'not a host'],
    ['existing', true, 'https://evil.com/path']]) {
    await assert.rejects(provider.put({ key, merge, note: 'must not write', fields: { SITE_ALLOWED_ORIGINS: origin } }), { code: 'invalid_secret_format' });
    assert.deepEqual([...fake.secrets.values()], [original]);
  }
  assert.equal(fake.calls.filter(({ args }) => ['create', 'edit', 'delete'].includes(args[1])).length, 0);
});

test('RFC 6238 Appendix B across all timestamps and algorithms', () => {
  const seeds = [
    'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
    'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA====',
    'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA=',
  ];
  for (const [seconds, ...codes] of [
    [59, '94287082', '46119246', '90693936'], [1111111109, '07081804', '68084774', '25091201'],
    [1111111111, '14050471', '67062674', '99943326'], [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901'], [20000000000, '65353130', '77737706', '47863826'],
  ]) {
    for (const [i, algorithm] of ['SHA1', 'SHA256', 'SHA512'].entries()) {
      assert.deepEqual(generateTotp(`otpauth://totp/Fixture?algorithm=${algorithm}&digits=8&secret=${seeds[i]}`, { nowMs: seconds * 1000 }),
        { code: codes[i], digits: 8, period: 30, expiresInSeconds: 30 - seconds % 30 });
    }
  }
  assert.deepEqual(generateTotp('gez dgn-bvgy3tqojq gezdgnbvgy3tqojq', { nowMs: 59000 }),
    { code: '287082', digits: 6, period: 30, expiresInSeconds: 1 });
  assert.deepEqual(generateTotp(`otpauth://totp/a?secret=${seed}&period=60`, { nowMs: 60000 }),
    { ...generateTotp(seed, { nowMs: 30000 }), period: 60, expiresInSeconds: 60 });
  for (const malformed of [fixtureValue, `otpauth://totp/a?secret=${seed}&algorithm=MD5`, `otpauth://hotp/a?secret=${seed}`,
    `otpauth://totp/a?secret=${seed}&period=0`, `otpauth://totp/a?secret=${seed}&secret=${seed}`, 'MZ======']) {
    assert.throws(() => generateTotp(malformed), { code: 'invalid_request', message: 'Invalid TOTP configuration' });
  }
});

test('private config validates paths without reading token bytes for status', t => {
  const root = temporary(t), f = fakeBws(root), path = join(root, 'secrets.json');
  assert.equal(loadSecretsConfig(root), null);
  writeFileSync(path, '{"enabled":false}', { mode: 0o600 });
  assert.deepEqual(redactSecretsConfig(loadSecretsConfig(root), path), { configPath: path, configured: true, enabled: false,
    bwsBinary: 'bws', tokenFile: null, writeTokenFile: null, defaultProject: null, metadataTtlMs: 30000 });
  writeFileSync(path, JSON.stringify({ enabled: true, tokenFile: 'read-token', writeTokenFile: 'write-token', defaultProject: 'personal' }));
  const config = loadSecretsConfig(root);
  assert.equal(config.tokenFile, f.config.tokenFile);
  assert.equal(readSecretsToken(config.tokenFile), readFixtureToken);
  assert.equal(readSecretsToken(config.writeTokenFile), writeFixtureToken);
  assert.ok(!JSON.stringify(redactSecretsConfig(config, path)).includes(readFixtureToken));
  writeFileSync(config.tokenFile, `${readFixtureToken}\n${writeFixtureToken}`);
  assert.doesNotThrow(() => loadSecretsConfig(root));
  assert.throws(() => readSecretsToken(config.tokenFile), { code: 'invalid_secrets_config' });
  chmodSync(config.tokenFile, 0o640);
  assert.throws(() => loadSecretsConfig(root), { code: 'invalid_secrets_config' });
  assert.throws(() => readSecretsToken(config.tokenFile), { code: 'invalid_secrets_config' });
  unlinkSync(config.tokenFile);
  symlinkSync(config.writeTokenFile, config.tokenFile);
  assert.throws(() => loadSecretsConfig(root), { code: 'invalid_secrets_config' });
  assert.throws(() => readSecretsToken(config.tokenFile), { code: 'invalid_secrets_config' });
  chmodSync(path, 0o644);
  assert.throws(() => loadSecretsConfig(root), { code: 'invalid_secrets_config' });
  unlinkSync(path);
  symlinkSync(config.writeTokenFile, path);
  assert.throws(() => loadSecretsConfig(root), { code: 'invalid_secrets_config' });
});

test('glob policy is default-deny, deny-first and independent by mode and project', () => {
  const secret = { key: 'example_login', project: 'my project', projectId: 'p1' };
  assert.deepEqual(agentSecretModes({}, secret), { inject: false, read: false });
  const policy = normaliseSecretsPolicy({ projects: ['p1', 'p1'], inject: ['*_login'], read: ['billing_*'], deny: ['test*'] });
  assert.deepEqual(policy.projects, ['p1']);
  const agent = { secretsPolicy: policy };
  assert.equal(agentCanAccessSecret(agent, { ...secret, mode: 'inject' }), true);
  assert.equal(agentCanAccessSecret(agent, { ...secret, mode: 'read' }), false);
  assert.equal(agentCanAccessSecret(agent, { ...secret, key: 'test_login', mode: 'inject' }), false);
  assert.equal(agentCanAccessSecret(agent, { ...secret, projectId: 'p2', mode: 'inject' }), false);
  assert.deepEqual(agentSecretModes({ secretsPolicy: { inject: ['*'], read: ['*'] } }, { ...secret, defaultProject: 'other' }), { inject: false, read: false });
  assert.equal(matchesSecretPattern('a**b*cd', 'a--b-cd'), true);
  assert.equal(matchesSecretPattern('a*a', 'a'), false);
  assert.equal(matchesSecretPattern('a*bc*cd', 'abcd'), false);
  assert.equal(matchesSecretPattern('a.c', 'abc'), false);
  for (const invalid of [[], { nope: ['*'] }, { inject: ['a+'] }, { read: [] }, { deny: ['*'.repeat(129)] },
    { projects: ['\n'] }, { projects: Array(33).fill('project') }]) assert.throws(() => validateSecretsPolicy(invalid), { code: 'invalid_request' });
});

test('provider caches metadata only, resolves live and never emits TOTP seeds without explicit selection', async t => {
  let now = 59000;
  const f = fakeBws(temporary(t), { now: () => now, rows: [
    { id: 's1', key: 'login', projectId: 'proj-personal', note: fixtureValue, value: JSON.stringify({
      PASSWORD: fixtureValue, SITE_URL: 'https://user:pass@EXAMPLE.com/path?token=p', URL: 'https://example.com/', HTTP_URL: 'http://x.test',
      INVALID_URL: 'no-scheme', SITE_TOTP: seed, RETRIES: 2, ACTIVE: true,
    }) }, { id: 's2', key: 'plain', projectId: 'proj-personal', value: '["not", "a map"]' },
    { id: 's3', key: 'login', projectId: 'proj-work', value: 'elsewhere' },
  ] });
  const p = createSecretsProvider(f.config, f.options);
  const meta = await p.listMetadata();
  assert.deepEqual(meta[0].allowedOrigins, ['example.com']);
  assert.deepEqual(meta[0].totpFields, ['SITE_TOTP']);
  assert.equal(meta[0].hasNote, true);
  assert.ok(![fixtureValue, seed, 'user:pass', 'token=p'].some(value => JSON.stringify(meta).includes(value)));
  meta[0].fields.push('TAMPER');
  assert.ok(!(await p.listMetadata())[0].fields.includes('TAMPER'));
  assert.equal(f.calls.length, 2);
  await assert.rejects(p.resolve({ key: 'login' }), { code: 'secret_ambiguous', status: 409 });
  await assert.rejects(p.resolve({ key: 'missing' }), { code: 'secret_not_found', status: 404 });
  const live = await p.resolve({ key: 'login', project: 'personal', includeRawTotp: true });
  assert.deepEqual(live.totp.SITE_TOTP, { code: generateTotp(seed, { nowMs: now }).code, period: 30, expiresInSeconds: 1 });
  assert.equal(live.fields.SITE_TOTP_CODE, live.totp.SITE_TOTP.code);
  assert.equal(live.fields.SITE_TOTP, undefined);
  assert.equal(live.fields.ACTIVE, 'true');
  assert.equal(live.fields.RETRIES, '2');
  assert.equal((await p.resolve({ key: 'login', project: 'proj-personal', fields: ['SITE_TOTP'], includeRawTotp: true, totp: false })).fields.SITE_TOTP, seed);
  await assert.rejects(p.resolve({ key: 'login', project: 'personal', fields: ['MISSING'] }), { code: 'invalid_request' });
  f.secrets.get('s2').value = 'new-live-value';
  assert.deepEqual((await p.resolve({ key: 'plain' })).fields, { VALUE: 'new-live-value' });
  assert.ok(f.calls.every(({ token, signal }) => token === readFixtureToken && signal instanceof AbortSignal));
  now += 1000;
  await p.listMetadata();
  await p.listMetadata({ refresh: true });
  assert.equal(f.calls.filter(call => call.args[0] === 'project').length, 3);
});

test('unsupported and broken JSON containers cannot bypass TOTP seed withholding', async t => {
  const f = fakeBws(temporary(t), { rows: [{ id: 's1', key: 'login', projectId: 'proj-personal', value: JSON.stringify({ SITE_TOTP: seed }) }] });
  const p = createSecretsProvider(f.config, f.options);
  const structured = 'Structured JSON secret must be a flat object of scalar values';
  const malformed = 'Malformed JSON secret cannot be parsed safely';
  for (const [value, message] of [
    ...[{ nested: true }, null, ['unsupported']].map(extra => [JSON.stringify({ SITE_TOTP: seed, EXTRA: extra }), structured]),
    [JSON.stringify([{ SITE_TOTP: seed }]), structured], ['null', structured],
    [JSON.stringify({ SITE_TOTP: seed, 'invalid field': 'value' }), structured],
    [` \t{"SITE_TOTP":"${seed}"`, malformed], [` \n[{"SITE_TOTP":"${seed}"}`, malformed],
  ]) {
    f.secrets.get('s1').value = JSON.stringify({ SITE_TOTP: seed });
    // Prime the cache so resolve exercises live parsing rather than failing at list.
    assert.equal((await p.listMetadata({ refresh: true }))[0].invalidFormat, false);
    f.secrets.get('s1').value = value;
    await assert.rejects(p.resolve({ key: 'login', includeRawTotp: false }), error => {
      assert.equal(error.code, 'invalid_secret_format');
      assert.equal(error.status, 400);
      assert.equal(error.message, message);
      assert.ok(!error.stack.includes(seed) && !JSON.stringify(error).includes(seed));
      return true;
    });
    const listed = await p.listMetadata({ refresh: true });
    assert.deepEqual(listed, [{ id: 's1', key: 'login', projectId: 'proj-personal', projectName: 'personal', hasNote: false,
      fields: [], allowedOrigins: [], totpFields: [], invalidFormat: true }]);
    assert.ok(!JSON.stringify(listed).includes(seed));
  }
  // JSON primitives and strings that do not look like containers still pass through verbatim.
  for (const value of [' ordinary text ', ' 3 ', 'false', '"quoted"']) {
    f.secrets.get('s1').value = value;
    assert.deepEqual((await p.resolve({ key: 'login' })).fields, { VALUE: value });
  }
});

test('malformed entries do not block healthy reads or owner repair and deletion', async t => {
  const corrupt = ` {"SITE_TOTP":"${seed}"`;
  const f = fakeBws(temporary(t), { rows: [
    { id: 'bad1', key: 'repair', projectId: 'proj-personal', value: corrupt, note: fixtureValue },
    { id: 'bad2', key: 'remove', projectId: 'proj-personal', value: JSON.stringify([{ SITE_TOTP: seed }]) },
    { id: 'good', key: 'healthy', projectId: 'proj-work', value: JSON.stringify({ PASSWORD: fixtureValue }) },
  ] });
  const p = createSecretsProvider(f.config, f.options);
  // Cold resolve can look up an identity without classifying unrelated entries.
  assert.deepEqual((await p.resolve({ key: 'healthy', project: 'work' })).fields, { PASSWORD: fixtureValue });
  const list = await p.listMetadata();
  assert.deepEqual(list.map(({ key, fields, hasNote, invalidFormat }) => [key, fields, hasNote, invalidFormat]),
    [['repair', [], true, true], ['remove', [], false, true], ['healthy', ['PASSWORD'], false, false]]);
  assert.ok(!JSON.stringify(list).includes(seed));
  await assert.rejects(p.put({ key: 'repair', fields: { PASSWORD: fixtureValue } }),
    { code: 'invalid_secret_format', status: 400, message: 'Existing secret has an invalid format. Use --replace to overwrite it' });
  assert.equal(f.secrets.get('bad1').value, corrupt);
  const before = f.calls.length;
  const repaired = await p.put({ key: 'repair', merge: false, fields: { PASSWORD: fixtureValue } });
  assert.equal(repaired.action, 'updated');
  assert.equal(repaired.id, 'bad1');
  assert.equal((await p.delete({ key: 'remove' })).id, 'bad2');
  assert.ok(!f.calls.slice(before).some(call => call.args[1] === 'get'));
  assert.deepEqual((await p.listMetadata()).map(({ key, invalidFormat }) => [key, invalidFormat]), [['repair', false], ['healthy', false]]);
  assert.deepEqual((await p.resolve({ key: 'repair' })).fields, { PASSWORD: fixtureValue });
});

test('owner writes use the write token, invalidate cache and do not reflect upstream errors', async t => {
  const f = fakeBws(temporary(t));
  const p = createSecretsProvider(f.config, f.options);
  assert.deepEqual(await p.listMetadata(), []);
  const created = await p.put({ key: 'account', fields: { PASSWORD: fixtureValue, URL: 'https://Example.org' }, note: fixtureValue });
  assert.deepEqual(created, { id: 'stub-1', key: 'account', projectId: 'proj-personal', projectName: 'personal',
    fields: ['PASSWORD', 'URL'], totpFields: [], allowedOrigins: ['example.org'], action: 'created' });
  assert.ok(f.calls.slice(2).every(call => call.token === writeFixtureToken));
  assert.equal((await p.listMetadata())[0].hasNote, true);
  assert.equal((await p.put({ key: 'account', fields: { OTHER: 'other' } })).action, 'updated');
  assert.equal((await p.resolve({ key: 'account' })).fields.PASSWORD, fixtureValue);
  assert.deepEqual((await p.put({ key: 'account', fields: { OTHER: 'replacement' }, merge: false })).fields, ['OTHER']);
  assert.deepEqual((await p.listMetadata())[0].fields, ['OTHER']);
  assert.deepEqual(await p.delete({ key: 'account', project: 'personal' }), { deleted: true, id: 'stub-1', key: 'account', projectId: 'proj-personal', projectName: 'personal' });
  assert.deepEqual(await p.listMetadata(), []);
  await assert.rejects(p.put({ key: 'bad/key', fields: { PASSWORD: fixtureValue } }), { code: 'invalid_request' });
  await assert.rejects(p.put({ key: 'big', fields: { TOO_BIG: 'a'.repeat(32768) } }), { code: 'invalid_request' });
  f.fail(Object.assign(new Error(`bws failed ${writeFixtureToken}`), { stderr: `HTTP 403 ${fixtureValue}`, stdout: readFixtureToken }));
  await assert.rejects(p.listMetadata({ refresh: true }), { code: 'secrets_backend_forbidden', status: 403, message: 'Bitwarden token lacks permission for this secret operation' });
  const json = JSON.stringify({ PASSWORD: fixtureValue });
  const vulnerableError = Object.assign(new Error(`Command failed: fake-bws secret create account ${json} ${writeFixtureToken}`), {
    cmd: `fake-bws secret create account ${json}`, stderr: `HTTP 403 ${json} ${writeFixtureToken}`, stdout: readFixtureToken,
    args: ['secret', 'create', 'account', json, 'proj-personal'],
  });
  const runBws = async (args, options) => {
    if (args[1] !== 'create') return f.options.runBws(args, options);
    assert.equal(options.token, writeFixtureToken);
    assert.ok(!args.includes(writeFixtureToken) && !args.includes('-t'));
    throw vulnerableError;
  };
  f.fail(null);
  const writer = createSecretsProvider(f.config, { runBws });
  await assert.rejects(writer.put({ key: 'account', fields: { PASSWORD: fixtureValue } }), error => {
    assert.equal(error.code, 'secrets_backend_forbidden');
    assert.equal(error.status, 403);
    assert.equal(error.message, 'Bitwarden token lacks permission for this secret operation');
    for (const text of [fixtureValue, readFixtureToken, writeFixtureToken, json, vulnerableError.cmd]) {
      assert.ok(!error.stack.includes(text) && !JSON.stringify(error).includes(text));
    }
    for (const property of ['cmd', 'args', 'stdout', 'stderr', 'cause']) assert.ok(!Object.hasOwn(error, property));
    return true;
  });
});

test('audit sidecar keeps only allowlisted metadata and paginates newest first', t => {
  const root = temporary(t), path = join(root, 'secrets-audit.sqlite');
  const events = [];
  const audit = new SecretsAudit({ stateDir: root, onChange: event => events.push(event) });
  const meta = { actorType: 'node', actorId: 'node', agentId: 'agent', nodeId: 'node', key: 'account', project: 'personal',
    fields: ['PASSWORD'], mode: 'read', origin: null, reason: 'browser_login', decision: 'allowed' };
  try {
    assert.equal(statSync(path).mode & 0o777, 0o600);
    audit.record({ ...meta, payload: { PASSWORD: fixtureValue }, token: readFixtureToken });
    audit.record({ ...meta, decision: 'denied', fields: [] });
    audit.record({ ...meta, key: 'other', mode: 'inject_exec' });
    assert.throws(() => audit.record({ ...meta, fields: { PASSWORD: fixtureValue } }), { code: 'invalid_request' });
    assert.throws(() => audit.record({ ...meta, reason: fixtureValue }), { code: 'invalid_request', message: 'Invalid secrets audit metadata' });
    for (const reason of [undefined, null, '']) assert.throws(() => audit.record({ ...meta, reason }), { code: 'invalid_request' });
    const first = audit.list({ agentId: 'agent', key: 'account', mode: 'read', limit: 1 });
    assert.equal(first.items[0].decision, 'denied');
    const second = audit.list({ key: 'account', cursor: first.nextCursor });
    assert.equal(second.items[0].decision, 'allowed');
    assert.deepEqual(second.items[0].fields, ['PASSWORD']);
    assert.equal(second.nextCursor, null);
    assert.equal(audit.list({ decision: 'denied' }).items.length, 1);
    assert.ok(events.every(event => event.type === 'secrets.audit.changed'));
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
      assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    } finally { db.close(); }
    for (const filename of [path, `${path}-wal`]) {
      const bytes = readFileSync(filename);
      assert.ok(!bytes.includes(fixtureValue) && !bytes.includes(readFixtureToken));
    }
    assert.equal(audit.prune(1), 2);
    assert.equal(audit.list().items[0].key, 'other');
  } finally { audit.close(); }
  const memory = new SecretsAudit({ database: ':memory:' });
  memory.close();
});
