import assert from 'node:assert/strict';
import { execFileSync, execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, copyFileSync, constants, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { promisify } from 'node:util';
import { verifyInstallerHandover } from './verify-installer-handover.mjs';

// A local RC artifact only. This never publishes npm packages, Git tags or a
// GitHub release, and never uses the user's native services or credentials.
const scratch = resolve(process.env.RELAY_TEST_SCRATCH ?? '/tmp/opencode');
mkdirSync(scratch, { recursive: true, mode: 0o700 });
const root = mkdtempSync(join(scratch, 'relay-package-check-'));
const { values } = parseArgs({ options: { output: { type: 'string' }, 'skip-audit': { type: 'boolean' }, release: { type: 'boolean' } } });
let sourceCommit = null, sourceTreeClean = false;
try {
  sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  sourceTreeClean = execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim() === '';
} catch {}
if (values.release) {
  assert.ok(sourceCommit && sourceTreeClean, 'Release verification requires a clean committed source tree. Commit reviewed changes first.');
  assert.equal(Boolean(values['skip-audit']), false, 'Release verification cannot skip the production audit');
}
const artifactDirectory = resolve(values.output ?? join(root, 'artifacts'));
mkdirSync(artifactDirectory, { recursive: true });
const staging = join(root, 'staging'); mkdirSync(staging);
const [packed] = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', staging], { encoding: 'utf8' }));
assert.ok(!packed.files.some(f => /(^|\/)(\.env|owner\.json|node_modules|\.firecrawl|\.git|\.relay-workspace-owner)(\/|$)/.test(f.path)), 'Package contains private or development files');
assert.ok(!packed.files.some(f => /^packages\/opencode-relay\/smoke[^/]*\.mjs$/.test(f.path)), 'Checkout-only OpenCode smoke fixtures must not ship');
assert.ok(!packed.files.some(f => f.path === 'scripts/benchmark-baseline.mjs'), 'Checkout-only benchmark fixtures must not ship');
assert.ok(!packed.files.some(f => /^packages\/opencode-relay\/(?:human-inbox(?:-notifications)?|human-proposals|operator-tools|decision)\.mjs$/.test(f.path)),
  'Retired OpenCode decision tools must not ship');
for (const path of ['src/node-interactive.mjs', 'src/interactive-contract.mjs', 'scripts/install-native-backend.mjs',
  'scripts/install-native-node.mjs', 'src/native-admin-cli.mjs', 'src/native-onboarding.mjs',
  'src/agent-messages.mjs', 'src/node-messages.mjs', 'src/native-headless.mjs', 'src/native-agent-relocation.mjs', 'src/skill-install.mjs',
  'src/web-server.mjs', 'src/web-api.mjs', 'src/web-hosts.mjs', 'src/web-agent-html.mjs', 'src/presence.mjs',
  'src/web/index.html', 'src/web/styles.css', 'src/web/app.js', 'src/web/agent.css', 'src/web/agent.js', 'src/web/entity-path.js',
  'src/web/ui-format.js', 'docs/web-console.md',
   'src/agent-name.mjs', 'src/agent-rename-panel.mjs', 'src/inbox-read.mjs', 'src/upgrade-backup.mjs', 'src/owner-messages.mjs',
  'skills/herdr-relay/SKILL.md', 'skills/relay-work/SKILL.md',
  'src/headless-setup-contract.mjs', 'src/node-headless-setup.mjs', 'src/headless-setup-wait.mjs', 'packages/opencode-relay/headless-access.mjs',
  'src/headless-capabilities.mjs', 'src/headless-tasks.mjs', 'src/headless-artifacts.mjs',
  'src/headless-permissions.mjs', 'packages/opencode-relay/headless-mcp.mjs', 'packages/opencode-relay/headless-history.mjs',
  'src/task-identity.mjs',
  'src/task-attachments.mjs', 'src/task-attachments-cli.mjs', 'src/attachment-transport.mjs', 'src/clipboard.mjs',
  'docs/task-attachments.md',
  'packages/opencode-relay/attachment-status.mjs', 'packages/opencode-relay/attachment-sidebar.mjs', 'packages/opencode-relay/attachment-sidebar.tsx',
  'src/matrix-identity.mjs', 'src/matrix-protocol.mjs', 'src/matrix-markdown.mjs', 'src/matrix-bridge.mjs', 'src/matrix-v2-adapter.mjs',
  'src/matrix-config.mjs', 'src/matrix-state.mjs', 'src/matrix-client.mjs', 'src/matrix-gateway.mjs',
  'src/matrix-voice.mjs', 'src/matrix-voice-personas.mjs',
  'src/node-stream.mjs', 'src/node-stream-client.mjs', 'packages/opencode-relay/enrolment-commands.mjs',
  'src/service-upgrade.mjs', 'src/release-install.mjs', 'src/release-setup.mjs', 'src/upgrade-cli.mjs', 'src/herdr-install.mjs',
  'src/database-compact.mjs', 'src/compact-lock.mjs', 'packages/opencode-relay/evidence-log.mjs',
  'packages/opencode-relay/server.mjs', 'packages/opencode-relay/tui.mjs', 'packages/opencode-relay/tui-setup.mjs',
  'packages/opencode-relay/attachment-sidebar-renderer.mjs', 'packages/opencode-relay/status-clock.mjs', 'packages/opencode-relay/headless-shell.mjs',
  'packages/opencode-relay/headless-scope.mjs', 'packages/opencode-relay/cli-bridge.mjs',
  'src/native-cli-surface.mjs', 'packages/opencode-relay/headless-grant-tools.mjs',
   'src/grants.mjs', 'src/grants-view.mjs', 'src/grants-panel.mjs', 'src/task-board-dispatch.mjs',
   'src/interactive-capacity.mjs', 'src/interactive-repair.mjs', 'src/node-interactive-recovery.mjs', 'src/interactive-scope-schema.mjs',
  'src/native-worker-api.mjs', 'src/native-observation-recovery.mjs', 'src/interactive-dispatch-reconciliation.mjs',
   'packages/opencode-relay/native-input.mjs', 'src/native-interaction.mjs', 'src/headless-contract.mjs',
   'src/native-snapshot-recovery.mjs', 'src/node-heartbeat.mjs',
   'src/node-headless-contract.mjs', 'src/headless-task-schema.mjs', 'src/publication-outcomes.mjs',
   'src/node-recovery.mjs', 'src/node-recovery-cli.mjs', 'src/run-result-notifications.mjs',
   'src/agent-lifecycle.mjs', 'src/native-board-lifecycle.mjs', 'src/lifecycle-panels.mjs',
    'src/node-run-result-messages.mjs', 'src/node-run-result-deliveries.mjs', 'src/run-result-notifications-panel.mjs',
     'packages/opencode-relay/run-result-notice.mjs', 'src/board-text.mjs', 'src/board-row-layout.mjs', 'src/board-detail-layout.mjs',
     'src/telemetry.mjs', 'src/telemetry-local.mjs', 'src/telemetry-sqlite.mjs', 'src/telemetry-policy.mjs', 'src/telemetry-otlp.mjs',
     'scripts/install-herdr-shortcut.py', 'scripts/toggle-board.py', 'scripts/native-board-launch.mjs', 'scripts/telemetry-report.mjs'])
  assert.ok(packed.files.some(f => f.path === path), `Missing runtime file: ${path}`);
assert.ok(!packed.files.some(file => ['paperclip-final.json', 'paperclip-final-plan.json'].includes(file.path)), 'Private migration exports must never ship');
assert.ok(!packed.files.some(file => /^(?:evaluation\/|services\/litellm\/|\.litellm\/|docs\/model-gateway\.md$|docs\/(?:archive|evidence)\/)|(?:^|\/)(?:paperclip[^/]*|adapter|service|provider-selection|provider-journal)\.mjs$/.test(file.path)),
  'Retired integrations or development journals must not ship');
const artifact = join(artifactDirectory, packed.filename), consumer = join(root, 'consumer');
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');
if (existsSync(artifact)) assert.equal(sha(artifact), sha(join(staging, packed.filename)), 'This version already has different artifact bytes. Increment the candidate version; never overwrite a release artifact.');
else copyFileSync(join(staging, packed.filename), artifact, constants.COPYFILE_EXCL);
assert.ok(!packed.files.some(file => ['src/remote.mjs', 'src/remote-adapter.mjs'].includes(file.path)), 'Retired SSH execution is still packaged');
assert.ok(!packed.files.some(file => ['src/task-identity-migration.mjs', 'scripts/migrate-task-references.mjs', 'src/native-board-cli.mjs',
  'src/headless-connection.mjs', 'src/node-headless-connection.mjs'].includes(file.path)), 'Retired migrations, duplicate entrypoints or manual connection-rebind handlers must never ship');
assert.ok(!packed.files.some(file => /scripts\/(?:upgrade-baseline-fixture|historical-upgrade-fixture)\.mjs$/.test(file.path)), 'Test-only baseline installer must never ship');
assert.ok(!packed.files.some(file => file.path === 'scripts/verify-installer-handover.mjs'), 'Synthetic future-release regression tooling must not ship');
mkdirSync(consumer);
execFileSync('npm', ['install', '--prefix', consumer, '--omit=dev', '--ignore-scripts', '--no-fund', '--no-audit',
  ...(values['skip-audit'] ? ['--offline'] : []), artifact], { stdio: 'pipe' });
const installed = join(consumer, 'node_modules/herdr-relay');
assert.equal(JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')).relayInstaller?.protocol, 1,
  'The production package must declare candidate-owned setup');
assert.equal(JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')).relayCompatibility?.interactiveProvisioning, 1,
  'The production package must declare the state-aware interactive provisioning compatibility protocol');
const installerHandover = values['skip-audit'] ? null : await verifyInstallerHandover({ artifact, packageDirectory: installed });
if (installerHandover) console.log(JSON.stringify({ installerHandover }, null, 2));
assert.equal(JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')).relayCompatibility?.agentDeletion, 1);
const lifecycleOutput = execFileSync(process.execPath, ['scripts/verify-native-lifecycle.mjs', '--package', installed],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
process.stdout.write(lifecycleOutput);
const nativeLifecycleVerification = JSON.parse(lifecycleOutput);
assert.equal(nativeLifecycleVerification.passed, true);
const inboxReadOutput = execFileSync(process.execPath, ['scripts/verify-inbox-read.mjs', '--package', installed],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
process.stdout.write(inboxReadOutput);
const nativeInboxReadVerification = JSON.parse(inboxReadOutput);
assert.equal(nativeInboxReadVerification.passed, true);
const ownerInboxOutput = execFileSync(process.execPath, ['scripts/verify-owner-inbox.mjs', '--package', installed],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
process.stdout.write(ownerInboxOutput);
const nativeOwnerInboxVerification = JSON.parse(ownerInboxOutput);
assert.equal(nativeOwnerInboxVerification.passed, true);
const ownerTestsOutput = execFileSync(process.execPath, ['--test', '--test-reporter=tap', 'test/owner-messages.test.mjs'],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, RELAY_PACKAGE_DIRECTORY: installed } });
process.stdout.write(ownerTestsOutput);
const ownerTests = Number(ownerTestsOutput.match(/^# tests (\d+)$/m)?.[1]);
assert.ok(ownerTests >= 12); assert.match(ownerTestsOutput, new RegExp(`^# pass ${ownerTests}$`, 'm'));
assert.match(ownerTestsOutput, /^# fail 0$/m); assert.match(ownerTestsOutput, /^# skipped 0$/m);
nativeOwnerInboxVerification.installedCoreTests = ownerTests;
const backupOutput = execFileSync(process.execPath, ['--test', '--test-reporter=tap', 'test/upgrade-backup.test.mjs'],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, RELAY_PACKAGE_DIRECTORY: installed } });
process.stdout.write(backupOutput);
const backupTests = Number(backupOutput.match(/^# tests (\d+)$/m)?.[1]);
assert.ok(backupTests >= 9);
assert.match(backupOutput, new RegExp(`^# pass ${backupTests}$`, 'm'));
assert.match(backupOutput, /^# fail 0$/m); assert.match(backupOutput, /^# skipped 0$/m);
const upgradeBackupVerification = { passed: true, installedPackage: true, tests: backupTests,
  walSnapshots: true, concurrentWriteSnapshot: true, checksumMismatchRefused: true, interruptedCopyRefused: true,
  legacyBackupVerified: true, diskSpacePreflight: true, userServicesTouched: false, credentialsCopied: false };
const installedTuiVerifications = [], installedCliBridgeVerifications = [], installedAgentGrantVerifications = [], installedInteractiveRecoveryVerifications = [];
const installedNativeInputVerifications = [];
const installedHeadlessScopeVerifications = [];
const installedOwnerMessageVerifications = [];
const installedTaskAttachmentVerifications = [];
const supportedHosts = [['RELAY_V2_BINARY', '2.1.2'], ['RELAY_V2_BASELINE_BINARY', '2.1.0'], ['RELAY_V2_LATEST_BINARY', '2.2.5']];
for (const [variable, version] of supportedHosts) {
  if (!process.env[variable]) { assert.equal(Boolean(values.release), false, `Release verification requires ${variable} for the supported ${version} host`); continue; }
  const output = execFileSync(process.execPath, ['scripts/verify-installed-tui.mjs', '--package', installed,
    '--binary', process.env[variable]], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  process.stdout.write(output);
  const { passed, runtime, productionPackageTuiLoaded, sidebarMounted, statusClockMounted, homeStatusClockMounted,
    scopedStatusReceived, enrolmentCommandsRegistered, pluginLoadErrors } = JSON.parse(output);
  assert.equal(runtime, version, `Expected exact ${version} host for ${variable}`);
  installedTuiVerifications.push({ passed, runtime, productionPackageTuiLoaded, sidebarMounted, statusClockMounted, homeStatusClockMounted,
    scopedStatusReceived, enrolmentCommandsRegistered, pluginLoadErrors });
  const ownerMessageOutput = execFileSync(process.execPath, ['packages/opencode-relay/smoke-messages.mjs'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, RELAY_PACKAGE_DIRECTORY: installed, RELAY_V2_BINARY: process.env[variable] } });
  process.stdout.write(ownerMessageOutput);
  const ownerMessage = JSON.parse(ownerMessageOutput);
  assert.equal(ownerMessage.runtime, version);
  for (const field of ['passed', 'realOwnerMessageTool', 'plainOwnerInbox', 'ownerMessageRead', 'ownerMessageCreatedNoRecipientTurn', 'ownerMessageNoTaskOrNotification']) assert.equal(ownerMessage[field], true, field);
  assert.equal(ownerMessage.userServicesTouched, false); assert.equal(ownerMessage.credentialsCopied, false);
  installedOwnerMessageVerifications.push(ownerMessage);
  const taskAttachmentOutput = execFileSync(process.execPath, ['scripts/verify-task-attachments.mjs'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, RELAY_PACKAGE_DIRECTORY: installed, RELAY_V2_BINARY: process.env[variable] } });
  process.stdout.write(taskAttachmentOutput);
  const taskAttachment = JSON.parse(taskAttachmentOutput);
  assert.equal(taskAttachment.runtime, version);
  for (const field of ['passed', 'twoNodeOperatorAttachVerified', 'isolatedHostFixture',
    'workerScopedDownloadAndAttachVerified', 'operatorDownloadDeliverableVerified', 'detachAndBlobGcVerified']) {
    assert.equal(taskAttachment[field], true, `Missing installed task attachment gate on ${version}: ${field}`);
  }
  assert.equal(taskAttachment.userServicesTouched, false); assert.equal(taskAttachment.credentialsCopied, false);
  installedTaskAttachmentVerifications.push(taskAttachment);
  const bridgeOutput = execFileSync(process.execPath, ['scripts/verify-cli-bridge.mjs'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, RELAY_PACKAGE_DIRECTORY: installed, RELAY_V2_BINARY: process.env[variable] } });
  process.stdout.write(bridgeOutput);
  const bridge = JSON.parse(bridgeOutput);
  assert.equal(bridge.runtime, version); assert.equal(bridge.passed, true);
  installedCliBridgeVerifications.push({ runtime: bridge.runtime, passed: bridge.passed, realModelToolTurn: bridge.realModelToolTurn,
    pluginInvokedActualCli: bridge.pluginInvokedActualCli, humanTaskCreated: bridge.humanTaskCreated,
    existingPeerExecutionRequested: bridge.existingPeerExecutionRequested, activeParentRequired: bridge.activeParentRequired });
  const grantOutput = execFileSync(process.execPath, ['scripts/verify-headless-setup.mjs', '--agent-grant', '--capabilities', '--shell', '--run-result-notifications'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, RELAY_PACKAGE_DIRECTORY: installed, RELAY_V2_BINARY: process.env[variable] } });
  process.stdout.write(grantOutput);
  const grant = JSON.parse(grantOutput);
  assert.equal(grant.runtimeVersion, version); assert.equal(grant.passed, true); assert.equal(grant.grantIssuedByCoordinatorWithoutOwner, true);
  for (const field of ['actualCronFiringVerified', 'persistentRunResultInboxVerified', 'onlineOnlyRequesterResultVerified', 'correlatedRequesterDeliveryOutcomeVerified'])
    assert.equal(grant[field], true, `Missing installed requester delivery gate: ${field}`);
  assert.equal(grant.userServicesTouched, false); assert.equal(grant.credentialsCopied, false);
  installedAgentGrantVerifications.push({ runtime: grant.runtimeVersion, passed: grant.passed,
    grantIssuedByCoordinatorWithoutOwner: grant.grantIssuedByCoordinatorWithoutOwner, agentGrantRetryIdempotent: grant.agentGrantRetryIdempotent,
    revocationPausedSchedule: grant.revocationPausedSchedule, readinessHadNoExternalEffects: grant.readinessHadNoExternalEffects,
    actualCronFiringVerified: grant.actualCronFiringVerified, persistentRunResultInboxVerified: grant.persistentRunResultInboxVerified,
    onlineOnlyRequesterResultVerified: grant.onlineOnlyRequesterResultVerified,
    correlatedRequesterDeliveryOutcomeVerified: grant.correlatedRequesterDeliveryOutcomeVerified,
    userServicesTouched: grant.userServicesTouched, credentialsCopied: grant.credentialsCopied });
  const scopeOutput = execFileSync(process.execPath, ['scripts/verify-headless-setup.mjs', '--shell', '--mcp-denied'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, RELAY_PACKAGE_DIRECTORY: installed, RELAY_V2_BINARY: process.env[variable] } });
  process.stdout.write(scopeOutput);
  const scope = JSON.parse(scopeOutput);
  assert.equal(scope.runtimeVersion, version); assert.equal(scope.passed, true);
  assert.equal(scope.headlessScopeInspectionVerified, true); assert.equal(scope.emptyNativeScopeWithShellVerified, true);
  installedHeadlessScopeVerifications.push({ runtime: scope.runtimeVersion, passed: scope.passed,
    headlessScopeInspectionVerified: scope.headlessScopeInspectionVerified, emptyNativeScopeWithShellVerified: scope.emptyNativeScopeWithShellVerified });
  const recoveryOutput = execFileSync(process.execPath, ['scripts/verify-interactive-recovery.mjs'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, RELAY_PACKAGE_DIRECTORY: installed, RELAY_V2_BINARY: process.env[variable] } });
  process.stdout.write(recoveryOutput);
  const recovery = JSON.parse(recoveryOutput);
  assert.equal(recovery.runtime, version); assert.equal(recovery.passed, true);
  installedInteractiveRecoveryVerifications.push(recovery);
  for (const [script, flags, fields] of [
    ['packages/opencode-relay/smoke-receivers.mjs', ['--model-switch', '--agent-switch'], ['interactiveModelSelectionVerified', 'interactiveAgentSelectionVerified', 'firstTaskDeliveryExactlyOnce']],
    ['packages/opencode-relay/smoke-receivers.mjs', ['--model-switch', '--agent-switch', '--legacy-recovery'], ['explicitHistoricalModelRecoveryVerified', 'explicitHistoricalAgentRecoveryVerified', 'firstTaskDeliveryExactlyOnce']],
    ['packages/opencode-relay/smoke-receivers.mjs', ['--native-continuation'], ['nativeStreamContinuationVerified', 'executionScopedCliCommentVerified', 'firstTaskDeliveryExactlyOnce']],
    ['scripts/verify-cli-bridge.mjs', ['--completion-steering'], ['ownedCompletionPreservedLatestHuman']],
  ]) {
    const nativeOutput = execFileSync(process.execPath, [script, ...flags], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, RELAY_PACKAGE_DIRECTORY: installed, RELAY_V2_BINARY: process.env[variable] } });
    process.stdout.write(nativeOutput);
    const native = JSON.parse(nativeOutput);
    assert.equal(native.runtime, version); assert.equal(native.passed, true);
    for (const field of fields) assert.equal(native[field], true, `Missing installed native input gate: ${field}`);
    installedNativeInputVerifications.push({ runtime: native.runtime, passed: native.passed, ...Object.fromEntries(fields.map(field => [field, native[field]])) });
  }
}
// Every fixture has its own HOME, backend, node and local Responses server.
// Run them concurrently so the three real cron ticks don't queue behind one another.
const installedHeadlessResponsesVerifications = await Promise.all(supportedHosts.filter(([variable]) => process.env[variable]).map(async ([variable, version]) => {
  const { stdout } = await promisify(execFile)(process.execPath, ['scripts/verify-headless-setup.mjs', '--connection-bound-responses', '--capabilities', '--shell'], {
    encoding: 'utf8', timeout: 210000, env: { ...process.env, RELAY_PACKAGE_DIRECTORY: installed, RELAY_V2_BINARY: process.env[variable] },
  });
  process.stdout.write(stdout);
  const { runtimeVersion: runtime, ...result } = JSON.parse(stdout);
  assert.equal(runtime, version);
  const fields = ['passed', 'actualCronFiringVerified', 'nativeResultSubmission', 'connectionBoundResponsesHistoryVerified',
    'activeConnectionUsedForNativeModelRequests', 'connectionChangePreservedWorkerSessionScopeAndSchedule', 'coordinatorArchivedDuringConnectionChange'];
  for (const field of fields) assert.equal(result[field], true, `Missing installed Responses cron gate on ${version}: ${field}`);
  assert.equal(result.userServicesTouched, false); assert.equal(result.credentialsCopied, false);
  return { runtime, ...Object.fromEntries(fields.map(field => [field, result[field]])),
    userServicesTouched: result.userServicesTouched, credentialsCopied: result.credentialsCopied };
}));
let herdrPanelVerification = null;
if (!values['skip-audit']) {
  const panelOutput = execFileSync(process.execPath, ['scripts/verify-herdr-panel.mjs'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, RELAY_PACKAGE_DIRECTORY: installed, RELAY_PACKAGE_ARTIFACT: artifact } });
  process.stdout.write(panelOutput); herdrPanelVerification = JSON.parse(panelOutput);
  assert.equal(herdrPanelVerification.passed, true);
  for (const field of ['keyboardLinkedRepairRequested', 'keyboardRepairApproved', 'keyboardGrantRevocationVerified', 'originalPreparationAndTaskPreserved'])
    assert.equal(herdrPanelVerification[field], true, `Missing installed Herdr keyboard gate: ${field}`);
}
assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(installed, 'package.json'))).bin), ['herdr-relay']);
assert.equal(existsSync(join(consumer, 'node_modules/@opencode-ai/plugin')), false, 'Unused vulnerable V1 SDK chain must not be installed');
assert.equal(JSON.parse(readFileSync(join(installed, 'package.json'))).dependencies.zod, undefined, 'Retired tool validation must not retain an unused direct dependency');
assert.equal(JSON.parse(readFileSync(join(installed, 'package.json'))).dependencies['@opencode/plugin'], undefined,
  'The development SDK must not become a runtime dependency');
const productionLock = JSON.parse(readFileSync(join(consumer, 'package-lock.json'), 'utf8'));
assert.ok(!Object.keys(productionLock.packages).some(path => /(?:^|\/)node_modules\/@opencode\/(?:plugin|util|ai)$/.test(path)),
  'Clean production installation must not pull the development SDK or its unused provider/tooling tree');
assert.equal(execFileSync(join(consumer, 'node_modules/.bin/herdr-relay'), ['--version'], { encoding: 'utf8' }).trim(), packed.version);
assert.match(execFileSync(join(consumer, 'node_modules/.bin/herdr-relay'), ['upgrade', '--help'], { encoding: 'utf8' }), /upgrade rollback/);
const help = execFileSync(join(consumer, 'node_modules/.bin/herdr-relay'), ['native', '--help'], { encoding: 'utf8', cwd: consumer });
assert.match(help, /interactive grant\|request\|dispatch/);
assert.match(help, /task attach TASK/);
assert.match(help, /task download TASK ATTACHMENT/);
assert.match(help, /backend compact/);
assert.match(help, /node compact/);
assert.match(execFileSync(join(consumer, 'node_modules/.bin/herdr-relay'), ['headless', '--help'], { encoding: 'utf8' }), /headless provision/);
assert.match(execFileSync(join(consumer, 'node_modules/.bin/herdr-relay'), ['node', 'recover', '--help'], { encoding: 'utf8' }), /preview-hash/);
const skillConfig = join(root, 'installed-skills'); mkdirSync(skillConfig);
const installedCli = join(consumer, 'node_modules/.bin/herdr-relay');
const installedSkills = JSON.parse(execFileSync(installedCli, ['skills', 'install', '--config-dir', skillConfig], { encoding: 'utf8' }));
assert.equal(installedSkills.state, 'skills_installed');
for (const name of ['herdr-relay', 'relay-work']) assert.deepEqual(
  readFileSync(join(skillConfig, 'skills', name, 'SKILL.md')),
  readFileSync(join(installed, 'skills', name, 'SKILL.md')),
  `Installed ${name} skill must match the packaged bytes`);
assert.equal(JSON.parse(execFileSync(installedCli, ['skills', 'install', '--config-dir', skillConfig], { encoding: 'utf8' })).state, 'skills_current');
if (!values['skip-audit']) {
  const activationBin = join(root, 'activation-bin'); mkdirSync(activationBin);
  symlinkSync(join(installed, 'src/cli.mjs'), join(activationBin, 'herdr-relay'));
  const activation = JSON.parse(execFileSync(installedCli, ['release', 'install', '--artifact', artifact, '--sha256', sha(artifact),
    '--upgrade-dir', join(root, 'activation-upgrades'), '--releases-dir', join(root, 'activation-releases'), '--bin-dir', activationBin,
    '--config-dir', skillConfig, '--no-herdr'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  assert.equal(activation.servicesChanged, false); assert.equal(activation.skills.state, 'skills_current');
  assert.equal(activation.complete, true); assert.equal(activation.herdr.reason, 'disabled_by_option');
  assert.equal(activation.installer.mode, 'candidate'); assert.equal(activation.installer.version, packed.version);
}
execFileSync(process.execPath, ['--input-type=module', '-e', `
  import assert from 'node:assert/strict';
  import {mkdirSync,writeFileSync,readFileSync} from 'node:fs';
  import {join} from 'node:path';
  import {execFileSync} from 'node:child_process';
  const root=${JSON.stringify(join(root, 'installed-headless'))}; mkdirSync(root);
  const config=join(root,'node.json'), manifest=join(root,'headless.json'), schedule=join(root,'schedule.json');
  writeFileSync(config,JSON.stringify({identityVersion:2,nodeId:'fixture',stateDirectory:root,backend:{url:'http://127.0.0.1:1',token:'fixture'},bindings:[]}));
  writeFileSync(manifest,JSON.stringify({key:'fixture',name:'fixture',directory:root,executable:process.execPath,
    config:{model:'fixture/model',permissions:[{action:'*',resource:'*',effect:'deny'}]},
    schedule:{id:'fixture',instructions:'Fixture only',cron:'0 7-18 * * 1-5',timezone:'Africa/Johannesburg',reviewPolicy:'none'}}));
  const cli=join(process.cwd(),'src/cli.mjs'), args=[cli,'headless','provision','--file',manifest,'--config',config,'--schedule-output',schedule];
  assert.equal(JSON.parse(execFileSync(process.execPath,args)).state,'headless_plan');
  assert.equal(JSON.parse(readFileSync(config)).bindings.length,0);
  const applied=JSON.parse(execFileSync(process.execPath,[...args,'--apply']));
  assert.equal(applied.runtimeStarted,false); assert.equal(applied.scheduleInstalled,false);
  assert.equal(JSON.parse(readFileSync(schedule)).definition.enabled,false);
  assert.equal(JSON.parse(execFileSync(process.execPath,[...args,'--apply'])).agentId,applied.agentId);
`], { cwd: installed, stdio: 'pipe' });
execFileSync(process.execPath, ['--input-type=module', '-e', `
  import assert from 'node:assert/strict';
  import {mkdirSync,writeFileSync,existsSync} from 'node:fs';
  import {join} from 'node:path';
  import {execFileSync} from 'node:child_process';
  import {NodeJournal} from './src/node-journal.mjs';
  const root=${JSON.stringify(join(root, 'installed-recovery'))}; mkdirSync(root);
  const config=join(root,'node.json');
  writeFileSync(config,JSON.stringify({identityVersion:2,nodeId:'fixture',stateDirectory:root,backend:{url:'http://127.0.0.1:1',token:'fixture'}}));
  const journal=new NodeJournal(join(root,'node.sqlite'),{nodeId:'fixture',instanceId:'fixture-instance'});
  try {
    journal.queue({key:'rejected-comment',action:'headless.task',payload:{operation:'comment.create',payload:{reason:'unsupported'}}});
    await assert.rejects(journal.flush(async()=>{throw Object.assign(Error('Unsupported field: payload.reason'),{code:'invalid_headless_request',status:400});}));
    const args=[join(process.cwd(),'src/cli.mjs'),'node','recover','publication','rejected-comment','--config',config,'--reason','Discard rejected fixture comment','--key','package-recovery'];
    const run=extra=>JSON.parse(execFileSync(process.execPath,[...args,...extra],{env:{...process.env,XDG_STATE_HOME:join(root,'state'),RELAY_CLI_EXECUTION_ID:'',RELAY_CLI_READ_ONLY:''}}));
    const preview=run([]), applied=run(['--preview-hash',preview.previewHash,'--apply']);
    assert.equal(applied.state,'administratively_abandoned'); assert.equal(applied.applied,false); assert.ok(existsSync(applied.backup));
    assert.equal(run(['--preview-hash',preview.previewHash,'--apply']).replayed,true);
    await journal.flush(()=>assert.fail('Abandoned publication must not replay'));
  } finally {journal.close();}
`], { cwd: installed, stdio: 'pipe' });
execFileSync(process.execPath, ['--input-type=module', '-e', `
  import assert from 'node:assert/strict';
  await import('./packages/opencode-relay/server.mjs');
  await import('./packages/opencode-relay/tui-setup.mjs');
  await import('./packages/opencode-relay/headless-mcp.mjs');
  await import('@opencode/client/service');
  const {startBackend}=await import('./src/backend-service.mjs');
  const {bootstrapNode}=await import('./src/node-bootstrap.mjs');
  const {nativeBackendClient}=await import('./src/backend-client.mjs');
  const {nativeBoard}=await import('./src/native-board.mjs');
   const {NativeDecisionJournal}=await import('./src/native-decision-journal.mjs');
   const {digest}=await import('./src/protocol.mjs');
   await import('./src/node-run-result-messages.mjs');
   await import('./src/run-result-notifications-panel.mjs');
  await import('./src/grants-panel.mjs');
  const backend=await startBackend({database:':memory:'});
  const journal=new NativeDecisionJournal();
  try { const token=backend.store.bootstrap().token; const response=await fetch(backend.origin+'/v1/info',{headers:{authorization:'Bearer '+token}});
    const info=await response.json(); assert.equal(info.features.interactiveProvisioning,true); assert.equal(info.features.headlessToolPermissions,true); assert.equal(info.features.nodeHeadlessGrants,true);
    assert.equal(info.features.grantsManagement,true);
    assert.equal(info.features.taskAttachments,true);
    const store=backend.store, owner=store.authenticate(token);
    const joined=bootstrapNode(store,owner,{key:'join',id:'node',name:'Node',mode:'roots',roots:['/work']});
    const operator=store.authenticate(joined.operatorToken), node=store.authenticate(joined.nodeToken);
    const command=(actor,key,action,payload)=>store.command(actor,{key,action,payload});
    command(operator,'enrol','agent.enrol',{id:'requester',name:'Requester',nodeId:'node',directory:'/work/project'});
    command(operator,'attach','agent.attach',{id:'requester',expectedBindingRevision:0,conversationId:'ses_fixture',directory:'/work/project',bindingId:'binding'});
    command(node,'prepare','interactive.request',{id:'discussion',nodeId:'node',requesterAgentId:'requester',sourceConversationId:'ses_fixture',sourceBindingRevision:1,directory:'/work/discussion',name:'Discussion'});
    const board=nativeBoard(nativeBackendClient({url:backend.origin,token:joined.operatorToken}),{decisionJournal:journal});
    const pending=await board.read(); assert.equal(pending.inbox.length,0); assert.equal(pending.grants.active.length,1);
    assert.equal(store.get('provision_request','discussion').state,'requested');
     assert.equal(journal.pending().length,0);
     command(owner,'schedule','schedule.install',{id:'result-job',definition:{nodeId:'node',targetAgentId:'requester',
       instructions:'Report only fixture evidence',cron:'0 7-18 * * 1-5',timezone:'Africa/Johannesburg',enabled:true}});
     const settings=await board.updateRunResultNotifications({scheduleId:'result-job',expectedRevision:1,
       policy:{inbox:true,requester:false},key:'result-settings'});
     assert.equal(settings.schedule.revision,2);
     const slot='2026-10-28T06:00:00Z', occurrenceId='occurrence_'+digest(['result-job',slot]);
     command(node,'publish','schedule.publish',{id:occurrenceId,scheduleId:'result-job',definitionRevision:2,intendedAt:slot,
       candidate:'fixture-only',summary:'Partial coverage. Source gaps retained, not an all-clear.',evidence:'Fixture native terminal'});
     const report=(await board.read()).inbox.find(item=>item.kind==='run_result');
     assert.ok(report); assert.equal(report.occurrenceId,occurrenceId); assert.match(report.summary,/Partial coverage/);
     await board.decideInbox({item:report,key:'read-result'});
     assert.equal((await board.read()).inbox.filter(item=>item.kind==='run_result').length,0);
     assert.equal(store.get('occurrence',occurrenceId).state,'completed');
     assert.equal(store.all('notification').length,1); assert.equal(store.all('message').length,0);
  }
  finally { journal.close(); await backend.close(); }
`], { cwd: installed, stdio: 'pipe' });
let onboarding;
{
  const result = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import {mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
    import {join} from 'node:path';
    import {execFileSync} from 'node:child_process';
    import {nativeAdmin} from './src/native-admin-cli.mjs';
    import {nativeBackendClient} from './src/backend-client.mjs';
    import {startBackend} from './src/backend-service.mjs';
    import {BackendStore} from './src/backend-store.mjs';
    import {enrolInteractive,attachInteractive} from './src/native-enrol.mjs';
    import {NodeJournal} from './src/node-journal.mjs';
    import {startNodeService} from './src/node-service.mjs';
    import {tickAgentNotices} from './src/node-notices.mjs';
    import {call} from './src/client.mjs';
    const root=${JSON.stringify(root)}, evo=join(root,'Evo'), surface=join(root,'Surface'), state=join(evo,'backend');
    mkdirSync(state,{recursive:true,mode:0o700}); mkdirSync(surface);
    const backend=await startBackend({database:join(state,'backend.sqlite')});
    const rootToken=backend.store.bootstrap().token, owner=join(evo,'owner.json');
    writeFileSync(owner,JSON.stringify({userId:'owner',url:backend.origin,token:rootToken}),{mode:0o600});
    const configFile=join(surface,'node/node.json'), operatorFile=join(surface,'node/operator.json');
    const contextDirectory=join(surface,'opencode');
    try {
      for(const name of ['Evo','Surface']) {
        const bundle=join(evo,name+'.bundle');
        await nativeAdmin(['node','bootstrap','--context',owner,'--key','bootstrap-'+name,'--name',name,'--url',backend.origin,'--local-user','--output',bundle]);
        await nativeAdmin(['node','join','--bundle',bundle,'--config',name==='Surface'?configFile:join(evo,'node/node.json')]);
      }
      await nativeAdmin(['node','join','--bundle',join(evo,'Surface.bundle'),'--config',configFile]);
      await nativeAdmin(['plugin','install','--config',configFile,'--config-dir',contextDirectory]);
      await nativeAdmin(['plugin','install','--config',configFile,'--config-dir',contextDirectory]);
      const op=JSON.parse(readFileSync(operatorFile)), config=JSON.parse(readFileSync(configFile));
      assert.notEqual(op.token,rootToken); assert.notEqual(config.backend.token,op.token);
      assert.equal(op.scope.nodeId,config.nodeId); assert.equal(existsSync(join(surface,'owner.json')),false);
      const api=nativeBackendClient(op);
      const session={id:'ses_surface_fixture',projectID:'global',location:{directory:surface},time:{created:1}};
      const dependencies={discover:async()=>({url:'http://127.0.0.1:4096',auth:{type:'basic',username:'opencode',password:'isolated-fixture'}}),
        makeClient:()=>({server:{info:async()=>({version:'2.1.2'})},session:{get:async()=>session}})};
      const input={configFile,directory:surface,sessionId:session.id,name:'Surface chat',reserved:true,api,backend:{url:backend.origin}};
      const enrolled=await enrolInteractive(input,dependencies);
      session.id='ses_surface_replacement';session.time.created=2;
      assert.equal((await attachInteractive({...input,sessionId:session.id,agentId:enrolled.agentId,expectedGeneration:1,key:'replace'},dependencies)).generation,2);
      await assert.rejects(api('POST','/v1/node-credentials',{nodeId:config.nodeId,key:'escalate'}),{code:'forbidden'});
      const evoConfig=JSON.parse(readFileSync(join(evo,'node/node.json'))), rootApi=nativeBackendClient({url:backend.origin,token:rootToken});
      await rootApi('POST','/v1/commands',{key:'message-agent',action:'agent.enrol',payload:{id:'evo-message-agent',nodeId:evoConfig.nodeId,name:'Evo message receiver',directory:evo}});
      await rootApi('POST','/v1/commands',{key:'message-attach',action:'agent.attach',payload:{id:'evo-message-agent',expectedBindingRevision:0,conversationId:'ses_evo_message',bindingId:'evo-message-binding',directory:evo}});
      const sourceJournal=new NodeJournal(join(surface,'node/node.sqlite'),{nodeId:config.nodeId,instanceId:backend.store.instance});
      const targetJournal=new NodeJournal(join(evo,'node/node.sqlite'),{nodeId:evoConfig.nodeId,instanceId:backend.store.instance});
      targetJournal.db.prepare('INSERT INTO settings VALUES (?,?)').run('receiver:evo-message-agent',JSON.stringify({state:'active',bindingId:'evo-message-binding',generation:1}));
      const sender=backend.store.get('agent',enrolled.agentId), messageSocket=join(surface,'message-fixture.sock');
      const service=await startNodeService({journal:sourceJournal,socketPath:messageSocket,api:nativeBackendClient(config.backend),
        workers:[{agentId:sender.id,sessionId:sender.conversationId,bindingId:sender.bindingId,bindingRevision:sender.bindingRevision,token:'fixture-message-token'}]});
      try {
        const sent=await call({socketPath:messageSocket,token:'fixture-message-token'},'POST','/agent/message-send',
          {key:'surface-status',recipientAgentId:'evo-message-agent',kind:'status',body:'Surface fixture status. No work authorised.'});
        assert.equal(sent.state,'recorded');assert.equal(backend.store.all('task').length,0);assert.equal(backend.store.all('execution').length,0);
        targetJournal.reconcileSnapshot(backend.store.snapshot());let sends=0;
        const binding={id:'evo-message-binding',agentId:'evo-message-agent',receiverGeneration:1,identity:{sessionId:'ses_evo_message'},
          native:{snapshot:async()=>({idle:true,inbox:[],messages:[]}),send:async()=>{sends++}},observe:()=>({state:'finished',outcome:'succeeded'})};
        await tickAgentNotices(targetJournal,nativeBackendClient(evoConfig.backend),async()=>binding);
        await tickAgentNotices(targetJournal,nativeBackendClient(evoConfig.backend),async()=>binding);
        assert.equal(sends,1);assert.equal(backend.store.get('message',sent.receipt.id).state,'delivered');
      } finally {await service.close();sourceJournal.close();targetJournal.close();}
       const capture={key:'capture',action:'task.create',payload:{id:'onboarding-task',title:'Native Surface task',description:'Preserved task content'}};
       const captured=await api('POST','/v1/commands',capture);
       assert.deepEqual(await api('POST','/v1/commands',capture),captured);
       assert.equal(captured.responsibleUserId,'owner');assert.equal(captured.status,'todo');
       await backend.close();
      await nativeAdmin(['backend','backup','--state-dir',state,'--output',join(evo,'backup.sqlite')]);
      const cli=${JSON.stringify(installedCli)};
      for (const [role, option, path, table, schema] of [
        ['backend','--state-dir',state,'changes',2], ['node','--config',join(evo,'node/node.json'),'inbox',1],
      ]) {
        const args=[role,'compact',option,path];
        const run=extra=>JSON.parse(execFileSync(cli,[...args,...extra],{encoding:'utf8'}));
        const plan=run([]);
        assert.equal(plan.state,'compact_plan'); assert.equal(plan.applied,false); assert.equal(plan.schema,schema);
        assert.ok(plan[table+'Retained']>0);
        const applied=run(['--apply']);
        assert.equal(applied.state,'compacted'); assert.equal(applied.applied,true); assert.equal(applied.schema,schema);
        assert.equal(applied[table+'Retained'],plan[table+'Retained']);
        assert.equal(applied.originalRetained,false); assert.deepEqual(applied.retainedOriginals,[]);
        assert.equal(run([])[table+'Total'],plan[table+'Retained']);
      }
      await nativeAdmin(['backend','install','--state-dir',join(root,'dry-run-only'),'--dry-run']);
      assert.equal(existsSync(join(root,'dry-run-only')),false);
      const store=new BackendStore(join(state,'backend.sqlite'));
      try { assert.equal(store.all('task').length,1); assert.equal(store.all('task')[0].status,'todo');assert.equal(store.all('execution').length,0);assert.equal(store.all('schedule').length,0); }
      finally {store.close();}
      console.log('ONBOARDING_SMOKE='+JSON.stringify({cleanEvoAndSurfaceHomes:true,scopedBootstrapAndJoin:true,operatorEnrolAndAttach:true,
         pluginInstallWithoutSession:true,nativeTaskCaptureIdempotent:true,backendBackupPassed:true,systemdUnitDryRunPassed:true,
        taskIndependentAgentMessages:true,physicalSurfaceTested:false,rootCredentialCopied:false}));
    } finally {await backend.close();}
  `], { cwd: installed, timeout: 60000, maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, HOME: join(root, 'clean-home'), XDG_STATE_HOME: join(root, 'clean-state'), XDG_CONFIG_HOME: join(root, 'clean-config'), RELAY_NATIVE_CONTEXT: '' } });
  onboarding = JSON.parse(result.stdout.split('\n').find(line => line.startsWith('ONBOARDING_SMOKE=')).slice('ONBOARDING_SMOKE='.length));
}
const audit = values['skip-audit'] ? null : JSON.parse(execFileSync('npm', ['audit', '--omit=dev', '--json'], { cwd: consumer, encoding: 'utf8' }));
if (audit) assert.equal(audit.metadata.vulnerabilities.total, 0);
const result = { version: packed.version, artifact, sha256: sha(artifact), sourceCommit, sourceTreeClean, releaseVerified: Boolean(values.release && audit), interactiveProvisioningProtocol: 1, verifiedOn: new Date().toISOString(),
  cleanProductionInstall: true, cliEntrypointPassed: true, serverAndTuiImportsPassed: true, installerHandover, nativeLifecycleVerification, nativeInboxReadVerification, nativeOwnerInboxVerification, installedOwnerMessageVerifications, upgradeBackupVerification, installedTuiVerifications, installedCliBridgeVerifications, installedAgentGrantVerifications,
  installedInteractiveRecoveryVerifications, installedNativeInputVerifications, installedHeadlessScopeVerifications, installedHeadlessResponsesVerifications,
  installedTaskAttachmentVerifications,
  herdrPanelVerification, nativeBackendStarted: true,
  installedGrantsApprovalResumed: true, installedRunResultNotificationsVerified: true,
  onboarding,
  skillInstallPassed: true, cliSkillSyncPassed: !values['skip-audit'],
  auditVerified: Boolean(audit), vulnerabilities: audit?.metadata.vulnerabilities ?? null, published: false, gitTagCreated: false };
writeFileSync(join(artifactDirectory, `${packed.filename}.verification.json`), JSON.stringify(result, null, 2));
const sums = `${result.sha256}  ${packed.filename}\n`, sumsPath = join(artifactDirectory, 'SHA256SUMS');
if (existsSync(sumsPath)) assert.equal(readFileSync(sumsPath,'utf8'),sums,'Existing release checksums differ. Use a separate versioned artifact directory.');
else writeFileSync(sumsPath,sums,{flag:'wx'});
console.log(JSON.stringify(result, null, 2));
