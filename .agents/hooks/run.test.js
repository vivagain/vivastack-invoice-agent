'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');

const { detectLanguages, isUnderClaudeDir, mcpServerName, classifyMcpError } = require('./run');
const REPO = path.resolve(__dirname, '../..');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hooks-test-'));
  const agentsDir = path.join(root, '.agents');
  const hooksDir = path.join(agentsDir, 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'run.js'), path.join(hooksDir, 'run.js'));
  fs.copyFileSync(path.join(__dirname, 'state.js'), path.join(hooksDir, 'state.js'));
  fs.copyFileSync(path.join(REPO, '.gitleaks.toml'), path.join(root, '.gitleaks.toml'));
  fs.symlinkSync(path.join(REPO, '.claude'), path.join(root, '.claude'), 'dir');
  execFileSync('git', ['init', '-q', root]);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  function call(event, extra = {}, env = {}, raw) {
    const payload = {
      conversationId: 'conv-test-1',
      workspacePaths: [root],
      cwd: root,
      hookEventName: event,
      ...extra,
    };
    const result = spawnSync(process.execPath, [path.join(hooksDir, 'run.js')], {
      cwd: agentsDir,
      encoding: 'utf8',
      input: raw ?? JSON.stringify(payload),
      env: {
        ...process.env,
        VCW_HOOK_PROFILE: 'standard',
        VCW_DISABLED_HOOKS: '',
        ...env,
      },
    });
    return {
      ...result,
      json: result.stdout ? JSON.parse(result.stdout) : null,
    };
  }

  return { root, hooksDir, call };
}

test('helper utilities classify MCP server names, errors, and .claude paths', () => {
  assert.equal(mcpServerName('mcp_context7__query_docs'), 'context7');
  assert.equal(classifyMcpError('HTTP 401 unauthorized'), 'auth_error');
  assert.equal(classifyMcpError('429 rate limit exceeded'), 'rate_limit');
  assert.equal(classifyMcpError('503 transport closed'), 'transport_error');
  assert.equal(classifyMcpError('unexpected crash'), 'server_error');
  assert.equal(isUnderClaudeDir('.claude/settings.json', REPO, REPO), true);
  assert.equal(isUnderClaudeDir(path.join(REPO, '.claude/hooks/hooks.json'), REPO, REPO), true);
  assert.equal(isUnderClaudeDir('.agents/hooks.json', REPO, REPO), false);
});

for (const cmd of ['git commit --no-verify -m test', 'git push -f', 'git push --force']) {
  test(`PreToolUse denies dangerous run_command: ${cmd}`, (t) => {
    const { call } = fixture(t);
    const { status, json } = call('PreToolUse', {
      toolCall: { id: 't1', name: 'run_command', args: { CommandLine: cmd } },
    });
    assert.equal(status, 0);
    assert.equal(json.decision, 'deny');
    assert.ok(json.reason.length > 0);
  });
}

test('PreToolUse allows safe run_command and force-with-lease', (t) => {
  const { call } = fixture(t);
  for (const cmd of ['git status', 'git push --force-with-lease', 'node --version']) {
    const { status, json } = call('PreToolUse', {
      toolCall: { id: 't2', name: 'run_command', args: { CommandLine: cmd } },
    });
    assert.equal(status, 0);
    assert.deepEqual(json, { decision: 'allow' });
  }
});

test('PreToolUse blocks edits under .claude/ (read-only policy) and linter configs', (t) => {
  const { root, call } = fixture(t);
  const claudeEdit = call('PreToolUse', {
    toolCall: { id: 't3', name: 'edit_file', args: { Path: path.join(root, '.claude/settings.json') } },
  });
  assert.equal(claudeEdit.status, 0);
  assert.equal(claudeEdit.json.decision, 'deny');
  assert.match(claudeEdit.json.reason, /\.claude\//);

  const eslintWrite = call('PreToolUse', {
    toolCall: { id: 't4', name: 'write_file', args: { Path: path.join(root, 'eslint.config.js') } },
  });
  assert.equal(eslintWrite.status, 0);
  assert.equal(eslintWrite.json.decision, 'deny');

  const normalEdit = call('PreToolUse', {
    toolCall: { id: 't5', name: 'edit_file', args: { Path: path.join(root, 'src/index.ts') } },
  });
  assert.equal(normalEdit.status, 0);
  assert.deepEqual(normalEdit.json, { decision: 'allow' });
});

test('VCW_HOOK_PROFILE and VCW_DISABLED_HOOKS match Claude semantics', (t) => {
  const { call } = fixture(t);
  const forcePush = {
    toolCall: { id: 't6', name: 'run_command', args: { CommandLine: 'git push --force' } },
  };
  assert.deepEqual(call('PreToolUse', forcePush, { VCW_HOOK_PROFILE: 'minimal' }).json, { decision: 'allow' });

  const noVerify = {
    toolCall: { id: 't7', name: 'run_command', args: { CommandLine: 'git commit --no-verify -m x' } },
  };
  assert.equal(call('PreToolUse', noVerify, { VCW_HOOK_PROFILE: 'minimal' }).json.decision, 'deny');
  assert.deepEqual(
    call('PreToolUse', noVerify, { VCW_DISABLED_HOOKS: 'vcw:pre:bash:block-no-verify' }).json,
    { decision: 'allow' },
  );
});

test('security-trigger denies unreviewed security commits and allows marked commits', (t) => {
  const { root, call } = fixture(t);
  fs.writeFileSync(path.join(root, 'auth.js'), 'function authenticate() { return true; }\n');
  execFileSync('git', ['add', '--', 'auth.js'], { cwd: root });

  const commitCall = {
    toolCall: { id: 't8', name: 'run_command', args: { CommandLine: 'git commit -m test' } },
  };
  const denied = call('PreToolUse', commitCall, { SECURITY_REVIEWED: '' });
  assert.equal(denied.json.decision, 'deny');
  assert.match(denied.json.reason, /SECURITY TRIGGER/);

  execFileSync(process.execPath, [path.join(REPO, '.claude/hooks/scripts/mark-security-reviewed.js')], { cwd: root });
  const allowed = call('PreToolUse', commitCall, { SECURITY_REVIEWED: '' });
  assert.deepEqual(allowed.json, { decision: 'allow' });
});

test('PostToolUse records masked command logs, tracks edits, and backs off failing MCP servers', (t) => {
  const { root, hooksDir, call } = fixture(t);

  const cmdRes = call('PostToolUse', {
    toolCall: { id: 'p1', name: 'run_command', args: { CommandLine: 'echo password=super-secret' } },
  });
  assert.equal(cmdRes.status, 0);
  assert.deepEqual(cmdRes.json, {});
  const cmdLog = fs.readFileSync(path.join(hooksDir, 'state/bash-commands.log'), 'utf8');
  assert.match(cmdLog, /REDACTED/);
  assert.doesNotMatch(cmdLog, /super-secret/);

  const badJs = path.join(root, 'bad.js');
  fs.writeFileSync(badJs, 'const = ;\n');
  const editRes = call('PostToolUse', {
    toolCall: { id: 'p2', name: 'write_file', args: { Path: badJs } },
  });
  assert.deepEqual(editRes.json, {});

  const stopRes = call('Stop', { continuationActive: false, terminationReason: 'NO_TOOL_CALL' });
  assert.equal(stopRes.status, 0);
  assert.equal(stopRes.json.decision, 'stop');
  assert.match(stopRes.stderr, /SyntaxError/);

  // MCP failure backoff via PostToolUse error -> PreToolUse deny
  call('PostToolUse', {
    toolCall: { id: 'p3', name: 'mcp_demo__search', args: {} },
    error: 'HTTP 429 rate limit',
  });
  const mcpBlocked = call('PreToolUse', {
    toolCall: { id: 'p4', name: 'mcp_demo__search', args: {} },
  });
  assert.equal(mcpBlocked.json.decision, 'deny');
  assert.match(mcpBlocked.json.reason, /unhealthy/);
});

test('SessionStart returns injectSteps with nested systemMessage', (t) => {
  const { call } = fixture(t);
  const { status, json } = call('SessionStart');
  assert.equal(status, 0);
  assert.ok(Array.isArray(json.injectSteps));
  assert.equal(typeof json.injectSteps[0].systemMessage.systemMessage, 'string');
  assert.match(json.injectSteps[0].systemMessage.systemMessage, /\.claude\/ is read-only/);
});

test('malformed or oversized stdin fails closed with exit code 2', (t) => {
  const { call } = fixture(t);
  for (const raw of ['{bad-json', 'x'.repeat(1024 * 1024 + 1)]) {
    const res = call('PreToolUse', {}, {}, raw);
    assert.equal(res.status, 2);
  }
});

test('detectLanguages discovers nested subprojects and skips ignored directories', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lang-detect-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.mkdirSync(path.join(root, 'app', 'infra', 'cdk'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules', 'fake'), { recursive: true });
  fs.mkdirSync(path.join(root, '.venv', 'fake'), { recursive: true });
  fs.writeFileSync(path.join(root, 'app', 'pyproject.toml'), '[project]\nname = "demo"\n');
  fs.writeFileSync(path.join(root, 'app', 'infra', 'cdk', 'package.json'), '{}');
  fs.writeFileSync(path.join(root, 'app', 'infra', 'cdk', 'tsconfig.json'), '{}');
  fs.writeFileSync(path.join(root, 'node_modules', 'fake', 'Cargo.toml'), '');
  fs.writeFileSync(path.join(root, '.venv', 'fake', 'go.mod'), '');

  assert.deepEqual(detectLanguages(root), ['python', 'typescript']);
});

test('.agents/hooks.json adheres to Antigravity hooks schema', () => {
  const hooksJson = JSON.parse(fs.readFileSync(path.join(REPO, '.agents/hooks.json'), 'utf8'));
  assert.ok(hooksJson['vivastack-guards'], 'vivastack-guards hook entry required');
  assert.equal(hooksJson['vivastack-audio'].enabled, true);
  const guards = hooksJson['vivastack-guards'];
  assert.ok(Array.isArray(guards.SessionStart));
  assert.equal(guards.SessionStart[0].type, 'command');
  assert.equal(guards.SessionStart[0].command, 'node ./hooks/run.js');
  assert.ok(Array.isArray(guards.PreToolUse));
  assert.ok(guards.PreToolUse[0].matcher.includes('run_command'));
  assert.ok(Array.isArray(guards.PostToolUse));
  assert.notEqual(guards.PostToolUse[0].matcher, '*');
  assert.ok(guards.PostToolUse[0].matcher.includes('run_command'));
  assert.ok(guards.PostToolUse[0].matcher.includes('edit_file'));
  assert.ok(guards.PostToolUse[0].matcher.includes('mcp_.*'));
  assert.ok(Array.isArray(guards.Stop));
  assert.equal(guards.Stop[0].command, 'node ./hooks/run.js');
});
