import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { checkRelease } from '../scripts/check-release.mjs';

function input() {
  const version = '0.2.1';
  const lock = () => ({ version, packages: { '': { version } } });
  return { root: { version }, rootLock: lock(), plugin: { version }, pluginLock: lock(),
    manifest: `name = "herdr-relay"\nversion = "${version}"\n`, notesExist: true, tag: `v${version}` };
}

test('release metadata accepts aligned versions for a branch or exact version tag', () => {
  assert.deepEqual(checkRelease(input()), { version: '0.2.1', tag: 'v0.2.1' });
  assert.equal(checkRelease({ ...input(), tag: '' }).tag, null);
});

test('release metadata refuses mismatched tags, manifests, lockfiles and absent notes', () => {
  for (const update of [{ tag: 'v0.2.2' }, { manifest: 'version = "0.2.2"' }, { notesExist: false },
    { plugin: { version: '0.2.2' } }, { rootLock: { version: '0.2.2', packages: { '': { version: '0.2.2' } } } }]) {
    assert.throws(() => checkRelease({ ...input(), ...update }));
  }
});

const execute = promisify(execFile);
function evidenceFixture(t) {
  const root = mkdtempSync(join(process.env.RELAY_TEST_SCRATCH ?? '/tmp/opencode', 'release-evidence-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  const script = workflow.match(/^ {10}node --input-type=module <<'NODE'\n([\s\S]*?)^ {10}NODE$/m)?.[1].replace(/^ {10}/gm, '');
  assert.ok(script, 'Exercise the actual publication evidence gate without running publication');
  const hostChecks = ['installedTuiVerifications', 'installedCliBridgeVerifications', 'installedOwnerMessageVerifications', 'installedTaskAttachmentVerifications'];
  const packageChecks = ['nativeLifecycleVerification', 'nativeInboxReadVerification', 'nativeOwnerInboxVerification', 'upgradeBackupVerification'];
  const version = '1.1.0', sha256 = 'a'.repeat(64), artifact = `herdr-relay-${version}.tgz`;
  const report = { version, sha256, sourceCommit: 'fixture-commit', sourceTreeClean: true,
    releaseVerified: true, auditVerified: true, vulnerabilities: { total: 0 },
    ...Object.fromEntries(packageChecks.map(name => [name, { passed: true }])),
    ...Object.fromEntries(hostChecks.map(name => [name, [{ runtime: '2.5.1', passed: true }]])) };
  writeFileSync(join(root, artifact), 'fixture'); // The shell separately checks the artifact bytes.
  writeFileSync(join(root, 'SHA256SUMS'), `${sha256}  ${artifact}\n`);
  const validate = (value, env = {}) => {
    writeFileSync(join(root, `${artifact}.verification.json`), JSON.stringify(value));
    return execute(process.execPath, ['--input-type=module', '-e', script], { cwd: root, timeout: 10000,
      env: { ...process.env, RELEASE_TAG: `v${version}`, SOURCE_COMMIT: 'fixture-commit', ...env } });
  };
  return { report, validate, hostChecks, packageChecks };
}

test('publication evidence accepts the exact tag, commit, audit and successful OpenCode 2.5.1 verification', async t => {
  const { report, validate } = evidenceFixture(t);
  await validate(report);
});

test('publication refuses mismatched tag, commit or checksum and missing audit or clean-source provenance', async t => {
  const { report, validate } = evidenceFixture(t);
  await assert.rejects(validate(report, { RELEASE_TAG: 'v1.2.0' }), /AssertionError/);
  await assert.rejects(validate(report, { SOURCE_COMMIT: 'other-commit' }), /AssertionError/);
  for (const invalid of [{ sha256: 'b'.repeat(64) }, { sourceTreeClean: false }, { releaseVerified: false },
    { auditVerified: false }, { vulnerabilities: { total: 1 } }, { vulnerabilities: null }]) {
    await assert.rejects(validate({ ...report, ...invalid }), /AssertionError/);
  }
});

test('publication refuses missing or failed package checks and missing, failed or mismatched host checks', async t => {
  const { report, validate, hostChecks, packageChecks } = evidenceFixture(t);
  for (const name of packageChecks) for (const invalid of [undefined, { passed: false }]) {
    await assert.rejects(validate({ ...report, [name]: invalid }), /AssertionError/);
  }
  for (const name of hostChecks) for (const invalid of [undefined, [], [{ runtime: '2.5.1', passed: false }],
    [{ runtime: '2.2.5', passed: true }], [...report[name], ...report[name]]]) {
    await assert.rejects(validate({ ...report, [name]: invalid }), /AssertionError/);
  }
});
