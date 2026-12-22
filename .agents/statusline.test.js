'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  formatStatusLine,
  formatCompactTokens,
  formatResetDuration,
  extractQuotaLimits,
  renderProgressBar,
  parseGitStatus,
  visibleLength,
  truncateAnsi,
  sanitize,
} = require('./statusline');

const SCRIPT_PATH = path.join(__dirname, 'statusline.js');

test('renders primary line plus 5-hour and weekly quota line from Antigravity quota buckets', () => {
  const output = formatStatusLine(
    {
      model: { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon (High)' },
      effort: 'high',
      workspace: { current_dir: '/home/user/works/vivastack' },
      vcs: { branch: 'feat/agy-statusline', dirty: true },
      context_window: { used_percentage: 42.3, context_window_size: 200000 },
      quota: {
        'gemini-5h': {
          remaining_fraction: 0.84,
          reset_in_seconds: 1 * 3600 + 41 * 60,
          disabled: false,
        },
        'gemini-weekly': {
          remaining_fraction: 0.04,
          reset_in_seconds: 23 * 3600 + 1 * 60,
          disabled: false,
        },
        '3p-5h': {
          remaining_fraction: 0.99,
          reset_in_seconds: 5 * 3600,
          disabled: false,
        },
        '3p-weekly': {
          remaining_fraction: 0.95,
          reset_in_seconds: 5 * 86400,
          disabled: false,
        },
      },
      cost: { estimated: 0.123 },
      agent_mode: 'accept-edits',
      sandbox: { enabled: true },
      subagents: [{ name: 'reviewer', status: 'running' }],
      bg_tasks: 2,
      agent_state: 'working',
      terminal_width: 160,
    },
    { useColor: false, disableGitFallback: true }
  );

  // Effort "high" is already present in "Gemini 4 Neon (High)", so do not duplicate it.
  assert.equal(output.includes('(High) (high)'), false);
  const lines = output.split('\n');
  assert.equal(lines.length, 2);
  assert.equal(
    lines[0],
    'Gemini 4 Neon (High) │ vivastack (feat/agy-statusline*) │ ███░░░░░ 42% (84.6k/200k) │ $0.12 │ accept-edits · sandbox · sub:1 · bg:2 · WORKING'
  );
  assert.equal(
    lines[1],
    'Usage ██░░░░░░░░ 16% (resets in 1h 41m) | Weekly ██████████ 96% (resets in 23h 1m)'
  );
});

test('selects 3p quota buckets for Claude/GPT models and skips disabled buckets', () => {
  const output = formatStatusLine(
    {
      model: { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' },
      quota: {
        'gemini-5h': { remaining_fraction: 0.9, reset_in_seconds: 3600 },
        'gemini-weekly': { remaining_fraction: 0.8, reset_in_seconds: 86400 },
        '3p-5h': { remaining_fraction: 0.65, reset_in_seconds: 2 * 3600 + 15 * 60 },
        '3p-weekly': { remaining_fraction: 0.25, reset_in_seconds: 3 * 86400 + 3 * 3600 + 59 * 60 },
      },
      terminal_width: 120,
    },
    { useColor: false, disableGitFallback: true }
  );

  assert.equal(
    output,
    [
      'Claude Sonnet 4.6',
      'Usage ████░░░░░░ 35% (resets in 2h 15m) | Weekly ████████░░ 75% (resets in 3d 3h 59m)',
    ].join('\n')
  );

  const skipped = extractQuotaLimits({
    model: { display_name: 'Gemini 4 Neon' },
    quota: {
      'gemini-5h': { remaining_fraction: 0.5, reset_in_seconds: 1200, disabled: true },
      'gemini-weekly': { remaining_fraction: 0.3, reset_in_seconds: 7200, disabled: false },
      '3p-5h': { remaining_fraction: 0.2, reset_in_seconds: 1800, disabled: false },
    },
  });
  assert.deepEqual(skipped, {
    fiveHour: null,
    weekly: { usedPct: 70, resetInSeconds: 7200 },
  });

  const nowMs = Date.parse('2026-11-27T09:00:00Z');
  const edges = extractQuotaLimits(
    {
      quota: {
        'gemini-5h': { remaining_fraction: 1, resets_at: String(Math.floor(nowMs / 1000) + 120) },
        'gemini-weekly': { remaining_fraction: 0, resets_at: nowMs + 3600 * 1000 },
      },
    },
    { now: nowMs }
  );
  assert.deepEqual(edges, {
    fiveHour: { usedPct: 0, resetInSeconds: 120 },
    weekly: { usedPct: 100, resetInSeconds: 3600 },
  });

  const expired = extractQuotaLimits(
    {
      rate_limits: {
        five_hour: { used_percentage: 10, resets_at: Math.floor(nowMs / 1000) - 60 },
      },
    },
    { now: nowMs }
  );
  assert.deepEqual(expired, {
    fiveHour: { usedPct: 10, resetInSeconds: null },
    weekly: null,
  });
});

test('supports Claude-style five_hour and seven_day rate_limits with resets_at epoch and ISO strings', () => {
  const nowMs = Date.parse('2026-11-27T09:00:00Z');
  const output = formatStatusLine(
    {
      model: { display_name: 'Gemini 4 Neon' },
      context_window: { remaining_percentage: 25, context_window_size: 1000000 },
      rate_limits: {
        five_hour: {
          used_percentage: 74.6,
          resets_at: Math.floor(nowMs / 1000) + 1 * 3600 + 41 * 60,
        },
        seven_day: {
          used_percentage: 95.8,
          reset_time: '2026-11-28T08:01:00Z',
        },
      },
      vim: { mode: 'normal' },
      sandbox: { enabled: false },
      agent_state: 'tool_use',
      terminal_width: 140,
    },
    { useColor: false, disableGitFallback: true, now: nowMs }
  );

  assert.equal(
    output,
    [
      'Gemini 4 Neon │ ██████░░ 75% (750k/1M) │ [NORMAL] · no-sandbox · TOOL',
      'Usage ████████░░ 75% (resets in 1h 41m) | Weekly ██████████ 96% (resets in 23h 1m)',
    ].join('\n')
  );
});

test('supports rate_limits windows array and single-bucket payloads', () => {
  const both = formatStatusLine(
    {
      model: { display_name: 'Gemini 4 Neon' },
      rate_limits: {
        windows: [
          { type: '5h', remaining_percentage: 84, reset_in_seconds: 6060 },
          { type: 'weekly', remaining_percentage: 4, reset_in_seconds: 82860 },
        ],
      },
      terminal_width: 120,
    },
    { useColor: false, disableGitFallback: true }
  );

  assert.equal(
    both,
    [
      'Gemini 4 Neon',
      'Usage ██░░░░░░░░ 16% (resets in 1h 41m) | Weekly ██████████ 96% (resets in 23h 1m)',
    ].join('\n')
  );

  const onlyFiveHour = formatStatusLine(
    {
      model: { display_name: 'Gemini 4 Neon' },
      rate_limits: { five_hour: { used_percentage: 20 } },
      terminal_width: 120,
    },
    { useColor: false, disableGitFallback: true }
  );
  assert.equal(onlyFiveHour, 'Gemini 4 Neon\nUsage ██░░░░░░░░ 20%');

  const onlyWeekly = formatStatusLine(
    {
      quota: { 'gemini-7d': { remaining_fraction: 0.4, reset_in_seconds: 3600 } },
      terminal_width: 120,
    },
    { useColor: false, disableGitFallback: true }
  );
  assert.equal(onlyWeekly, 'Weekly ██████░░░░ 60% (resets in 1h)');
});

test('omits quota line when quota is absent or disableQuota is enabled', () => {
  const noQuota = formatStatusLine(
    {
      model: { display_name: 'Gemini 4 Neon' },
      effort: 'xhigh',
      workspace: { name: 'demo' },
      vcs: { branch: 'main', dirty: false },
      agent_state: 'idle',
      terminal_width: 120,
    },
    { useColor: false, disableGitFallback: true }
  );
  assert.equal(noQuota, 'Gemini 4 Neon (xhigh) │ demo (main) │ READY');

  const disabled = formatStatusLine(
    {
      model: { display_name: 'Gemini 4 Neon' },
      quota: {
        'gemini-5h': { remaining_fraction: 0.84, reset_in_seconds: 6060 },
        'gemini-weekly': { remaining_fraction: 0.04, reset_in_seconds: 82860 },
      },
      terminal_width: 120,
    },
    { useColor: false, disableGitFallback: true, disableQuota: true }
  );
  assert.equal(disabled, 'Gemini 4 Neon');
});

test('uses green/yellow/red ANSI thresholds for context and quota usage', () => {
  const low = formatStatusLine(
    { context_window: { used_percentage: 30 }, terminal_width: 120 },
    { useColor: true, disableGitFallback: true }
  );
  const mid = formatStatusLine(
    { context_window: { used_percentage: 50 }, terminal_width: 120 },
    { useColor: true, disableGitFallback: true }
  );
  const high = formatStatusLine(
    { context_window: { used_percentage: 85 }, terminal_width: 120 },
    { useColor: true, disableGitFallback: true }
  );

  assert.ok(low.includes('\x1b[32m'), 'expected green below 50%');
  assert.ok(mid.includes('\x1b[33m'), 'expected yellow at 50%-79%');
  assert.ok(high.includes('\x1b[31m'), 'expected red at >=80%');

  const quotaColors = formatStatusLine(
    {
      quota: {
        'gemini-5h': { remaining_fraction: 0.84, reset_in_seconds: 6060 },
        'gemini-weekly': { remaining_fraction: 0.04, reset_in_seconds: 82860 },
      },
      terminal_width: 120,
    },
    { useColor: true, disableGitFallback: true }
  );
  assert.ok(quotaColors.includes('\x1b[32m'), 'expected green for 16% quota usage');
  assert.ok(quotaColors.includes('\x1b[31m'), 'expected red for 96% quota usage');

  const quotaWarn = formatStatusLine(
    {
      quota: { 'gemini-5h': { remaining_fraction: 0.25, reset_in_seconds: 1800 } },
      terminal_width: 120,
    },
    { useColor: true, disableGitFallback: true }
  );
  assert.ok(quotaWarn.includes('\x1b[33m'), 'expected yellow for 75% quota usage');
});

test('compacts progressively and truncates safely on narrow terminals for both lines', () => {
  const payload = {
    model: { display_name: 'Gemini 4 Neon (High)' },
    workspace: { current_dir: '/home/user/my-long-repository-name' },
    vcs: { branch: 'feat/very-long-branch-name-for-testing', dirty: true },
    context_window: { used_percentage: 64, context_window_size: 200000 },
    quota: {
      'gemini-5h': { remaining_fraction: 0.84, reset_in_seconds: 6060 },
      'gemini-weekly': { remaining_fraction: 0.04, reset_in_seconds: 82860 },
    },
    cost: { estimated: 0.42 },
    agent_mode: 'accept-edits',
    sandbox: { enabled: true },
    agent_state: 'thinking',
  };

  for (const width of [95, 80, 60, 48, 25, 12]) {
    const out = formatStatusLine(payload, {
      useColor: true,
      terminalWidth: width,
      disableGitFallback: true,
    });
    const lines = out.split('\n');
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.ok(
        visibleLength(line) <= width,
        `expected visible width <= ${width}, got ${visibleLength(line)} for "${line}"`
      );
      if (line.includes('\x1b[')) {
        assert.ok(line.endsWith('\x1b[0m'), 'ANSI line should end with reset styling');
      }
    }
  }

  // At 80 cols, quota line preserves both labels, bars, percentages, and resets-in text.
  const at80 = formatStatusLine(payload, {
    useColor: false,
    terminalWidth: 80,
    disableGitFallback: true,
  }).split('\n')[1];
  assert.equal(
    at80,
    'Usage █░░░░░░░ 16% (resets in 1h 41m) | Weekly ████████ 96% (resets in 23h 1m)'
  );
});

test('sanitizes control characters and ANSI escapes from untrusted payload fields', () => {
  const output = formatStatusLine(
    {
      model: { display_name: 'Model\x1b[31mEvil\nInjected' },
      workspace: { current_dir: '/tmp/dir\r\nname' },
      vcs: { branch: 'feat/\x1b[2Jclear\tbranch', dirty: false },
      terminal_width: 120,
    },
    { useColor: false, disableGitFallback: true }
  );

  assert.equal(output.includes('\x1b'), false);
  assert.equal(output.includes('\n'), false);
  assert.equal(output.includes('\r'), false);
  assert.equal(sanitize('  ok\x1b[31m!  '), 'ok!');
});

test('falls back to gitDetector when payload omits vcs', () => {
  const output = formatStatusLine(
    {
      model: { display_name: 'Gemini 4 Neon' },
      cwd: '/tmp/sample-app',
      terminal_width: 120,
    },
    {
      useColor: false,
      gitDetector: cwd => {
        assert.equal(cwd, '/tmp/sample-app');
        return { branch: 'main', dirty: true };
      },
    }
  );

  assert.equal(output, 'Gemini 4 Neon │ sample-app (main*)');
});

test('parseGitStatus handles normal, detached, initial, and dirty outputs', () => {
  assert.deepEqual(parseGitStatus('## main...origin/main\n'), {
    branch: 'main',
    dirty: false,
  });
  assert.deepEqual(parseGitStatus('## feat/sl...origin/feat/sl [ahead 1]\n M a.js\n'), {
    branch: 'feat/sl',
    dirty: true,
  });
  assert.deepEqual(parseGitStatus('## No commits yet on main\n?? new.txt\n'), {
    branch: 'main',
    dirty: true,
  });
  assert.deepEqual(parseGitStatus('## HEAD (no branch)\n'), {
    branch: 'HEAD',
    dirty: false,
  });
});

test('helper formatting utilities handle edge cases', () => {
  assert.equal(formatCompactTokens(500), '500');
  assert.equal(formatCompactTokens(84600), '84.6k');
  assert.equal(formatCompactTokens(200000), '200k');
  assert.equal(formatCompactTokens(1500000), '1.5M');
  assert.equal(formatResetDuration(0), '');
  assert.equal(formatResetDuration(-10), '');
  assert.equal(formatResetDuration(30), '<1m');
  assert.equal(formatResetDuration(60), '1m');
  assert.equal(formatResetDuration(6060), '1h 41m');
  assert.equal(formatResetDuration(7200), '2h');
  assert.equal(formatResetDuration(82860), '23h 1m');
  assert.equal(formatResetDuration(3 * 86400 + 3 * 3600 + 59 * 60), '3d 3h 59m');
  assert.equal(renderProgressBar(0, 8), '░░░░░░░░');
  assert.equal(renderProgressBar(16, 10), '██░░░░░░░░');
  assert.equal(renderProgressBar(96, 10), '██████████');
  assert.equal(renderProgressBar(50, 8), '████░░░░');
  assert.equal(renderProgressBar(150, 8), '████████');
  assert.equal(truncateAnsi('\x1b[32mabcdef\x1b[0m', 4), '\x1b[32mabc…\x1b[0m');
});

test('CLI execution reads stdin JSON, renders quota line, and exits 0 on invalid input', () => {
  const env = {
    ...process.env,
    NO_COLOR: '1',
    AGY_STATUSLINE_NO_GIT: '1',
    AGY_STATUSLINE_WIDTH: '120',
  };

  const ok = spawnSync(process.execPath, [SCRIPT_PATH], {
    input: JSON.stringify({
      model: { display_name: 'Gemini 4 Neon' },
      workspace: { name: 'repo' },
      vcs: { branch: 'feat/agy-statusline-quota', dirty: false },
      context_window: { used_percentage: 25, context_window_size: 200000 },
      quota: {
        'gemini-5h': { remaining_fraction: 0.84, reset_in_seconds: 6060 },
        'gemini-weekly': { remaining_fraction: 0.04, reset_in_seconds: 82860 },
      },
      agent_state: 'idle',
    }),
    encoding: 'utf8',
    env,
  });
  assert.equal(ok.status, 0);
  assert.equal(
    ok.stdout.trim(),
    [
      'Gemini 4 Neon │ repo (feat/agy-statusline-quota) │ ██░░░░░░ 25% (50k/200k) │ READY',
      'Usage ██░░░░░░░░ 16% (resets in 1h 41m) | Weekly ██████████ 96% (resets in 23h 1m)',
    ].join('\n')
  );

  for (const badInput of ['', '{invalid json']) {
    const res = spawnSync(process.execPath, [SCRIPT_PATH], {
      input: badInput,
      encoding: 'utf8',
      env,
    });
    assert.equal(res.status, 0);
    assert.equal(res.stderr, '');
    assert.ok(res.stdout.trim().length > 0);
  }
});
