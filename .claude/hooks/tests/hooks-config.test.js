'use strict';
/**
 * フックの登録内容のテスト。
 * - .claude/hooks/hooks.json（プラグイン版）と .claude/settings.json の hooks が同じであること
 * - スキル読み込み時のシェルコマンド（PreSkillShellCommand）にも git を止めるフックが登録されていること
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const CLAUDE_DIR = path.resolve(__dirname, '..', '..');
const CONFIGS = {
  'hooks/hooks.json': path.join(CLAUDE_DIR, 'hooks', 'hooks.json'),
  'settings.json': path.join(CLAUDE_DIR, 'settings.json'),
};

function loadHooks(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8')).hooks;
}

// 並び順は見ず、（イベント, matcher, handler）の組を集合として比べる
function entriesOf(hooks) {
  const entries = [];
  for (const [event, groups] of Object.entries(hooks)) {
    for (const group of groups) {
      for (const handler of group.hooks) {
        entries.push(JSON.stringify({ event, matcher: group.matcher ?? null, handler }));
      }
    }
  }
  return entries.sort();
}

function parseCommand(command) {
  const match = command.match(/run-with-flags\.js\s+(\S+)\s+(\S+)\s+(\S+)/);
  return match ? { hookId: match[1], script: path.basename(match[2]), profiles: match[3] } : null;
}

function handlersFor(hooks, event, matcher) {
  return (hooks[event] || [])
    .filter(group => group.matcher === matcher)
    .flatMap(group => group.hooks)
    .map(handler => ({ ...handler, parsed: parseCommand(handler.command) }));
}

test('hooks-config: hooks.json and settings.json register the same hooks', () => {
  const [pluginHooks, settingsHooks] = Object.values(CONFIGS).map(loadHooks);
  assert.deepEqual(entriesOf(settingsHooks), entriesOf(pluginHooks));
});

const SKILL_SHELL_GUARDS = [
  {
    script: 'block-no-verify.js',
    hookId: 'vcw:pre-skill-shell:bash:block-no-verify',
    toolUseHookId: 'vcw:pre:bash:block-no-verify',
  },
  {
    script: 'block-force-push.js',
    hookId: 'project:pre-skill-shell:bash:block-force-push',
    toolUseHookId: 'project:pre:bash:block-force-push',
  },
];

for (const [name, file] of Object.entries(CONFIGS)) {
  test(`hooks-config: ${name} registers only git guards on PreSkillShellCommand (Bash)`, () => {
    const hooks = loadHooks(file);
    const handlers = handlersFor(hooks, 'PreSkillShellCommand', 'Bash');
    assert.deepEqual(
      handlers.map(h => h.parsed?.hookId).sort(),
      SKILL_SHELL_GUARDS.map(g => g.hookId).sort()
    );

    const toolUse = handlersFor(hooks, 'PreToolUse', 'Bash');
    for (const guard of SKILL_SHELL_GUARDS) {
      const handler = handlers.find(h => h.parsed?.hookId === guard.hookId);
      const twin = toolUse.find(h => h.parsed?.hookId === guard.toolUseHookId);
      assert.ok(twin, `${guard.toolUseHookId} must stay on PreToolUse`);
      // PreToolUse と同じスクリプト・プロファイルで動かす
      assert.equal(handler.parsed.script, guard.script);
      assert.equal(handler.parsed.script, twin.parsed.script);
      assert.equal(handler.parsed.profiles, twin.parsed.profiles);
      assert.equal(handler.type, 'command');
      assert.ok(handler.timeout > 0);
    }
  });
}
