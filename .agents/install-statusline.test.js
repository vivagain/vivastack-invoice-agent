'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { installStatusline, buildCommand } = require('./install-statusline.js');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-statusline-install-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('installStatusline creates settings.json when missing and preserves directory', () => {
  withTempDir((dir) => {
    const settingsPath = path.join(dir, 'nested', 'settings.json');
    const statuslinePath = path.join(__dirname, 'statusline.js');

    const result = installStatusline({ settingsPath, statuslinePath });
    assert.equal(result.settingsPath, settingsPath);
    assert.equal(result.command, buildCommand(statuslinePath));

    const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.deepEqual(saved, {
      statusLine: {
        type: 'command',
        command: `node ${statuslinePath}`,
        enabled: true,
      },
    });
  });
});

test('installStatusline preserves existing settings and statusLine fields', () => {
  withTempDir((dir) => {
    const settingsPath = path.join(dir, 'settings.json');
    const statuslinePath = path.join(__dirname, 'statusline.js');
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        agentMode: 'accept-edits',
        statusLine: {
          type: 'command',
          command: 'node /old/worktree/.agents/statusline.js',
          enabled: false,
          padding: 1,
          stack_with_default: false,
        },
      }),
      'utf8',
    );

    installStatusline({ settingsPath, statuslinePath });
    const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(saved.agentMode, 'accept-edits');
    assert.deepEqual(saved.statusLine, {
      type: 'command',
      command: `node ${statuslinePath}`,
      enabled: true,
      padding: 1,
      stack_with_default: false,
    });
  });
});

test('installStatusline throws on invalid JSON without overwriting', () => {
  withTempDir((dir) => {
    const settingsPath = path.join(dir, 'settings.json');
    fs.writeFileSync(settingsPath, '{invalid json', 'utf8');

    assert.throws(() => installStatusline({ settingsPath }), SyntaxError);
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), '{invalid json');
  });
});

test('CLI updates target via --settings flag', () => {
  withTempDir((dir) => {
    const settingsPath = path.join(dir, 'settings.json');
    const scriptPath = path.join(__dirname, 'install-statusline.js');
    const statuslinePath = path.join(__dirname, 'statusline.js');

    execFileSync('node', [scriptPath, '--settings', settingsPath], { encoding: 'utf8' });
    const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(saved.statusLine.command, `node ${statuslinePath}`);
    assert.equal(saved.statusLine.enabled, true);
  });
});

test('buildCommand safely quotes spaces and shell metacharacters and rejects control chars', () => {
  assert.equal(buildCommand('/tmp/a b/statusline.js'), "node '/tmp/a b/statusline.js'");
  assert.equal(buildCommand("/tmp/a'b/statusline.js"), "node '/tmp/a'\\''b/statusline.js'");
  assert.equal(buildCommand('/tmp/a";id;#/statusline.js'), "node '/tmp/a\";id;#/statusline.js'");
  assert.equal(buildCommand('/tmp/$(id)/`id`/statusline.js'), "node '/tmp/$(id)/`id`/statusline.js'");
  assert.equal(buildCommand('/tmp/R&D/statusline.js'), "node '/tmp/R&D/statusline.js'");
  assert.throws(() => buildCommand(''), /non-empty/);
  assert.throws(() => buildCommand('/tmp/bad\npath/statusline.js'), /control characters/);
  assert.throws(() => buildCommand('/tmp/bad\0path/statusline.js'), /control characters/);
});
