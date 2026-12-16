import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { validatePackageFiles } from '../scripts/verify-package-files.mjs';

let files;
before(() => {
  const [pack] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8',
  }));
  files = pack.files;
});

test('the current npm pack file list contains all required runtime and release files', () => {
  assert.ok(validatePackageFiles(files).has('scripts/toggle-board.py'));
});

test('a missing runtime script is rejected', () => {
  assert.throws(() => validatePackageFiles(files.filter(file => file.path !== 'scripts/toggle-board.py')),
    { message: 'Missing runtime or release file: scripts/toggle-board.py' });
});

test('runtime script references remain required if npm’s allowlist also omits them', t => {
  const cwd = mkdtempSync(join(process.env.RELAY_TEST_SCRATCH ?? '/tmp/opencode', 'relay-pack-list-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'src'));
  const source = new URL('../', import.meta.url);
  for (const path of ['herdr-plugin.toml', 'src/native-admin-cli.mjs']) copyFileSync(new URL(path, source), join(cwd, path));
  const manifest = JSON.parse(readFileSync(new URL('package.json', source), 'utf8'));
  const paths = ['scripts/toggle-board.py', 'scripts/install-native-backend.mjs', 'scripts/telemetry-report.mjs'];
  manifest.files = manifest.files.filter(path => !paths.includes(path));
  writeFileSync(join(cwd, 'package.json'), JSON.stringify(manifest));

  for (const path of paths) assert.throws(() => validatePackageFiles(files.filter(file => file.path !== path), { cwd }),
    { message: `Missing runtime or release file: ${path}` });
});

for (const path of ['src/upgrade-native-decisions.mjs', 'packages/opencode-relay/run-result-notice.mjs',
  'packages/opencode-relay/pty-client.py', 'scripts/upgrade-baseline-fixture.mjs', 'scripts/verify-upgrade.mjs',
  'scripts/verify-installer-handover.mjs', 'packages/opencode-relay/smoke-receivers.mjs', 'test/service-upgrade.test.mjs']) {
  test(`shipping ${path} is rejected`, () => {
    assert.throws(() => validatePackageFiles([...files, { path }]),
      { message: `Unexpected private, retired or development file: ${path}` });
  });
}
