'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { patchPaths } = require('./run');
const REPO = path.resolve(__dirname, '../..');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'costlens-hooks-'));
  const hooks = path.join(root, '.codex/hooks');
  fs.mkdirSync(hooks, { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'run.js'), path.join(hooks, 'run.js'));
  fs.copyFileSync(path.join(__dirname, 'state.js'), path.join(hooks, 'state.js'));
  fs.copyFileSync(path.join(__dirname, 'agents-md-suggest.js'), path.join(hooks, 'agents-md-suggest.js'));
  fs.copyFileSync(path.join(REPO, '.gitleaks.toml'), path.join(root, '.gitleaks.toml'));
  fs.symlinkSync(path.join(REPO, '.claude'), path.join(root, '.claude'), 'dir');
  execFileSync('git', ['init', '-q', root]);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function call(event, extra = {}, env = {}, raw) {
    const result = spawnSync(process.execPath, [path.join(hooks, 'run.js')], {
      cwd: root, encoding: 'utf8',
      input: raw ?? JSON.stringify({ cwd: root, session_id: 'test/session', hook_event_name: event, ...extra }),
      env: {
        ...process.env,
        CLAUDE_PROJECT_DIR: root,
        VCW_HOOK_PROFILE: 'standard',
        VCW_DISABLED_HOOKS: '',
        ...env,
        // Prevent real audio playback in tests, while allowing explicit enable tests.
        ...(!('VCW_DISABLED_HOOKS' in env) ? { VCW_DISABLED_HOOKS: `codex:audio:${event}` } : {}),
      },
    });
    return { ...result, json: result.stdout ? JSON.parse(result.stdout) : null };
  }
  return { root, hooks, call };
}

test('patch parser covers add, update, delete and both rename paths', () => {
  assert.deepEqual(patchPaths('*** Begin Patch\n*** Add File: new file.js\n+x\n*** Update File: old.js\n*** Move to: moved.js\n@@\n*** Delete File: deleted.js\n*** End Patch'),
    ['new file.js', 'old.js', 'moved.js', 'deleted.js']);
});

for (const command of ['git commit --no-verify -m test', 'git push -f', 'git push --force']) {
  test(`Codex denies ${command} without executing it`, t => {
    const { call } = fixture(t);
    const { json, status } = call('PreToolUse', { tool_name: 'Bash', tool_input: { command } });
    assert.equal(status, 0);
    assert.equal(json.hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(json.hookSpecificOutput.hookEventName, 'PreToolUse');
  });
}

test('safe Bash input and force-with-lease pass', t => {
  const { call } = fixture(t);
  for (const command of ['git status', 'git push --force-with-lease', 'node --version']) {
    assert.notEqual(call('PreToolUse', { tool_name: 'Bash', tool_input: { command } }).json
      .hookSpecificOutput?.permissionDecision, 'deny');
  }
});

test('security commit guard accepts only the reviewed staged changes', t => {
  const { root, call } = fixture(t);
  const file = path.join(root, 'service.js');
  const stage = source => {
    fs.writeFileSync(file, source);
    execFileSync('git', ['add', '--', 'service.js'], { cwd: root });
  };
  const commit = { tool_name: 'Bash', tool_input: { command: 'git commit -m test' } };
  const decision = env => call('PreToolUse', commit, { SECURITY_REVIEWED: '', ...env }).json
    .hookSpecificOutput;
  stage('function authenticate() { return true; }\n');

  const blocked = decision();
  assert.equal(blocked.permissionDecision, 'deny');
  assert.match(blocked.permissionDecisionReason, /SECURITY TRIGGER/);
  assert.match(blocked.permissionDecisionReason, /mark-security-reviewed\.js/);
  assert.equal(decision({ VCW_HOOK_PROFILE: 'minimal' })?.permissionDecision, undefined);
  assert.equal(decision({ VCW_DISABLED_HOOKS: 'project:pre:bash:security-trigger' })?.permissionDecision, undefined);

  const marker = path.join(REPO, '.claude/hooks/scripts/mark-security-reviewed.js');
  execFileSync(process.execPath, [marker], { cwd: root });
  assert.equal(decision()?.permissionDecision, undefined);

  stage('function authenticate() { return false; }\n');
  assert.equal(decision().permissionDecision, 'deny');
});

test('all patch paths checked, including rename destination and deletion', t => {
  const { call } = fixture(t);
  for (const patch of [
    '*** Add File: okay.js\n+ok\n*** Update File: eslint.config.js',
    '*** Update File: source.js\n*** Move to: .prettierrc',
    '*** Delete File: biome.json',
  ]) {
    assert.equal(call('PreToolUse', { tool_name: 'apply_patch', tool_input: { command: patch } })
      .json.hookSpecificOutput.permissionDecision, 'deny');
  }
});

test('profiles and explicit disabled IDs preserve Claude semantics', t => {
  const { call } = fixture(t);
  const force = { tool_name: 'Bash', tool_input: { command: 'git push --force' } };
  assert.deepEqual(call('PreToolUse', force, { VCW_HOOK_PROFILE: 'minimal' }).json, {});
  const bypass = { tool_name: 'Bash', tool_input: { command: 'git commit --no-verify' } };
  assert.deepEqual(call('PreToolUse', bypass, { VCW_DISABLED_HOOKS: 'vcw:pre:bash:block-no-verify' }).json, {});
  assert.equal(call('PreToolUse', bypass, { VCW_HOOK_PROFILE: 'minimal' })
    .json.hookSpecificOutput.permissionDecision, 'deny');
});

test('scratch documents warn without blocking and respect the Claude hook ID', t => {
  const { call } = fixture(t);
  const scratch = { tool_name: 'apply_patch', tool_input: { command: '*** Add File: NOTES.md' } };
  const result = call('PreToolUse', scratch).json.hookSpecificOutput;
  assert.match(result.additionalContext, /ad-hoc scratch file/);
  assert.equal(result.permissionDecision, undefined);
  assert.deepEqual(call('PreToolUse', scratch, { VCW_HOOK_PROFILE: 'minimal' }).json, {});
  assert.deepEqual(call('PreToolUse', scratch, { VCW_DISABLED_HOOKS: 'vcw:pre:write:doc-file-warning' }).json, {});
  scratch.tool_input.command = '*** Add File: docs/NOTES.md';
  assert.deepEqual(call('PreToolUse', scratch).json, {});
});

test('PR notices handle Codex shell text and structured output', t => {
  const { call } = fixture(t);
  const url = 'https://github.com/example/repo/pull/42';
  for (const response of [`Created ${url}\n`, { output: `Created ${url}\n` }]) {
    const { json } = call('PostToolUse', {
      tool_name: 'Bash', tool_input: { command: 'gh pr create' }, tool_response: response,
    });
    assert.ok(json.hookSpecificOutput.additionalContext.includes(`PR created: ${url}`));
  }
});

test('PostToolUse does not treat MCP path arguments as edits', t => {
  const { root, call } = fixture(t);
  fs.writeFileSync(path.join(root, 'broken.json'), '{broken');
  const { json } = call('PostToolUse', {
    tool_name: 'mcp__fs__read', tool_input: { path: 'broken.json' },
  });
  assert.deepEqual(json, {});
  assert.equal(call('Stop').json.systemMessage, undefined);
});

test('model usage records only token counters and respects the Claude hook ID', t => {
  const { hooks, call } = fixture(t);
  const input = {
    model: 'gpt-6.2-sol', status: 'completed', error: 'private error',
    transcript_path: '/private/transcript.jsonl',
    token_usage: { input_tokens: 50, cached_input_tokens: 0, output_tokens: 8, total_tokens: 58, other: 42 },
  };
  assert.deepEqual(call('PostModelRequest', input).json, {});
  call('PostModelRequest', { ...input, token_usage: null });
  call('PostModelRequest', input, { VCW_HOOK_PROFILE: 'minimal' });
  call('PostModelRequest', input, { VCW_DISABLED_HOOKS: 'vcw:stop:cost-tracker' });
  const rows = fs.readFileSync(path.join(hooks, 'state/metrics/model-usage.jsonl'), 'utf8').trim().split('\n');
  assert.equal(rows.length, 1);
  const { ts, session, ...record } = JSON.parse(rows[0]);
  assert.ok(Number.isFinite(Date.parse(ts)));
  assert.match(session, /^[a-f0-9]{24}$/);
  assert.deepEqual(record, {
    model: 'gpt-6.2-sol', status: 'completed',
    usage: { input_tokens: 50, cached_input_tokens: 0, output_tokens: 8, total_tokens: 58 },
  });
});

test('post-edit diagnostics become Codex context and track every file', t => {
  const { root, hooks, call } = fixture(t);
  fs.writeFileSync(path.join(root, 'broken.json'), '{broken');
  fs.writeFileSync(path.join(root, 'script.js'), 'console.log("test");');
  const result = call('PostToolUse', { tool_name: 'apply_patch', tool_input: {
    command: '*** Update File: broken.json\n*** Add File: script.js',
  } });
  assert.equal(result.status, 0);
  assert.match(result.json.hookSpecificOutput.additionalContext, /Quality gate/);
  assert.match(result.json.hookSpecificOutput.additionalContext, /console.log/);
  const tmp = path.join(hooks, 'state/tmp');
  const files = fs.readFileSync(path.join(tmp, fs.readdirSync(tmp).find(file => file.endsWith('-files.txt'))), 'utf8');
  assert.match(files, /broken.json/);
  assert.match(files, /script.js/);
});

test('symlinks outside the repo are excluded from post-edit reads', t => {
  const { root, hooks, call } = fixture(t);
  fs.symlinkSync(path.join(REPO, 'package.json'), path.join(root, 'outside.json'));
  assert.deepEqual(call('PostToolUse', { tool_name: 'apply_patch', tool_input: {
    command: '*** Update File: outside.json',
  } }).json, {});
  assert.ok(!fs.existsSync(path.join(hooks, 'state/tmp')) ||
    !fs.readdirSync(path.join(hooks, 'state/tmp')).some(file => file.endsWith('-files.txt')));
});

test('Stop checks JS syntax, clears pending files and restores repo-local activity', t => {
  const { root, hooks, call } = fixture(t);
  fs.writeFileSync(path.join(root, 'syntax.js'), 'const = ;');
  call('PostToolUse', { tool_name: 'apply_patch', tool_input: { command: '*** Add File: syntax.js' } });
  const stop = call('Stop');
  assert.equal(stop.status, 0);
  assert.match(stop.json.systemMessage, /SyntaxError/);
  assert.equal(call('Stop').json.systemMessage, undefined);
  const start = call('SessionStart');
  assert.match(start.json.hookSpecificOutput.additionalContext, /syntax.js/);
  assert.ok(fs.readdirSync(path.join(hooks, 'state/sessions')).some(file => file.endsWith('.json')));
});

function userMessage(...texts) {
  return {
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      item: { type: 'UserMessage', content: texts.map(text => ({ type: 'text', text })) },
    },
  };
}

test('AGENTS.md drafts use user events and skip expanded skills and runtime context', t => {
  const { root, hooks, call } = fixture(t);
  const transcript = path.join(root, 'rollout.jsonl');
  const injected = userMessage('Never skip this internal validation.');
  injected.payload.item.isMeta = true;
  const rows = [
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [
      { type: 'input_text', text: 'Always follow this expanded skill.' },
    ] } },
    injected,
    userMessage('<skill>Always follow this skill.</skill>'),
    userMessage('# AGENTS.md instructions for this repo\nAlways run internal tests.'),
    userMessage('<environment_context>Never copy this context.</environment_context>'),
    userMessage('From now on, run tests from the repository root.', 'Token=example-value'),
    { type: 'event_msg', payload: { type: 'user_message', message: 'No, use the common test helper.' } },
  ];
  fs.writeFileSync(transcript, ['{incomplete', ...rows.map(row => JSON.stringify(row))].join('\n'));
  const input = { transcript_path: transcript };
  assert.equal(call('Stop', input).status, 0);
  assert.equal(call('Stop', input).status, 0);
  const sessions = path.join(hooks, 'state/sessions');
  const drafts = fs.readdirSync(sessions).filter(file => file.endsWith('-agents-md-suggest.md'));
  assert.equal(drafts.length, 1);
  const draft = fs.readFileSync(path.join(sessions, drafts[0]), 'utf8');
  assert.match(draft, /From now on, run tests from the repository root\. Token=\[REDACTED\]/);
  assert.match(draft, /No, use the common test helper\./);
  assert.doesNotMatch(draft, /expanded skill|internal validation|Always follow this skill|internal tests|Never copy this context|example-value/);
  assert.equal(fs.existsSync(path.join(root, 'AGENTS.md')), false);
  const context = call('SessionStart').json.hookSpecificOutput.additionalContext;
  assert.ok(context.includes(drafts[0]));
  assert.doesNotMatch(context, /common test helper/);
});

test('AGENTS.md drafts respect hook profiles and ignore empty, missing, and internal-only transcripts', t => {
  const { root, hooks, call } = fixture(t);
  const transcript = path.join(root, 'rollout.jsonl');
  const input = { transcript_path: transcript };
  assert.equal(call('Stop', input).status, 0);
  fs.writeFileSync(transcript, JSON.stringify(userMessage('<user_shell_command>Never copy me.</user_shell_command>')));
  call('Stop', input);
  fs.writeFileSync(transcript, '');
  call('Stop', input);
  fs.writeFileSync(transcript, JSON.stringify(userMessage('Always run the test suite.')));
  call('Stop', input, { VCW_HOOK_PROFILE: 'minimal' });
  call('Stop', input, { VCW_DISABLED_HOOKS: 'project:stop:agents-md-suggest' });
  call('Stop', { ...input, stop_hook_active: true });
  const sessions = path.join(hooks, 'state/sessions');
  assert.ok(fs.readdirSync(sessions).every(file => !file.endsWith('.md')));
});

test('Bash logs mask secrets and state stays in Codex directory', t => {
  const { hooks, call } = fixture(t);
  call('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'echo password=example-value' } });
  const log = fs.readFileSync(path.join(hooks, 'state/bash-commands.log'), 'utf8');
  assert.match(log, /REDACTED/);
  assert.doesNotMatch(log, /example-value/);
});

test('invalid or oversized input fails closed', t => {
  const { call } = fixture(t);
  for (const raw of ['{invalid', 'x'.repeat(1024 * 1024 + 1)]) {
    assert.equal(call('PreToolUse', {}, {}, raw).status, 2);
  }
});

test('manifest contains only implemented events and portable quoted commands', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO, '.codex/hooks.json'), 'utf8'));
  assert.deepEqual(Object.keys(manifest.hooks).sort(),
    ['SessionStart', 'PreToolUse', 'PostToolUse', 'PostModelRequest', 'PreCompact', 'PostCompact',
      'SubagentStart', 'SubagentStop', 'Stop', 'SessionEnd', 'PermissionRequest'].sort());
  for (const groups of Object.values(manifest.hooks)) {
    for (const group of groups) for (const handler of group.hooks) {
      assert.equal(handler.type, 'command');
      assert.equal(handler.command, 'node "$(git rev-parse --show-toplevel)/.codex/hooks/run.js"');
    }
  }
});
