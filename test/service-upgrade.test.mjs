import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, symlinkSync, realpathSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { BackendStore } from '../src/backend-store.mjs';
import { NodeJournal } from '../src/node-journal.mjs';
import { serviceUpgrade, installationStatus, installCliRelease } from '../src/service-upgrade.mjs';
import { parseManagedUnit } from '../src/managed-service-unit.mjs';
import { pluginUpgradeFiles } from '../src/upgrade-plugin.mjs';
import { compatibility, releaseInfo } from '../src/release-info.mjs';
import { readOpenCodeConfig } from '../src/opencode-config-file.mjs';
import { serviceIdentity, identityFingerprint } from '../src/upgrade-safety.mjs';
import { DatabaseSync } from 'node:sqlite';
import { maintenanceCli } from '../src/upgrade-cli.mjs';
import { writePrivateJson } from '../src/private-files.mjs';

function fixture(t, { from = '0.2.1-rc4', to = '0.2.1', contract = compatibility, previousContract = contract } = {}) {
  const root = mkdtempSync('/tmp/opencode/upgrade-');
  const backend = join(root, 'backend'), node = join(root, 'node'), config = join(root, 'config'), bin = join(root, 'bin'), units = join(root, 'units');
  mkdirSync(backend, { recursive: true, mode: 0o700 });
  for (const directory of [node, config, bin, units]) mkdirSync(directory);
  const makePackage = (version, relayCompatibility) => {
    const directory = join(root, `release ${version}`); mkdirSync(join(directory, 'src'), { recursive: true });
    mkdirSync(join(directory, 'packages/opencode-relay'), { recursive: true });
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'herdr-relay', version, ...(relayCompatibility ? { relayCompatibility } : {}) }));
    for (const file of ['cli.mjs', 'backend-cli.mjs', 'node-cli.mjs']) writeFileSync(join(directory, 'src', file), '#!/usr/bin/env node\n');
    writeFileSync(join(directory, 'packages/opencode-relay/package.json'), JSON.stringify({ name: '@herdr/relay-opencode', version }));
    return directory;
  };
  const previous = makePackage(from, previousContract), candidate = makePackage(to, contract);
  symlinkSync(join(previous, 'src/cli.mjs'), join(bin, 'herdr-relay'));
  const store = new BackendStore(join(backend, 'backend.sqlite'));
  const ownerToken = store.bootstrap().token, owner = store.authenticate(ownerToken);
  writeFileSync(join(backend, 'owner.json'), JSON.stringify({ token: ownerToken }), { mode: 0o600 });
  const journal = new NodeJournal(join(node, 'node.sqlite'), { nodeId: 'test-node', instanceId: store.instance });
  const nodeConfig = join(node, 'node.json');
  writeFileSync(nodeConfig, JSON.stringify({ identityVersion: 2, nodeId: 'test-node', stateDirectory: node,
    backend: { url: 'http://127.0.0.1:3210', token: 'private-daemon-token' }, bindings: [] }), { mode: 0o600 });
  writeFileSync(join(node, 'backend-instance.json'), JSON.stringify({ instanceId: store.instance }), { mode: 0o600 });
  writeFileSync(join(node, 'operator.json'), JSON.stringify({ token: 'private-operator-token' }), { mode: 0o600 });
  const serverConfig = join(config, 'opencode.jsonc'), terminalConfig = join(config, 'cli.json');
  writeFileSync(serverConfig, `// Keep this comment\n{"model":"unchanged/model","plugins":[{"package":${JSON.stringify(join(previous, 'packages/opencode-relay'))},"options":{"workerDirectory":${JSON.stringify(node)}}}]}\n`);
  writeFileSync(terminalConfig, JSON.stringify({ theme: 'unchanged', plugins: [{ package: join(previous, 'packages/opencode-relay'),
    options: { ownerContextFile: join(node, 'operator.json'), notificationSessionId: 'ses_keep' } }] }));
  const states = new Map(), calls = [];
  for (const role of ['backend', 'node']) {
    const name = role === 'backend' ? 'herdr-relay-backend.service' : 'herdr-relay-node-test-node.service';
    const path = join(units, name), script = join(previous, 'src', `${role}-cli.mjs`);
    const args = role === 'backend' ? ['serve', '--state-dir', backend, '--port', '3210'] : ['--config', nodeConfig];
    writeFileSync(path, `# Managed by herdr-relay/scripts/install-native-${role}.mjs\n[Service]\nExecStart=${[process.execPath, script, ...args].map(v => JSON.stringify(v.replaceAll('%', '%%'))).join(' ')}\nRestart=on-failure\n`);
    states.set(name, { name, path, active: true, pid: role === 'backend' ? 100 : 200 });
  }
  const f = { root, backend, node, config, bin, previous, candidate, store, owner, journal, states, calls, nodeConfig, serverConfig, terminalConfig };
  f.manager = {
    inspect: async name => ({ ...states.get(name) }),
    stop: async name => { calls.push(['stop', name]); states.get(name).active = false; if (f.onStop) { const hook = f.onStop; f.onStop = null; hook(); } },
    start: async name => { calls.push(['start', name]); states.get(name).active = true; states.get(name).pid++; },
    reload: async () => { calls.push(['reload']); },
  };
  f.dependencies = { manager: f.manager, stageRelease: async () => ({ directory: candidate, version: to, auditVerified: true }), healthAttempts: 1, healthDelay: 0,
    installSkills: () => ({ state: 'skills_current' }), installHerdrPanel: async () => ({ state: 'herdr_skipped', complete: true }),
    health: async (service, unit, manager, paused, required) => {
      assert.equal((await manager.inspect(service.name)).active, service.active);
      const candidateRequired = required && unit.release.directory === candidate;
      if (f.failHealth && candidateRequired) throw Error('candidate failed');
      if (f.onHealth) f.onHealth(service, unit, paused, candidateRequired);
    } };
  f.input = { services: ['backend', 'node'], version: to, key: 'test-upgrade', nodeConfig,
    directory: join(root, 'upgrades'), configDirectory: config, binDirectory: bin };
  f.apply = extra => serviceUpgrade({ ...f.input, apply: true, ...extra }, f.dependencies);
  f.operation = id => join(root, 'upgrades/operations', id);
  t.after(() => { journal.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return f;
}

test('database schema mismatch refuses downgrade or implicit migration before any service stop', async t => {
  const f = fixture(t), manifest = join(f.candidate, 'package.json'), value = JSON.parse(readFileSync(manifest, 'utf8'));
  writeFileSync(manifest, JSON.stringify({ ...value, relayCompatibility: { ...compatibility, backendSchema: 1 } }));
  await assert.rejects(f.apply(), { code: 'upgrade_incompatible' });
  assert.equal(f.calls.some(([action]) => action === 'stop'), false);
});

test('older code is refused while new admission work exists, but settled history does not block a code switch', async t => {
  const f = fixture(t), request = { id: 'new-preparation', revision: 1, state: 'waiting_capacity', admissionRequired: true, admission: { protocol: 1, state: 'waiting' } };
  f.store.save('provision_request', request);
  await assert.rejects(f.apply(), { code: 'upgrade_interactive_protocol_required' });
  assert.equal(f.calls.some(([action]) => action === 'stop'), false);
  f.store.save('provision_request', { ...request, revision: 2, state: 'cancelled', admission: { protocol: 1, state: 'released' } });
  assert.equal((await f.apply()).state, 'committed');
  assert.equal(f.store.get('provision_request', request.id).state, 'cancelled');
});

test('protocol-aware candidate preserves active admission work without making unrelated activity an upgrade blocker', async t => {
  const f = fixture(t), path = join(f.candidate, 'package.json'), manifest = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...manifest, relayCompatibility: { ...compatibility, interactiveProvisioning: 1 } }));
  f.store.save('provision_request', { id: 'new-preparation', revision: 1, state: 'waiting_capacity', admissionRequired: true, admission: { protocol: 1, state: 'waiting' } });
  assert.equal((await f.apply()).state, 'committed');
  assert.equal(f.store.get('provision_request', 'new-preparation').state, 'waiting_capacity');
});

test('rollback to a pre-admission release refuses new reservations before stopping current services', async t => {
  const f = fixture(t), path = join(f.candidate, 'package.json'), manifest = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...manifest, relayCompatibility: { ...compatibility, interactiveProvisioning: 1 } }));
  const result = await f.apply(), calls = f.calls.length;
  const request = { id: 'new-preparation', revision: 1, state: 'cancelled', admissionRequired: true, admission: { protocol: 1, state: 'reserved' } };
  f.store.save('provision_request', request);
  await assert.rejects(serviceUpgrade({ rollback: result.operationId, directory: f.input.directory, apply: true }, f.dependencies), { code: 'upgrade_interactive_protocol_required' });
  assert.equal(f.calls.length, calls); assert.equal(realpathSync(join(f.bin, 'herdr-relay')), join(f.candidate, 'src/cli.mjs'));
  f.store.save('provision_request', { ...request, revision: 2, admission: { protocol: 1, state: 'released' } });
  assert.equal((await serviceUpgrade({ rollback: result.operationId, directory: f.input.directory, apply: true }, f.dependencies)).state, 'rolled_back');
});

test('rollback to 1.1.0 refuses waiting scheduled delegation until the occurrence settles', async t => {
  const { scheduledDelegation, ...base } = compatibility;
  const previousContract = { ...base, interactiveProvisioning: 1, agentDeletion: 1, collaboration: 1 };
  const f = fixture(t, { from: '1.1.0', to: '1.2.0', previousContract, contract: { ...previousContract, scheduledDelegation } });
  const result = await f.apply(), calls = f.calls.length;
  const occurrence = { id: 'occurrence', scheduleId: 'schedule', state: 'waiting_continuation' };
  f.journal.db.prepare('INSERT INTO occurrences VALUES (?,?,?,?)').run(occurrence.id, occurrence.scheduleId, occurrence.state, JSON.stringify(occurrence));
  const rollback = () => serviceUpgrade({ rollback: result.operationId, directory: f.input.directory, apply: true }, f.dependencies);
  await assert.rejects(rollback(), { code: 'upgrade_scheduled_delegation_protocol_required', status: 409 });
  assert.equal(f.calls.length, calls);
  assert.equal(realpathSync(join(f.bin, 'herdr-relay')), join(f.candidate, 'src/cli.mjs'));
  const update = state => f.journal.db.prepare('UPDATE occurrences SET state=?,data=? WHERE id=?')
    .run(state, JSON.stringify({ ...occurrence, state }), occurrence.id);
  update('completed');
  f.onStop = () => update('waiting_continuation');
  await assert.rejects(rollback(), { code: 'upgrade_scheduled_delegation_protocol_required', status: 409 });
  assert.ok([...f.states.values()].every(state => state.active));
  assert.equal(realpathSync(join(f.bin, 'herdr-relay')), join(f.candidate, 'src/cli.mjs'));
  update('completed');
  assert.equal((await rollback()).state, 'rolled_back');
  assert.equal(realpathSync(join(f.bin, 'herdr-relay')), join(f.previous, 'src/cli.mjs'));
});

for (const [label, active] of [
  ['taskless execution allowed to delegate', { state: 'accepted', allowDelegation: true }],
  ['taskless execution waiting for continuation', { state: 'waiting_children' }],
  ['grantless agent-reviewed child', { state: 'in_review', taskId: 'task', parentExecutionId: 'parent', reviewPolicy: 'agent' }],
]) test(`backend-only rollback to 1.1.0 fences a live ${label} until settlement`, async t => {
  const { scheduledDelegation, ...base } = compatibility;
  const previousContract = { ...base, interactiveProvisioning: 1, agentDeletion: 1, collaboration: 1 };
  const f = fixture(t, { from: '1.1.0', to: '1.2.0', previousContract, contract: { ...previousContract, scheduledDelegation } });
  const node = f.states.get('herdr-relay-node-test-node.service'), nodePid = node.pid;
  const result = await f.apply({ services: ['backend'] });
  assert.deepEqual(result.services, ['backend']);
  const calls = f.calls.length;
  const save = execution => f.store.save('execution', { id: 'active', revision: 1, ...execution });
  const rollback = (apply = true) => serviceUpgrade({ rollback: result.operationId, directory: f.input.directory, apply }, f.dependencies);
  const blocked = { code: 'upgrade_scheduled_delegation_protocol_required', status: 409 };
  save(active);
  await assert.rejects(rollback(false), blocked);
  await assert.rejects(rollback(), blocked);
  assert.equal(f.calls.length, calls);
  assert.equal(realpathSync(join(f.bin, 'herdr-relay')), join(f.candidate, 'src/cli.mjs'));

  save({ ...active, state: 'completed' });
  f.onStop = () => save(active);
  await assert.rejects(rollback(), blocked);
  assert.ok(f.states.get('herdr-relay-backend.service').active);
  assert.equal(realpathSync(join(f.bin, 'herdr-relay')), join(f.candidate, 'src/cli.mjs'));

  save({ ...active, state: 'completed' });
  f.store.save('execution', { id: 'compatible-review', revision: 1, state: 'in_review', taskId: 'task', reviewPolicy: 'agent', reviewGrantId: 'grant' });
  f.store.save('execution', { id: 'compatible-parent', revision: 1, state: 'waiting_children', taskId: 'task', allowDelegation: true });
  assert.equal((await rollback()).state, 'rolled_back');
  assert.equal(realpathSync(join(f.bin, 'herdr-relay')), join(f.previous, 'src/cli.mjs'));
  assert.equal(f.store.get('execution', 'active').state, 'completed');
  assert.equal(node.pid, nodePid);
});

test('a repair approval pending on the coordinating node fences a downgrade without affecting other work', async t => {
  const f = fixture(t);
  f.journal.db.prepare('INSERT INTO cached_entities VALUES (?,?,?)').run('grant_request', 'repair', JSON.stringify({
    entity: { id: 'repair', kind: 'interactive_repair', state: 'awaiting_approval' } }));
  await assert.rejects(f.apply(), { code: 'upgrade_interactive_protocol_required' });
  assert.equal(f.calls.some(([action]) => action === 'stop'), false);
});

test('a racing admission request refuses rollback after stop and restores the current supervisors without changing pointers', async t => {
  const f = fixture(t), path = join(f.candidate, 'package.json'), manifest = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...manifest, relayCompatibility: { ...compatibility, interactiveProvisioning: 1 } }));
  const result = await f.apply();
  f.onStop = () => f.store.save('provision_request', { id: 'racing-preparation', revision: 1, state: 'requested', admissionRequired: true,
    admission: { protocol: 1, state: 'required' } });
  await assert.rejects(serviceUpgrade({ rollback: result.operationId, directory: f.input.directory, apply: true }, f.dependencies),
    { code: 'upgrade_interactive_protocol_required' });
  assert.equal(realpathSync(join(f.bin, 'herdr-relay')), join(f.candidate, 'src/cli.mjs'));
  assert.ok([...f.states.values()].every(state => state.active));
  const record = JSON.parse(readFileSync(join(f.operation(result.operationId), 'operation.json'), 'utf8'));
  assert.equal(record.phase, 'committed'); assert.equal(record.rollbackFailureCode, 'upgrade_interactive_protocol_required');
  assert.equal(f.store.get('provision_request', 'racing-preparation').state, 'requested');
});

test('pre-RC4 sources and schema-1 state are refused before staging or stopping services', async t => {
  const f = fixture(t), manifest = join(f.previous, 'package.json'), value = JSON.parse(readFileSync(manifest));
  writeFileSync(manifest, JSON.stringify({ ...value, version: '0.2.1-rc3' }));
  await assert.rejects(f.apply(), { code: 'upgrade_incompatible' });
  writeFileSync(manifest, JSON.stringify(value));
  f.store.db.exec('PRAGMA user_version=1');
  await assert.rejects(f.apply(), { code: 'upgrade_incompatible' });
  assert.equal(f.calls.length, 0);
  assert.equal(realpathSync(join(f.bin, 'herdr-relay')), join(f.previous, 'src/cli.mjs'));
});

test('release compatibility metadata is mandatory even for RC4', t => {
  const f = fixture(t), path = join(f.previous, 'package.json'), manifest = JSON.parse(readFileSync(path));
  delete manifest.relayCompatibility; writeFileSync(path, JSON.stringify(manifest));
  assert.throws(() => releaseInfo(f.previous), { code: 'upgrade_incompatible' });
});

test('managed service parsing preserves quoted paths, port, runtime executable and state while changing release only', t => {
  const f = fixture(t), service = f.states.get('herdr-relay-backend.service');
  const before = readFileSync(service.path, 'utf8'), unit = parseManagedUnit(before, 'backend');
  assert.equal(unit.release.version, '0.2.1-rc4'); assert.equal(unit.statePath, f.backend);
  const after = parseManagedUnit(unit.replace(f.candidate), 'backend');
  assert.equal(after.release.version, '0.2.1'); assert.deepEqual(after.args.slice(2), unit.args.slice(2));
  assert.equal(after.args[0], process.execPath);
  assert.throws(() => parseManagedUnit(before.replace('# Managed', '# Unmanaged'), 'backend'), { code: 'unmanaged_service' });
  assert.throws(() => releaseInfo(fixture(t).root));
});

test('generated worker index key reordering during service restart does not block upgrade or compatible rollback', async t => {
  const f = fixture(t), index = join(f.node, 'worker-index.json');
  writeFileSync(index, '{"nodeId":"test-node","sessions":{"ses_a":"a","ses_b":"b"}}');
  f.onHealth = service => { if (service.role === 'node') writeFileSync(index, '{"sessions":{"ses_b":"b","ses_a":"a"},"nodeId":"test-node"}'); };
  const result = await f.apply(); assert.equal(result.state, 'committed');
  const record = JSON.parse(readFileSync(join(f.operation(result.operationId), 'operation.json'), 'utf8'));
  assert.ok(record.services.every(s => s.identityFingerprintVersion === 3));
  const rollback = await serviceUpgrade({ rollback: result.operationId, directory: f.input.directory, apply: true }, f.dependencies);
  assert.equal(rollback.state, 'rolled_back');
});

test('retained operation records without a fingerprint version still use their original byte-level guard', async t => {
  const f = fixture(t);
  writeFileSync(join(f.node, 'worker-index.json'), '{"nodeId":"test-node","sessions":{}}');
  const result = await f.apply(), path = join(f.operation(result.operationId), 'operation.json');
  const record = JSON.parse(readFileSync(path, 'utf8'));
  for (const service of record.services) {
    delete service.identityFingerprintVersion;
    const unit = parseManagedUnit(readFileSync(service.unitPath, 'utf8'), service.role);
    service.identityFingerprint = identityFingerprint(serviceIdentity(unit), 1);
  }
  writeFileSync(path, JSON.stringify(record));
  const rollback = await serviceUpgrade({ rollback: result.operationId, directory: f.input.directory, apply: true }, f.dependencies);
  assert.equal(rollback.state, 'rolled_back');
});

test('compatible rollback verifies the restored node is unpaused before reporting success', async t => {
  const f = fixture(t), result = await f.apply(), observations = [];
  f.onHealth = (service, unit, paused, required) => observations.push({ role: service.role, paused, required });
  await serviceUpgrade({ rollback: result.operationId, directory: f.input.directory, apply: true }, f.dependencies);
  assert.deepEqual(observations.filter(o => o.role === 'node').map(o => o.paused), [true, false]);
  assert.ok(observations.every(o => o.required === false));
});

test('plan stages a compatible release without stopping services, changing configuration or activating a CLI', async t => {
  const f = fixture(t), original = readFileSync(f.serverConfig, 'utf8');
  const plan = await serviceUpgrade(f.input, f.dependencies);
  assert.equal(plan.state, 'upgrade_plan'); assert.equal(plan.pluginConfigurationReload, true);
  assert.equal(f.calls.length, 0); assert.equal(readFileSync(f.serverConfig, 'utf8'), original);
  assert.equal(realpathSync(join(f.bin, 'herdr-relay')), join(f.previous, 'src/cli.mjs'));
  assert.equal(existsSync(f.operation(plan.operationId)), false);
});

test('upgrade switches backend/node/plugin/CLI together and preserves all identity/configuration bytes and task data', async t => {
  const f = fixture(t), configBefore = readFileSync(f.nodeConfig), ownerBefore = readFileSync(join(f.backend, 'owner.json'));
  f.store.command(f.owner, { key: 'task', action: 'task.create', payload: { id: 'task', title: 'Keep me' } });
  const result = await f.apply();
  assert.equal(result.state, 'committed'); assert.equal(result.identitiesPreserved, true); assert.equal(result.databasesRestored, false);
  assert.deepEqual(readFileSync(f.nodeConfig), configBefore); assert.deepEqual(readFileSync(join(f.backend, 'owner.json')), ownerBefore);
  assert.equal(f.store.get('task', 'task').title, 'Keep me');
  assert.equal(realpathSync(join(f.bin, 'herdr-relay')), join(f.candidate, 'src/cli.mjs'));
  assert.match(readFileSync(f.serverConfig, 'utf8'), /Keep this comment/);
  const terminal = readOpenCodeConfig(f.terminalConfig).value;
  assert.equal(terminal.theme, 'unchanged'); assert.equal(terminal.plugins[0].options.notificationSessionId, 'ses_keep');
  assert.equal(terminal.plugins[0].options.ownerContextFile, join(f.node, 'operator.json'));
  for (const role of ['backend', 'node']) {
    assert.equal(existsSync(join(f.operation(result.operationId), `${role}-before-upgrade.sqlite`)), true);
    assert.equal(existsSync(join(f[role], 'maintenance.json')), false);
  }
  assert.deepEqual(f.calls.filter(c => c[0] === 'stop').map(c => c[1]), ['herdr-relay-node-test-node.service', 'herdr-relay-backend.service']);
  assert.deepEqual(f.calls.filter(c => c[0] === 'start').map(c => c[1]), ['herdr-relay-backend.service', 'herdr-relay-node-test-node.service']);
  assert.equal(f.calls.some(c => String(c).includes('opencode')), false);
  const count = f.calls.length;
  assert.equal((await f.apply()).replayed, true); assert.equal(f.calls.length, count);
  await assert.rejects(f.apply({ version: '0.2.2' }), { code: 'operation_conflict' });
});

test('an upgrade validates each source once before stopping, uses checksum backups and keeps health/status out of full-database scans', async t => {
  const f = fixture(t), checks = [], progress = [], prepare = DatabaseSync.prototype.prepare;
  f.dependencies.progress = value => {
    progress.push(value);
    if (value.operationId) {
      const record = JSON.parse(readFileSync(join(f.operation(value.operationId), 'operation.json')));
      assert.equal(record.progress.step, value.step); assert.equal(record.progress.role, value.role);
    }
  };
  DatabaseSync.prototype.prepare = function (sql) {
    if (/PRAGMA\s+(quick_check|integrity_check)/i.test(sql)) checks.push({ sql, beforeStop: !f.calls.some(([action]) => action === 'stop') });
    return prepare.call(this, sql);
  };
  try {
    const result = await f.apply();
    await installationStatus({ nodeConfig: f.nodeConfig }, { manager: f.manager });
    assert.equal(checks.length, 2); assert.ok(checks.every(check => check.beforeStop && check.sql === 'PRAGMA quick_check(1)'));
    for (const role of ['backend', 'node']) {
      for (const step of ['source_quick_check', 'sqlite_snapshot', 'backup_copy', 'backup_checksum']) assert.ok(progress.some(value => value.role === role && value.step === step));
      const receipt = JSON.parse(readFileSync(join(f.operation(result.operationId), `${role}-before-upgrade.sqlite.verification.json`)));
      assert.match(receipt.sha256, /^[a-f0-9]{64}$/); assert.equal(receipt.identity.instanceId, f.store.instance);
    }
    assert.equal(JSON.parse(readFileSync(join(f.operation(result.operationId), 'operation.json'))).progress, null);
  } finally { DatabaseSync.prototype.prepare = prepare; }
});

test('fast post-stop identity checks still refuse a changed database instance without switching code or recreating state', async t => {
  const f = fixture(t), unit = f.states.get('herdr-relay-backend.service'), before = readFileSync(unit.path);
  f.onStop = () => f.store.db.prepare("UPDATE settings SET value='changed-instance' WHERE key='instance'").run();
  await assert.rejects(f.apply(), { code: 'upgrade_recovery_required' });
  assert.deepEqual(readFileSync(unit.path), before);
  assert.equal(f.store.db.prepare("SELECT value FROM settings WHERE key='instance'").get().value, 'changed-instance');
  assert.equal(realpathSync(join(f.bin, 'herdr-relay')), join(f.previous, 'src/cli.mjs'));
});

test('structural database corruption is still refused by preflight before any service is stopped', async t => {
  const f = fixture(t);
  f.store.db.exec('CREATE TABLE corrupt_fixture (data BLOB); INSERT INTO corrupt_fixture VALUES (zeroblob(8192)); PRAGMA wal_checkpoint(TRUNCATE)');
  const page = f.store.db.prepare("SELECT rootpage FROM sqlite_master WHERE name='corrupt_fixture'").get().rootpage;
  const pageSize = f.store.db.prepare('PRAGMA page_size').get().page_size;
  const path = join(f.backend, 'backend.sqlite'), bytes = readFileSync(path);
  bytes[(page - 1) * pageSize] = 0; writeFileSync(path, bytes);
  await assert.rejects(f.apply());
  assert.equal(f.calls.some(([action]) => action === 'stop'), false);
  assert.ok([...f.states.values()].every(state => state.active));
});

test('public upgrade CLI reports actual progress on stderr while preserving one JSON result on stdout and progress in status', async t => {
  const f = fixture(t), out = [], errors = [], log = console.log, error = console.error;
  console.log = value => out.push(value); console.error = value => errors.push(value);
  try {
    await maintenanceCli(['upgrade', '--services', 'both', '--version', f.input.version, '--key', f.input.key, '--apply',
      '--config', f.nodeConfig, '--upgrade-dir', f.input.directory, '--config-dir', f.config, '--bin-dir', f.bin], f.dependencies);
    assert.equal(out.length, 1);
    const result = JSON.parse(out[0]); assert.equal(result.state, 'committed');
    const events = errors.map(value => JSON.parse(value));
    assert.ok(events.some(value => value.step === 'backup_copy' && value.totalBytes > 0));
    assert.ok(events.some(value => value.step === 'backup_checksum' && value.bytes === value.totalBytes));
    assert.ok(events.every(value => value.maintenance === 'upgrade' && !JSON.stringify(value).includes('token')));
    const path = join(f.operation(result.operationId), 'operation.json'), record = JSON.parse(readFileSync(path));
    const progress = { role: 'backend', step: 'backup_checksum', bytes: 4096, totalBytes: 8192, updatedAt: record.updatedAt };
    writeFileSync(path, JSON.stringify({ ...record, progress }));
    await maintenanceCli(['upgrade', 'status', result.operationId, '--upgrade-dir', f.input.directory], f.dependencies);
    assert.deepEqual(JSON.parse(out.at(-1)).operations[0].progress, progress);
  } finally { console.log = log; console.error = error; }
});

test('rollback preview remains read-only and does not rescan whole databases', async t => {
  const f = fixture(t), result = await f.apply(), path = join(f.operation(result.operationId), 'operation.json');
  const before = readFileSync(path), calls = f.calls.length, prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql) {
    assert.doesNotMatch(sql, /PRAGMA\s+(quick_check|integrity_check)/i);
    return prepare.call(this, sql);
  };
  try {
    const preview = await serviceUpgrade({ rollback: result.operationId, directory: f.input.directory }, f.dependencies);
    assert.equal(preview.state, 'rollback_plan'); assert.deepEqual(readFileSync(path), before); assert.equal(f.calls.length, calls);
  } finally { DatabaseSync.prototype.prepare = prepare; }
});

test('upgrade planning and a completed rollback retry do not perform whole-database verification', async t => {
  const f = fixture(t), prepare = DatabaseSync.prototype.prepare;
  const forbidScans = function (sql) { assert.doesNotMatch(sql, /PRAGMA\s+(quick_check|integrity_check)/i); return prepare.call(this, sql); };
  DatabaseSync.prototype.prepare = forbidScans;
  try { assert.equal((await serviceUpgrade(f.input, f.dependencies)).sourceIntegrityCheck, 'on_apply'); }
  finally { DatabaseSync.prototype.prepare = prepare; }
  const result = await f.apply();
  await serviceUpgrade({ rollback: result.operationId, directory: f.input.directory, apply: true }, f.dependencies);
  const calls = f.calls.length;
  DatabaseSync.prototype.prepare = forbidScans;
  try {
    assert.equal((await serviceUpgrade({ rollback: result.operationId, directory: f.input.directory, apply: true }, f.dependencies)).replayed, true);
    assert.equal(f.calls.length, calls);
  } finally { DatabaseSync.prototype.prepare = prepare; }
});

test('node-only upgrade needs no backend-root credential and does not restart the backend', async t => {
  const f = fixture(t); rmSync(join(f.backend, 'owner.json'));
  const result = await f.apply({ services: ['node'] });
  assert.deepEqual(result.services, ['node']); assert.ok(f.calls.every(c => c[1] !== 'herdr-relay-backend.service'));
  const status = await installationStatus({ services: ['node'], nodeConfig: f.nodeConfig }, { manager: f.manager });
  assert.equal(status.services[0].version, '0.2.1'); assert.equal(status.services[0].nodeId, 'test-node');
});

test('backend-only upgrade neither reads node credentials nor rewrites node/plugin configuration', async t => {
  const f = fixture(t), before = readFileSync(f.serverConfig, 'utf8'); rmSync(f.nodeConfig);
  const result = await f.apply({ services: ['backend'] });
  assert.deepEqual(result.services, ['backend']); assert.ok(f.calls.every(c => c[1] !== 'herdr-relay-node-test-node.service'));
  assert.equal(readFileSync(f.serverConfig, 'utf8'), before);
});

test('release install activates one verified public CLI without service changes and removes only the package-owned SSH executable', async t => {
  const f = fixture(t); writeFileSync(join(f.previous, 'src/remote.mjs'), '// retired');
  symlinkSync(join(f.previous, 'src/remote.mjs'), join(f.bin, 'herdr-relay-remote'));
  const request = { version: '0.2.1', directory: f.input.directory, binDirectory: f.bin };
  const result = await installCliRelease(request, f.dependencies);
  assert.equal(result.servicesChanged, false); assert.equal(result.state, 'cli_activated'); assert.equal(result.complete, true); assert.equal(f.calls.length, 0);
  assert.equal(existsSync(join(f.bin, 'herdr-relay-remote')), false);
  assert.equal(realpathSync(join(f.bin, 'herdr-relay')), join(f.candidate, 'src/cli.mjs'));
  await installCliRelease(request, f.dependencies); assert.equal(f.calls.length, 0);
  writeFileSync(join(f.bin, 'herdr-relay-remote'), '# unrelated user wrapper');
  await installCliRelease(request, f.dependencies);
  assert.equal(readFileSync(join(f.bin, 'herdr-relay-remote'), 'utf8'), '# unrelated user wrapper');
});

test('release install sets up skills and Herdr from the activated verified package without editing OpenCode plugin configuration', async t => {
  const f = fixture(t), before = readFileSync(f.serverConfig, 'utf8'), localCalls = [];
  f.dependencies.installSkills = input => {
    assert.deepEqual(input, { sourceDirectory: f.candidate, configDirectory: f.config });
    assert.equal(realpathSync(join(f.bin, 'herdr-relay')), join(f.candidate, 'src/cli.mjs'));
    localCalls.push('skills'); return { state: 'skills_installed' };
  };
  f.dependencies.installHerdrPanel = async input => {
    assert.deepEqual(input, { sourceDirectory: f.candidate, herdrConfig: '/fixture/herdr.toml', skip: false });
    localCalls.push('herdr'); return { state: 'herdr_installed', complete: true };
  };
  const result = await installCliRelease({ ...f.input, herdrConfig: '/fixture/herdr.toml', skipHerdr: false }, f.dependencies);
  assert.equal(result.complete, true); assert.deepEqual(localCalls, ['skills', 'herdr']);
  assert.equal(readFileSync(f.serverConfig, 'utf8'), before); assert.equal(f.calls.length, 0);
});

test('release setup retains the install lock through Herdr configuration so concurrent installs cannot leave stale links', async t => {
  const f = fixture(t);
  let entered, finish;
  const reachedHerdr = new Promise(resolve => { entered = resolve; }), completeHerdr = new Promise(resolve => { finish = resolve; });
  f.dependencies.installHerdrPanel = async () => { entered(); await completeHerdr; return { state: 'herdr_installed', complete: true }; };
  const installing = installCliRelease(f.input, f.dependencies);
  try {
    await reachedHerdr;
    await assert.rejects(installCliRelease(f.input, f.dependencies), { code: 'already_running' });
  } finally { finish(); }
  assert.equal((await installing).complete, true); assert.equal(f.calls.length, 0);
});

test('local setup failures retain CLI activation evidence and report incomplete setup without restarting services', async t => {
  const f = fixture(t);
  f.dependencies.installSkills = () => { throw Object.assign(Error('Fixture config conflict'), { code: 'skill_path_conflict' }); };
  const result = await installCliRelease(f.input, f.dependencies);
  assert.equal(result.state, 'cli_activated'); assert.equal(result.complete, false);
  assert.equal(result.skills.state, 'skill_setup_failed'); assert.equal(result.skills.code, 'skill_path_conflict');
  assert.equal(realpathSync(join(f.bin, 'herdr-relay')), join(f.candidate, 'src/cli.mjs')); assert.equal(f.calls.length, 0);
  f.dependencies.installSkills = () => ({ state: 'skills_current' });
  f.dependencies.installHerdrPanel = async () => ({ state: 'herdr_setup_failed', complete: false });
  assert.equal((await installCliRelease(f.input, f.dependencies)).complete, false);
});

test('an unfinished operation fences CLI-only activation too', async t => {
  const f = fixture(t), path = join(f.input.directory, 'operations/pending'); mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'operation.json'), JSON.stringify({ phase: 'switching' }));
  await assert.rejects(installCliRelease({ version: '0.2.1', directory: f.input.directory, binDirectory: f.bin }, f.dependencies), { code: 'upgrade_in_progress' });
  assert.equal(realpathSync(join(f.bin, 'herdr-relay')), join(f.previous, 'src/cli.mjs'));
});

test('a 1.1.0 to 1.2.0 upgrade applies both plugin configurations without inspecting OpenCode forms or availability', async t => {
  const f = fixture(t, { from: '1.1.0', to: '1.2.0',
    contract: { ...compatibility, interactiveProvisioning: 1, agentDeletion: 1, collaboration: 1 } });
  f.dependencies.nativeDecisions = () => assert.fail('Upgrade must not inspect OpenCode decisions');
  const result = await f.apply();
  assert.equal(result.state, 'committed'); assert.equal(result.pluginReloadDeferred, null);
  for (const path of [f.serverConfig, f.terminalConfig]) {
    assert.equal(readOpenCodeConfig(path).value.plugins[0].package, join(f.candidate, 'packages/opencode-relay'));
  }
  f.calls.length = 0;
  const resumed = await serviceUpgrade({ resume: result.operationId, directory: f.input.directory, apply: true }, f.dependencies);
  assert.equal(resumed.replayed, true); assert.equal(resumed.pluginReloadDeferred, null); assert.equal(f.calls.length, 0);
});

for (const direction of ['forward', 'rollback']) test(`resume completes a 1.1.0 deferred plugin update (${direction}) without restarting services`, async t => {
  const f = fixture(t, { from: '1.0.4', to: '1.1.0' });
  const { operationId } = await f.apply();
  const forward = direction === 'forward', phase = forward ? 'committed' : 'rolled_back';
  if (!forward) await serviceUpgrade({ rollback: operationId, directory: f.input.directory, apply: true }, f.dependencies);
  const operationPath = f.operation(operationId), receiptPath = join(operationPath, 'operation.json');
  const readReceipt = () => JSON.parse(readFileSync(receiptPath, 'utf8'));
  const receipt = readReceipt(), deferred = { direction, reason: 'upgrade_pending_decisions' };
  assert.equal(receipt.phase, phase);
  // Recreate the 1.1.0 record: the services and CLI switched but the plugin files did not.
  writePrivateJson(receiptPath, { ...receipt, deferredPluginReload: deferred });
  const plugins = receipt.files.filter(file => file.kind === 'plugin');
  assert.deepEqual(plugins.map(file => file.path), [f.serverConfig, f.terminalConfig]);
  const bytes = file => readFileSync(file.path, 'utf8');
  const saved = (file, side) => readFileSync(join(operationPath, file[`${side}File`]), 'utf8');
  const original = plugins.map(file => saved(file, forward ? 'before' : 'after'));
  const target = plugins.map(file => saved(file, forward ? 'after' : 'before'));
  plugins.forEach((file, i) => writeFileSync(file.path, original[i]));
  f.calls.length = 0;
  f.dependencies.nativeDecisions = () => assert.fail('Legacy recovery must not inspect OpenCode decisions');

  let output;
  t.mock.method(console, 'log', value => { output = JSON.parse(value); });
  const cli = async (command, ...args) => {
    await maintenanceCli(['upgrade', command, operationId, '--upgrade-dir', f.input.directory, ...args], f.dependencies);
    return output;
  };
  assert.deepEqual((await cli('status')).operations[0].pluginReloadDeferred, deferred);
  await assert.rejects(cli('resume'), { code: 'invalid_request' });

  // Both fences must refuse the update without touching either file or clearing the receipt.
  const edited = original[1] + '\n';
  writeFileSync(f.terminalConfig, edited);
  await assert.rejects(cli('resume', '--apply'), { code: 'upgrade_configuration_changed' });
  assert.deepEqual(plugins.map(bytes), [original[0], edited]);
  writeFileSync(f.terminalConfig, original[1]);
  rmSync(receipt.cli.path); symlinkSync(forward ? receipt.cli.before : receipt.cli.after, receipt.cli.path);
  await assert.rejects(cli('resume', '--apply'), { code: 'upgrade_superseded' });
  assert.deepEqual(plugins.map(bytes), original);
  assert.deepEqual(readReceipt().deferredPluginReload, deferred);
  rmSync(receipt.cli.path); symlinkSync(forward ? receipt.cli.after : receipt.cli.before, receipt.cli.path);

  assert.deepEqual(await cli('resume', '--apply'), { state: phase, operationId, pluginReloadDeferred: null, servicesRestarted: false });
  assert.deepEqual(plugins.map(bytes), target);
  const release = forward ? f.candidate : f.previous;
  for (const file of plugins) assert.equal(readOpenCodeConfig(file.path).value.plugins[0].package, join(release, 'packages/opencode-relay'));
  assert.equal(readReceipt().deferredPluginReload, null);
  assert.equal((await cli('status')).operations[0].pluginReloadDeferred, null);
  assert.equal((await cli('resume', '--apply')).replayed, true);
  assert.deepEqual(f.calls, []);
});

test('one resume commits an interrupted 1.1.0 activation only after applying both deferred plugin files', async t => {
  const f = fixture(t, { from: '1.1.0', to: '1.2.0' });
  const { operationId } = await f.apply();
  const operationPath = f.operation(operationId), receiptPath = join(operationPath, 'operation.json');
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  const deferred = { direction: 'forward', reason: 'upgrade_pending_decisions' };
  // The legacy writer moved the units and CLI, then stopped before committing.
  writePrivateJson(receiptPath, { ...receipt, phase: 'activating', deferredPluginReload: deferred });
  for (const file of receipt.files.filter(file => file.kind === 'plugin')) {
    writeFileSync(file.path, readFileSync(join(operationPath, file.beforeFile)));
    assert.equal(readOpenCodeConfig(file.path).value.plugins[0].package, join(f.previous, 'packages/opencode-relay'));
  }
  f.calls.length = 0;
  const assertPluginsUpdated = () => {
    for (const path of [f.serverConfig, f.terminalConfig]) {
      assert.equal(readOpenCodeConfig(path).value.plugins[0].package, join(f.candidate, 'packages/opencode-relay'));
    }
  };
  f.onHealth = assertPluginsUpdated;
  let output;
  t.mock.method(console, 'log', value => { output = JSON.parse(value); });
  await maintenanceCli(['upgrade', 'resume', operationId, '--upgrade-dir', f.input.directory, '--apply'], f.dependencies);
  assert.equal(output.state, 'committed');
  assert.equal(output.pluginReloadDeferred, null);
  assertPluginsUpdated();
  const committed = JSON.parse(readFileSync(receiptPath, 'utf8'));
  assert.equal(committed.phase, 'committed');
  assert.equal(committed.deferredPluginReload, null);
  assert.deepEqual(f.calls, []);
});

test('compatible code upgrades preserve active/conflicted turns, pending publications and accepted backend work without requiring settlement', async t => {
  for (const state of ['observing', 'uncertain', 'conflict', 'admitted']) {
    const f = fixture(t); f.journal.save({ id: 'work', state, execution: { id: 'work', state: 'accepted' } });
    const before = f.journal.work('work'), result = await f.apply();
    assert.equal(result.state, 'committed'); assert.equal(result.maintenancePolicy, 'compatible_code_switch'); assert.deepEqual(f.journal.work('work'), before);
  }
  const f = fixture(t); f.journal.queue({ key: 'pending', action: 'task.create', payload: { id: 'task', title: 'Keep' } });
  const before = f.journal.db.prepare('SELECT * FROM outbox').get(); await f.apply(); assert.deepEqual(f.journal.db.prepare('SELECT * FROM outbox').get(), before);
  const backend = fixture(t); backend.store.save('execution', { id: 'active', revision: 1, state: 'accepted' });
  await backend.apply(); assert.equal(backend.store.get('execution', 'active').state, 'accepted');
});

test('a turn admitted by old code just before stop is preserved through compatible code switching', async t => {
  const f = fixture(t);
  f.onStop = () => f.journal.save({ id: 'race', state: 'observing', execution: { id: 'race', state: 'accepted' } });
  assert.equal((await f.apply()).state, 'committed');
  assert.ok([...f.states.values()].every(s => s.active)); assert.equal(f.journal.work('race').state, 'observing');
  assert.equal(realpathSync(join(f.bin, 'herdr-relay')), join(f.candidate, 'src/cli.mjs'));
});

test('failed candidate health rolls back service/plugin/CLI pointers without restoring any database', async t => {
  const f = fixture(t), before = readFileSync(f.serverConfig, 'utf8'); f.failHealth = true;
  await assert.rejects(f.apply(), { code: 'upgrade_rolled_back' });
  assert.equal(readFileSync(f.serverConfig, 'utf8'), before);
  assert.equal(realpathSync(join(f.bin, 'herdr-relay')), join(f.previous, 'src/cli.mjs'));
  assert.ok([...f.states.values()].every(s => s.active));
  assert.equal(f.store.instance, JSON.parse(readFileSync(join(f.node, 'backend-instance.json'))).instanceId);
});

test('compatible rollback retains work that started after activation rather than demanding cancellation', async t => {
  const f = fixture(t); let injected = false;
  f.onHealth = (_service, _unit, paused, required) => {
    if (required && !paused) {
      if (!injected) { f.journal.save({ id: 'new-turn', state: 'observing', execution: { id: 'new-turn', state: 'accepted' } }); injected = true; }
      throw Error('late health failure');
    }
  };
  await assert.rejects(f.apply(), { code: 'upgrade_rolled_back' });
  assert.ok([...f.states.values()].every(s => s.active));
  assert.equal(f.journal.work('new-turn').state, 'observing');
  assert.equal(f.calls.filter(c => c[0] === 'stop').length, 4);
  const operations = join(f.input.directory, 'operations');
  const id = (await import('node:fs')).readdirSync(operations)[0];
  const record = JSON.parse(readFileSync(join(operations, id, 'operation.json')));
  assert.equal(record.phase, 'rolled_back');
  assert.equal(f.journal.work('new-turn').state, 'observing');
});

test('explicit compatible rollback retains task edits made after upgrade and never restores an old snapshot', async t => {
  const f = fixture(t), result = await f.apply();
  f.store.command(f.owner, { key: 'after-upgrade', action: 'task.create', payload: { id: 'new-work', title: 'Do not erase this' } });
  const rollback = await serviceUpgrade({ rollback: result.operationId, directory: f.input.directory, apply: true }, f.dependencies);
  assert.equal(rollback.state, 'rolled_back'); assert.equal(rollback.databasesRestored, false);
  assert.equal(f.store.get('task', 'new-work').title, 'Do not erase this');
  assert.equal(realpathSync(join(f.bin, 'herdr-relay')), join(f.previous, 'src/cli.mjs'));
});

test('a turn racing explicit compatible rollback is retained without blocking the code change', async t => {
  const f = fixture(t), result = await f.apply();
  f.onStop = () => f.journal.save({ id: 'rollback-race', state: 'observing', execution: { id: 'rollback-race', state: 'accepted' } });
  assert.equal((await serviceUpgrade({ rollback: result.operationId, directory: f.input.directory, apply: true }, f.dependencies)).state, 'rolled_back');
  assert.ok([...f.states.values()].every(s => s.active));
  assert.equal(f.journal.work('rollback-race').state, 'observing');
  assert.equal(existsSync(join(f.node, 'maintenance.json')), false);
  assert.equal(realpathSync(join(f.bin, 'herdr-relay')), join(f.previous, 'src/cli.mjs'));
});

test('removed migration requests and saved migration operations fail without changing services', async t => {
  const f = fixture(t);
  await assert.rejects(f.apply({ migrateTaskReferences: true }), { code: 'invalid_request' });
  const result = await f.apply(), path = join(f.operation(result.operationId), 'operation.json');
  const record = JSON.parse(readFileSync(path));
  writeFileSync(path, JSON.stringify({ ...record, migrateTaskReferences: true }));
  f.calls.length = 0;
  await assert.rejects(serviceUpgrade({ resume: result.operationId, directory: f.input.directory, apply: true }, f.dependencies), { code: 'upgrade_incompatible' });
  await assert.rejects(serviceUpgrade({ rollback: result.operationId, directory: f.input.directory, apply: true }, f.dependencies), { code: 'upgrade_incompatible' });
  assert.equal(f.calls.length, 0);
});

test('process-only stop policy is loaded before stopping the old node, preserving independent native children', async t => {
  const f = fixture(t), node = f.states.get('herdr-relay-node-test-node.service');
  f.onStop = () => { assert.match(readFileSync(node.path, 'utf8'), /KillMode=process/); };
  await f.apply(); assert.match(readFileSync(node.path, 'utf8'), /KillMode=process/);
});

test('compatible upgrades permit concurrent enrolment/index growth but retain checks on existing credentials', async t => {
  const f = fixture(t); writeFileSync(join(f.node, 'worker-index.json'), '{"sessions":{}}');
  f.onStop = () => { writeFileSync(join(f.node, 'worker-new.json'), '{"token":"new legitimate worker"}'); writeFileSync(join(f.node, 'worker-index.json'), '{"sessions":{"new":"worker-new.json"}}'); };
  assert.equal((await f.apply()).state, 'committed');
  assert.match(readFileSync(join(f.node, 'worker-index.json'), 'utf8'), /worker-new/);
  const changed = fixture(t); changed.onStop = () => writeFileSync(join(changed.node, 'operator.json'), '{"token":"unexpected replacement"}');
  await assert.rejects(changed.apply(), error => ['upgrade_recovery_required', 'upgrade_rolled_back'].includes(error.code));
});

test('later user configuration edits fence rollback rather than being overwritten', async t => {
  const f = fixture(t), result = await f.apply();
  writeFileSync(f.serverConfig, '// New user edit\n' + readFileSync(f.serverConfig, 'utf8'));
  const calls = f.calls.length;
  await assert.rejects(serviceUpgrade({ rollback: result.operationId, directory: f.input.directory, apply: true }, f.dependencies), { code: 'upgrade_configuration_changed' });
  assert.match(readFileSync(f.serverConfig, 'utf8'), /New user edit/); assert.equal(f.calls.length, calls);
});

test('modified retained release files fence rollback instead of starting changed code', async t => {
  const f = fixture(t), result = await f.apply();
  writeFileSync(join(f.previous, 'src/node-cli.mjs'), '// unexpectedly changed');
  const count = f.calls.length;
  await assert.rejects(serviceUpgrade({ rollback: result.operationId, directory: f.input.directory, apply: true }, f.dependencies), { code: 'release_conflict' });
  assert.equal(f.calls.length, count);
});

test('persisted partial-switch recovery resumes the original operation without reinitialising identities', async t => {
  const f = fixture(t), result = await f.apply();
  const path = join(f.operation(result.operationId), 'operation.json'), record = JSON.parse(readFileSync(path));
  writeFileSync(path, JSON.stringify({ ...record, phase: 'switching' }));
  for (const state of f.states.values()) state.active = false;
  const resumed = await serviceUpgrade({ resume: result.operationId, directory: f.input.directory, apply: true }, f.dependencies);
  assert.equal(resumed.state, 'committed'); assert.equal(f.store.instance, record.services[0].instanceId);
  assert.equal((await serviceUpgrade({ resume: result.operationId, directory: f.input.directory, apply: true }, f.dependencies)).replayed, true);
});

test('incompatible release metadata fails before any service stop and stopped services stay stopped', async t => {
  const f = fixture(t), manifestPath = join(f.candidate, 'package.json'), manifest = JSON.parse(readFileSync(manifestPath));
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, relayCompatibility: { ...compatibility, nodeSchema: 2 } }));
  await assert.rejects(f.apply(), { code: 'upgrade_incompatible' }); assert.equal(f.calls.length, 0);
  writeFileSync(manifestPath, JSON.stringify(manifest));
  f.states.get('herdr-relay-node-test-node.service').active = false;
  await f.apply(); assert.equal(f.states.get('herdr-relay-node-test-node.service').active, false);
});
