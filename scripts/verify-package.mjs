import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { validatePackageFiles } from './verify-package-files.mjs';

// Verify an installed package in disposable state. This does not publish a release.
const { values } = parseArgs({ options: { output: { type: 'string' }, 'skip-audit': { type: 'boolean' }, release: { type: 'boolean' } } });
const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
const hostVersion = '2.5.1';
const binary = resolve(process.env.RELAY_V2_BINARY ?? 'packages/opencode-relay/node_modules/.bin/opencode2');
const capture = (command, args, options = {}) => execFileSync(command, args, { encoding: 'utf8', ...options });
const sourceCommit = capture('git', ['rev-parse', 'HEAD']).trim();
const cleanTree = () => !capture('git', ['status', '--porcelain']).trim();
let sourceTreeClean = cleanTree();
const auditRequired = !values['skip-audit'];
if (values.release) {
  assert.ok(sourceTreeClean, 'Release verification requires a clean committed source tree');
  assert.ok(auditRequired, 'Release verification cannot skip the production audit');
}
assert.equal(capture(binary, ['--version']).trim(), `opencode v${hostVersion}`, 'RELAY_V2_BINARY must point to the certified host');

const scratch = resolve(process.env.RELAY_TEST_SCRATCH ?? '/tmp/opencode');
mkdirSync(scratch, { recursive: true, mode: 0o700 });
const root = mkdtempSync(join(scratch, 'relay-package-check-'));
const artifactDirectory = resolve(values.output ?? join(root, 'artifacts'));
const staging = join(root, 'staging'), consumer = join(root, 'consumer');
for (const path of [artifactDirectory, staging, consumer]) mkdirSync(path, { recursive: true });
const [packed] = JSON.parse(capture('npm', ['pack', '--json', '--pack-destination', staging]));
assert.equal(packed.version, version);
sourceTreeClean = sourceTreeClean && cleanTree();
if (values.release) assert.ok(sourceTreeClean, 'Packaging changed committed source. Check in regenerated runtime files before release');
const shipped = validatePackageFiles(packed.files);

const localArtifact = join(staging, packed.filename), artifact = join(artifactDirectory, packed.filename);
const sha256 = createHash('sha256').update(readFileSync(localArtifact)).digest('hex');
if (existsSync(artifact)) assert.deepEqual(readFileSync(artifact), readFileSync(localArtifact), 'Artifact already exists with different bytes. Use a separate output directory.');
capture('npm', ['install', '--prefix', consumer, '--omit=dev', '--ignore-scripts', '--no-fund', '--no-audit',
  ...(!auditRequired ? ['--offline'] : []), localArtifact]);
const installed = join(consumer, 'node_modules/herdr-relay');
const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
assert.equal(manifest.relayInstaller?.protocol, 1);
assert.deepEqual(manifest.relayCompatibility, { protocol: 'relay/0.2', backendSchema: 2, nodeSchema: 1,
  interactiveProvisioning: 1, agentDeletion: 1, collaboration: 1, scheduledDelegation: 1 });
const productionLock = JSON.parse(readFileSync(join(consumer, 'package-lock.json'), 'utf8'));
assert.ok(!Object.keys(productionLock.packages).some(path => /(?:^|\/)node_modules\/(?:@opencode\/(?:plugin|util|ai)|@opencode-ai\/plugin)$/.test(path)),
  'Production install must not include the development plugin SDK or its unused provider/tooling tree');
const cli = join(consumer, 'node_modules/.bin/herdr-relay');
assert.equal(capture(cli, ['--version']).trim(), version);
assert.match(capture(cli, ['upgrade', '--help']), /upgrade rollback/);
capture(process.execPath, ['--input-type=module', '-e', `
  await import('./packages/opencode-relay/server.mjs');
  await import('./packages/opencode-relay/tui-setup.mjs');
  await import('@opencode/client/service');
`], { cwd: installed });

const env = { ...process.env, RELAY_PACKAGE_DIRECTORY: installed, RELAY_V2_BINARY: binary };
const run = args => capture(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'inherit'], timeout: 120000 });
const verify = (script, args = [], runtime) => {
  const output = run([script, ...args]);
  process.stdout.write(output);
  const result = JSON.parse(output);
  assert.equal(result.passed, true, script);
  if (runtime) assert.equal(result.runtime, runtime, script);
  return result;
};
const installedTests = (file, minimum) => {
  const output = run(['--test', '--test-reporter=tap', file]);
  const tests = Number(output.match(/^# tests (\d+)$/m)?.[1]);
  assert.ok(tests >= minimum, file);
  assert.match(output, new RegExp(`^# pass ${tests}$`, 'm'));
  assert.match(output, /^# skipped 0$/m);
  return tests;
};
const nativeLifecycleVerification = verify('scripts/verify-native-lifecycle.mjs', ['--package', installed]);
const nativeInboxReadVerification = verify('scripts/verify-inbox-read.mjs', ['--package', installed]);
const nativeOwnerInboxVerification = verify('scripts/verify-owner-inbox.mjs', ['--package', installed]);
nativeOwnerInboxVerification.installedCoreTests = installedTests('test/owner-messages.test.mjs', 12);
const upgradeBackupVerification = { passed: true, installedPackage: true, tests: installedTests('test/upgrade-backup.test.mjs', 9) };
const installedTuiVerifications = [verify('scripts/verify-installed-tui.mjs', ['--package', installed], hostVersion)];
const installedCliBridgeVerifications = [verify('scripts/verify-cli-bridge.mjs', [], hostVersion)];
const installedOwnerMessageVerifications = [verify('packages/opencode-relay/smoke-messages.mjs', [], hostVersion)];
const installedTaskAttachmentVerifications = [verify('scripts/verify-task-attachments.mjs', [], hostVersion)];

// Exercise the candidate installer with this artifact, not downloaded old releases.
const config = join(root, 'config'), bin = join(root, 'bin');
mkdirSync(config); mkdirSync(bin);
symlinkSync(join(installed, 'src/cli.mjs'), join(bin, 'herdr-relay'));
const installArgs = ['release', 'install', '--artifact', localArtifact, '--sha256', sha256, '--upgrade-dir', join(root, 'upgrades'),
  '--releases-dir', join(root, 'releases'), '--bin-dir', bin, '--config-dir', config, '--no-herdr'];
const install = () => JSON.parse(capture(cli, installArgs, { env: { ...process.env, XDG_STATE_HOME: join(root, 'state'),
  ...(!auditRequired ? { npm_config_offline: 'true' } : {}) } }));
const activation = install();
assert.equal(activation.complete, true);
assert.equal(activation.servicesChanged, false);
assert.equal(activation.installer.mode, 'candidate');
assert.equal(activation.installer.version, version);
for (const path of shipped) if (/^skills\/[^/]+\/SKILL\.md$/.test(path)) {
  assert.deepEqual(readFileSync(join(config, path)), readFileSync(join(installed, path)));
}
assert.equal(install().skills.state, 'skills_current');

const audit = auditRequired ? JSON.parse(capture('npm', ['audit', '--omit=dev', '--json'], { cwd: consumer, timeout: 120000 })) : null;
if (audit) assert.equal(audit.metadata.vulnerabilities.total, 0);
const result = { version, sourceCommit, sourceTreeClean, releaseVerified: Boolean(values.release && audit),
  auditVerified: Boolean(audit), vulnerabilities: audit?.metadata.vulnerabilities ?? null, sha256,
  nativeLifecycleVerification, nativeInboxReadVerification, nativeOwnerInboxVerification, upgradeBackupVerification,
  installedTuiVerifications, installedCliBridgeVerifications, installedOwnerMessageVerifications, installedTaskAttachmentVerifications };
const sums = `${sha256}  ${packed.filename}\n`, sumsPath = join(artifactDirectory, 'SHA256SUMS');
if (existsSync(sumsPath)) assert.equal(readFileSync(sumsPath, 'utf8'), sums, 'Existing release checksums differ');
if (!existsSync(artifact)) copyFileSync(localArtifact, artifact, constants.COPYFILE_EXCL);
if (!existsSync(sumsPath)) writeFileSync(sumsPath, sums, { flag: 'wx' });
writeFileSync(join(artifactDirectory, `${packed.filename}.verification.json`), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify(result, null, 2));
