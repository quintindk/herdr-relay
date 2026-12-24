import assert from 'node:assert/strict';
import test from 'node:test';
import { headlessNoticeTools, headlessSessionPermissions, withHeadlessWorkerTools } from '../src/headless-permissions.mjs';

const directory = '/workspace';
const contract = '.opencode/skills/inbox-sweep/SKILL.md';
const denyAll = { action: '*', resource: '*', effect: 'deny' };
const rule = (action, resource = '*', effect = 'allow') => ({ action, resource, effect });
const grant = (shell, options) => ({ directory, contract, permissions: { mcp: false, shell }, ...options });

// OpenCode 2.5.1 checks workspace-relative resources and picks the last matching glob.
const matches = (value, pattern) => new RegExp(`^${RegExp.escape(pattern).replaceAll('\\*', '.*')}$`, 's').test(value);
const effect = (rules, action, resource = 'notes.md') => rules.findLast(r => matches(action, r.action) && matches(resource, r.resource))?.effect;

function assertReadAccess(rules) {
  for (const [action, resource] of [['read', contract], ['read', 'notes.md'], ['read', '/tmp/opencode/fixture.txt'],
    ['external_directory', '/tmp/opencode/fixture.txt'], ['glob', '**/*.md'], ['grep', 'needle'], ['skill', 'inbox-sweep']]) {
    assert.equal(effect(rules, action, resource), 'allow', `${action} ${resource}`);
  }
}

function assertEnvProtection(rules, actions) {
  for (const action of actions) {
    for (const prefix of ['', 'nested/', '/tmp/opencode/']) {
      for (const filename of ['.env', '.env.local', 'job.env', 'job.env.production', '.env.example.local']) {
        assert.equal(effect(rules, action, prefix + filename), 'deny', `${action} ${prefix}${filename}`);
      }
      assert.equal(effect(rules, action, `${prefix}.env.example`), 'allow', `${action} ${prefix}.env.example`);
    }
  }
}

for (const shell of [false, true]) {
  test(`active headless sessions protect .env and respect shell: ${shell}`, () => {
    const rules = headlessSessionPermissions(grant(shell));
    assert.deepEqual(rules[0], denyAll);
    assertReadAccess(rules);
    for (const action of ['shell', 'relay_shell_call', 'write', 'edit']) assert.equal(effect(rules, action), shell ? 'allow' : 'deny', action);
    assert.equal(effect(rules, 'execute'), 'deny');
    assertEnvProtection(rules, shell ? ['read', 'write', 'edit'] : ['read']);
  });

  test(`legacy saved permissions upgrade idempotently with shell: ${shell}`, () => {
    const legacy = [denyAll, rule('read', `${directory}/${contract}`), rule('read', `${directory}/notes.md`),
      rule('relay_headless_permissions'), ...(shell ? [rule('relay_shell_call'), rule('shell')] : [])];
    const upgraded = withHeadlessWorkerTools(legacy);
    assert.deepEqual(upgraded.slice(0, legacy.length), legacy);
    assertReadAccess(upgraded);
    for (const action of ['shell', 'write', 'edit']) assert.equal(effect(upgraded, action), shell ? 'allow' : 'deny', action);
    assertEnvProtection(upgraded, shell ? ['read', 'write', 'edit'] : ['read']);
    assert.deepEqual(withHeadlessWorkerTools(upgraded), upgraded);
  });
}

test('readiness allows contract inspection but not shell or file writes, even with shell granted', () => {
  const rules = headlessSessionPermissions(grant(true, { readiness: true }));
  assertReadAccess(rules);
  assertEnvProtection(rules, ['read']);
  for (const action of ['shell', 'relay_shell_call', 'write', 'edit', 'execute']) assert.equal(effect(rules, action), 'deny', action);
  assert.deepEqual(withHeadlessWorkerTools(rules), rules);
});

test('notice-only permissions contain only notice tools regardless of grant', () => {
  const rules = headlessSessionPermissions(grant(true, { noticeOnly: true, permissions: { mcp: true, shell: true } }), [{ id: 'mcp_fixture' }]);
  assert.deepEqual(rules, [denyAll, ...headlessNoticeTools.map(action => rule(action))]);
});

test('upgrading partial rules repairs stale and conflicting .env precedence without duplicating wildcard allows', () => {
  const partial = Object.freeze([denyAll, rule('glob', '*', 'deny'), rule('read', '*.env', 'deny'), rule('read'),
    rule('read', '*.env.example'), rule('read', '*.env.*', 'deny'), rule('read', '*.env.*')]);
  const upgraded = withHeadlessWorkerTools(partial);
  assert.deepEqual(upgraded.slice(0, partial.length), partial);
  assert.equal(upgraded.filter(r => r.action === 'read' && r.resource === '*' && r.effect === 'allow').length, 1);
  assertReadAccess(upgraded);
  assertEnvProtection(upgraded, ['read']);
  assert.deepEqual(withHeadlessWorkerTools(upgraded), upgraded);
});

test('legacy shell allows overridden by specific or catch-all denies do not grant writes', () => {
  for (const deny of [rule('shell', '*', 'deny'), denyAll]) {
    const upgraded = withHeadlessWorkerTools([denyAll, rule('shell'), deny]);
    const reapplied = withHeadlessWorkerTools(upgraded);
    for (const rules of [upgraded, reapplied]) {
      assertReadAccess(rules);
      for (const action of ['shell', 'write', 'edit']) assert.equal(effect(rules, action), 'deny', action);
    }
    assert.deepEqual(reapplied, upgraded);
  }
});

test('a later wildcard deny supersedes a required action allow when deciding what to append', () => {
  const legacy = [denyAll, rule('read'), rule('read', '*', 'deny')];
  const upgraded = withHeadlessWorkerTools(legacy);
  assert.deepEqual(upgraded.slice(0, legacy.length), legacy);
  assertReadAccess(upgraded);
  assertEnvProtection(upgraded, ['read']);
  assert.deepEqual(withHeadlessWorkerTools(upgraded), upgraded);
});
