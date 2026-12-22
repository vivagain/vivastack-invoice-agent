'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SETTINGS_PATH = path.join(__dirname, 'settings.json');

// Derived from https://antigravity.google/schemas/v1/settings.json
const ALLOWED_ENUMS = {
  agentMode: ['', 'accept-edits', 'auto', 'plan'],
  toolPermission: ['request-review', 'proceed-in-sandbox', 'always-proceed', 'strict'],
  artifactReviewPolicy: ['asks-for-review', 'agent-decides', 'always-proceed'],
};
const BOOLEAN_KEYS = new Set([
  'enableTerminalSandbox',
  'allowNonWorkspaceAccess',
  'notifications',
]);
const ALLOWED_TOP_LEVEL = new Set([
  ...Object.keys(ALLOWED_ENUMS),
  ...BOOLEAN_KEYS,
  'statusLine',
  'permissions',
]);
const ALLOWED_STATUS_LINE_KEYS = new Set([
  'type',
  'command',
  'enabled',
  'padding',
  'stack_with_default',
]);
const PERMISSION_RULE_RE = /^(command|read_file|write_file|read_url|execute_url|mcp|unsandboxed)\(.*\)$/;

function loadSettings() {
  return JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
}

test('settings.json conforms to Antigravity CLI settings schema and --settings flag constraints', () => {
  const settings = loadSettings();

  // agy 1.5.18 --settings rejects $schema and deprecated keys (hooks, enableTelemetry).
  assert.equal('$schema' in settings, false);
  assert.equal('hooks' in settings, false);
  assert.equal('enableTelemetry' in settings, false);

  for (const [key, value] of Object.entries(settings)) {
    assert.ok(ALLOWED_TOP_LEVEL.has(key), `Unexpected key: ${key}`);
    if (key in ALLOWED_ENUMS) {
      assert.ok(ALLOWED_ENUMS[key].includes(value), `Invalid enum value for ${key}: ${value}`);
    } else if (BOOLEAN_KEYS.has(key)) {
      assert.equal(typeof value, 'boolean', `Expected boolean for ${key}`);
    }
  }

  assert.equal(settings.enableTerminalSandbox, true);
  assert.equal(settings.toolPermission, 'proceed-in-sandbox');
  assert.equal(settings.allowNonWorkspaceAccess, false);
  assert.equal(settings.artifactReviewPolicy, 'asks-for-review');
});

test('permission rules match official action(target) syntax and enforce security invariants', () => {
  const { permissions } = loadSettings();
  assert.deepEqual(Object.keys(permissions).sort(), ['allow', 'ask', 'deny']);

  for (const listName of ['allow', 'ask', 'deny']) {
    assert.ok(Array.isArray(permissions[listName]));
    for (const rule of permissions[listName]) {
      assert.match(rule, PERMISSION_RULE_RE, `Invalid rule in ${listName}: ${rule}`);
    }
  }

  // Keep sandbox outbound network closed by default (read_url allow rules expand sandbox egress).
  assert.equal(
    permissions.allow.some(rule => rule.startsWith('read_url(')),
    false,
    'allow list should not open sandbox outbound network via read_url'
  );

  // Critical deny rules (Deny > Ask > Allow).
  for (const requiredDeny of [
    'read_file(secrets/)',
    'write_file(.env)',
    'write_file(.git/)',
    'write_file(.claude/)',
    'command(rm -rf)',
    'command(sudo)',
    'command(git push --force)',
    'command(git push -f)',
    'command(git commit --no-verify)',
  ]) {
    assert.ok(permissions.deny.includes(requiredDeny), `Missing required deny rule: ${requiredDeny}`);
  }
});

test('statusLine configuration matches agy CLI schema and references existing script', () => {
  const { statusLine } = loadSettings();
  assert.equal(typeof statusLine, 'object');
  assert.notEqual(statusLine, null);

  for (const key of Object.keys(statusLine)) {
    assert.ok(ALLOWED_STATUS_LINE_KEYS.has(key), `Unexpected statusLine key: ${key}`);
  }

  assert.equal(statusLine.type, 'command');
  assert.equal(statusLine.command, 'node .agents/statusline.js');
  assert.equal(statusLine.enabled, true);
  assert.equal(statusLine.padding, 0);
  assert.equal(statusLine.stack_with_default, false);

  const scriptPath = path.join(__dirname, 'statusline.js');
  assert.ok(fs.existsSync(scriptPath), `Missing statusline script: ${scriptPath}`);
});
