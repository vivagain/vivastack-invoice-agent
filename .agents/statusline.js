#!/usr/bin/env node
'use strict';

/**
 * Antigravity CLI (agy) custom status line script.
 *
 * Reads the live session state JSON payload from stdin and writes a compact,
 * Claude Code / Codex CLI inspired status bar to stdout, including a second
 * quota line (5-hour Usage & Weekly limits with bars and reset countdowns)
 * whenever quota or rate-limit metrics are present.
 *
 * Environment variables:
 *   NO_COLOR / AGY_STATUSLINE_NO_COLOR=1  Disable ANSI color codes
 *   AGY_STATUSLINE_NO_GIT=1               Skip git fallback when payload omits vcs
 *   AGY_STATUSLINE_NO_QUOTA=1             Hide the 5h / weekly quota line
 *   AGY_STATUSLINE_WIDTH=<cols>           Override terminal width detection
 */

const path = require('node:path');
const { execFileSync } = require('node:child_process');

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/g;

const COLORS = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
  brightCyan: '\x1b[96m',
};

const STATE_MAP = {
  idle: { label: 'READY', color: 'green' },
  ready: { label: 'READY', color: 'green' },
  thinking: { label: 'THINKING', color: 'cyan' },
  working: { label: 'WORKING', color: 'blue' },
  tool_use: { label: 'TOOL', color: 'yellow' },
  reviewing: { label: 'REVIEW', color: 'magenta' },
  authenticating: { label: 'AUTH', color: 'yellow' },
  initializing: { label: 'INIT', color: 'gray' },
  error: { label: 'ERROR', color: 'red' },
};

const MODE_COLORS = {
  plan: 'magenta',
  auto: 'yellow',
  'accept-edits': 'cyan',
  default: 'gray',
};

const SUBMODEL_TOKENS = [
  'opus',
  'sonnet',
  'haiku',
  'argon',
  'carbon',
  'neon',
  'hydrogen',
  'flash',
  'gpt',
  'claude',
];

const SUBMODEL_TOKEN_PATTERNS = SUBMODEL_TOKENS.map(tok => [
  tok,
  new RegExp(`(^|[-_])${tok}($|[-_])`),
]);

/**
 * Strips ANSI escape codes and control characters from a string and trims whitespace.
 *
 * @param {unknown} value - Input value to sanitize.
 * @returns {string} Cleaned string, or empty string for non-string inputs.
 */
function sanitize(value) {
  if (typeof value !== 'string') return '';
  return value.replace(ANSI_RE, '').replace(CONTROL_RE, ' ').trim();
}

function stripAnsi(str) {
  return str.replace(ANSI_RE, '');
}

/**
 * Estimates the visible terminal column width of a string, ignoring ANSI escape sequences
 * and counting East Asian wide characters / emoji as 2 columns.
 *
 * @param {string} str - Input string (may contain ANSI codes).
 * @returns {number} Approximate display width in terminal columns.
 */
function visibleLength(str) {
  let len = 0;
  for (const ch of stripAnsi(str)) {
    const code = ch.codePointAt(0);
    // Approximate East Asian Wide / Fullwidth / Emoji as 2 columns.
    if (
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      code >= 0x1f300
    ) {
      len += 2;
    } else {
      len += 1;
    }
  }
  return len;
}

/**
 * Truncates an ANSI-styled string to fit within `maxWidth` visible columns, appending `…` and resetting ANSI state.
 *
 * @param {string} str - Input string (may contain ANSI escape codes).
 * @param {number} maxWidth - Maximum visible column width.
 * @returns {string} Truncated string fitting within `maxWidth`.
 */
function truncateAnsi(str, maxWidth) {
  if (maxWidth <= 0) return '';
  if (visibleLength(str) <= maxWidth) return str;
  if (maxWidth === 1) return '…';

  const target = maxWidth - 1;
  let out = '';
  let width = 0;
  let i = 0;
  let hasAnsi = false;

  while (i < str.length) {
    if (str[i] === '\x1b' && str[i + 1] === '[') {
      const end = str.indexOf('m', i);
      if (end !== -1) {
        out += str.slice(i, end + 1);
        hasAnsi = true;
        i = end + 1;
        continue;
      }
    }
    const cp = str.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    const w = visibleLength(ch);
    if (width + w > target) break;
    out += ch;
    width += w;
    i += ch.length;
  }

  return `${out}…${hasAnsi ? COLORS.reset : ''}`;
}

function createPainter(useColor) {
  if (!useColor) {
    return (_style, text) => text;
  }
  return (style, text) => {
    const codes = style
      .split(' ')
      .map(name => COLORS[name] || '')
      .join('');
    if (!codes) return text;
    return `${codes}${text}${COLORS.reset}`;
  };
}

/**
 * Formats a token count into a compact human-readable string (e.g. `12.5k`, `1.2M`).
 *
 * @param {number} tokens - Non-negative token count.
 * @returns {string} Formatted compact representation, or empty string for invalid numbers.
 */
function formatCompactTokens(tokens) {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < 0) return '';
  if (tokens >= 1_000_000) {
    const val = tokens / 1_000_000;
    return `${val >= 10 ? Math.round(val) : val.toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (tokens >= 1_000) {
    const val = tokens / 1_000;
    return `${val >= 100 ? Math.round(val) : val.toFixed(1).replace(/\.0$/, '')}k`;
  }
  return String(Math.round(tokens));
}

/**
 * Formats a quota reset countdown in seconds into a compact duration (e.g. `<1m`, `2h 15m`, `3d 4h`).
 *
 * @param {number} seconds - Remaining seconds until reset.
 * @returns {string} Formatted duration, or empty string if non-positive/invalid.
 */
function formatResetDuration(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return '<1m';

  const totalMinutes = Math.floor(seconds / 60);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;

  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  return parts.join(' ');
}

/**
 * Renders a Unicode block progress bar (`█` / `░`) for a percentage in `[0, 100]`.
 *
 * @param {number} pct - Usage percentage.
 * @param {number} [width=8] - Number of bar cells.
 * @returns {string} Rendered progress bar string.
 */
function renderProgressBar(pct, width = 8) {
  const clamped = Math.max(0, Math.min(100, pct));
  const filled = Math.round((clamped / 100) * width);
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
}

/**
 * Parses `git status --porcelain=v1 -b` output into branch name and dirty flag.
 *
 * @param {string} output - Raw stdout from `git status --porcelain=v1 -b`.
 * @returns {{ branch: string, dirty: boolean } | null} Parsed branch state, or `null` if unparseable.
 */
function parseGitStatus(output) {
  const lines = output.split(/\r?\n/).filter(Boolean);
  if (lines.length === 0) return null;
  const header = lines[0];
  let branch = '';
  if (header.startsWith('## ')) {
    const rest = header.slice(3).trim();
    if (rest.startsWith('No commits yet on ')) {
      branch = rest.slice('No commits yet on '.length).split('...')[0].trim();
    } else if (rest.startsWith('HEAD (no branch)')) {
      branch = 'HEAD';
    } else {
      branch = rest.split('...')[0].split(' ')[0].trim();
    }
  }
  const dirty = lines.length > 1;
  return branch ? { branch, dirty } : null;
}

function detectGitInfo(cwd) {
  if (!cwd) return null;
  try {
    const output = execFileSync(
      'git',
      ['--no-optional-locks', 'status', '--porcelain=v1', '-b'],
      {
        cwd,
        encoding: 'utf8',
        timeout: 250,
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    );
    return parseGitStatus(output);
  } catch {
    return null;
  }
}

function extractModel(payload) {
  let name = '';
  if (typeof payload.model === 'string') {
    name = sanitize(payload.model);
  } else if (payload.model && typeof payload.model === 'object') {
    name = sanitize(payload.model.display_name || payload.model.name || payload.model.id || '');
  }

  const effort = sanitize(
    payload.effort || payload.reasoning_effort || (payload.model && payload.model.effort) || ''
  );
  if (name && effort && !name.toLowerCase().includes(effort.toLowerCase())) {
    return `${name} (${effort})`;
  }
  return name;
}

function extractWorkspace(payload, options) {
  const ws = payload.workspace && typeof payload.workspace === 'object' ? payload.workspace : {};
  const rawCwd = sanitize(
    ws.current_dir || ws.cwd || payload.cwd || ws.project_dir || ''
  );
  let dirName = sanitize(ws.name || '');
  if (!dirName && rawCwd) {
    dirName = rawCwd === '/' ? '/' : path.basename(rawCwd);
  }
  if (!dirName && options.fallbackCwd) {
    const cleanFallback = sanitize(options.fallbackCwd);
    dirName = cleanFallback === '/' ? '/' : path.basename(cleanFallback);
  }

  let branch = '';
  let dirty = false;
  let hasPayloadVcs = false;

  if (payload.vcs && typeof payload.vcs === 'object' && payload.vcs.branch) {
    branch = sanitize(payload.vcs.branch);
    dirty = Boolean(payload.vcs.dirty);
    hasPayloadVcs = true;
  } else if (ws.git_branch) {
    branch = sanitize(ws.git_branch);
    dirty = Boolean(ws.is_dirty || ws.dirty);
    hasPayloadVcs = true;
  } else if (payload.git && typeof payload.git === 'object' && payload.git.branch) {
    branch = sanitize(payload.git.branch);
    dirty = Boolean(payload.git.dirty);
    hasPayloadVcs = true;
  }

  if (!hasPayloadVcs && !options.disableGitFallback) {
    const gitTarget = rawCwd || options.fallbackCwd;
    const detected = (options.gitDetector || detectGitInfo)(gitTarget);
    if (detected && detected.branch) {
      branch = sanitize(detected.branch);
      dirty = Boolean(detected.dirty);
    }
  }

  return { dirName, branch, dirty };
}

function extractContext(payload) {
  const cw = payload.context_window;
  if (!cw || typeof cw !== 'object') return null;

  const size =
    typeof cw.context_window_size === 'number' && cw.context_window_size > 0
      ? cw.context_window_size
      : null;

  let usedPct = null;
  if (typeof cw.used_percentage === 'number' && Number.isFinite(cw.used_percentage)) {
    usedPct = cw.used_percentage;
  } else if (
    typeof cw.remaining_percentage === 'number' &&
    Number.isFinite(cw.remaining_percentage)
  ) {
    usedPct = 100 - cw.remaining_percentage;
  }

  let usedTokens = null;
  if (typeof cw.used_tokens === 'number' && Number.isFinite(cw.used_tokens)) {
    usedTokens = cw.used_tokens;
  } else if (
    typeof cw.total_input_tokens === 'number' &&
    Number.isFinite(cw.total_input_tokens)
  ) {
    const outTokens =
      typeof cw.total_output_tokens === 'number' && Number.isFinite(cw.total_output_tokens)
        ? cw.total_output_tokens
        : 0;
    usedTokens = cw.total_input_tokens + outTokens;
  } else if (usedPct !== null && size !== null) {
    usedTokens = Math.round((usedPct / 100) * size);
  }

  if (usedPct === null && usedTokens !== null && size !== null) {
    usedPct = (usedTokens / size) * 100;
  }

  if (usedPct === null) return null;

  return {
    pct: Math.max(0, Math.min(100, Math.round(usedPct))),
    usedTokens,
    size,
  };
}

function parseUsedPercentage(entry) {
  if (!entry || typeof entry !== 'object') return null;

  let raw = null;
  if (typeof entry.used_percentage === 'number' && Number.isFinite(entry.used_percentage)) {
    raw = entry.used_percentage;
  } else if (typeof entry.used_fraction === 'number' && Number.isFinite(entry.used_fraction)) {
    raw = entry.used_fraction * 100;
  } else if (
    typeof entry.remaining_percentage === 'number' &&
    Number.isFinite(entry.remaining_percentage)
  ) {
    raw = 100 - entry.remaining_percentage;
  } else if (
    typeof entry.remaining_fraction === 'number' &&
    Number.isFinite(entry.remaining_fraction)
  ) {
    raw = (1 - entry.remaining_fraction) * 100;
  }

  if (raw === null) return null;
  return Math.max(0, Math.min(100, Math.round(raw)));
}

function parseTimestampToSeconds(value, nowMs) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const targetMs = Math.abs(value) >= 1e12 ? value : value * 1000;
    const diff = Math.floor((targetMs - nowMs) / 1000);
    return diff > 0 ? diff : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      return parseTimestampToSeconds(Number(trimmed), nowMs);
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) {
      const diff = Math.floor((parsed - nowMs) / 1000);
      return diff > 0 ? diff : null;
    }
  }
  return null;
}

function parseResetSeconds(entry, nowMs) {
  if (!entry || typeof entry !== 'object') return null;

  for (const key of ['reset_in_seconds', 'resets_in_seconds', 'reset_seconds']) {
    if (typeof entry[key] === 'number' && Number.isFinite(entry[key])) {
      const secs = Math.floor(entry[key]);
      return secs > 0 ? secs : null;
    }
  }

  for (const key of ['resets_at', 'reset_time', 'reset_at', 'resetTime']) {
    if (entry[key] !== undefined && entry[key] !== null) {
      const secs = parseTimestampToSeconds(entry[key], nowMs);
      if (secs !== null) return secs;
    }
  }

  return null;
}

function classifyQuotaWindow(rawKey) {
  const key = sanitize(typeof rawKey === 'string' ? rawKey : '').toLowerCase();
  if (!key) return null;

  if (
    key === 'seven_day' ||
    key === 'sevenday' ||
    key === 'weekly' ||
    key === '7d' ||
    /(^|[-_])(weekly|week|seven_?day|7d|7_?days?)($|[-_])/.test(key)
  ) {
    return 'weekly';
  }
  if (
    key === 'five_hour' ||
    key === 'fivehour' ||
    key === '5h' ||
    key === 'session' ||
    /(^|[-_])(5h|5_?hours?|five_?hour|session|short)($|[-_])/.test(key)
  ) {
    return 'fiveHour';
  }
  return null;
}

function detectModelInfo(payload) {
  const raw =
    typeof payload.model === 'string'
      ? payload.model
      : payload.model && typeof payload.model === 'object'
        ? [payload.model.id, payload.model.name, payload.model.display_name]
            .filter(v => typeof v === 'string')
            .join(' ')
        : '';
  const lower = sanitize(raw).toLowerCase();

  let family = 'unknown';
  if (/\b(claude|sonnet|opus|haiku|anthropic|gpt|openai|o1|o3|o4|codex|3p)\b/.test(lower)) {
    family = '3p';
  } else if (/\b(gemini|hydrogen|neon|argon|carbon|flash)\b/.test(lower)) {
    family = 'gemini';
  }

  const tokens = new Set(SUBMODEL_TOKENS.filter(tok => lower.includes(tok)));
  return { family, tokens };
}

function detectBucketFamily(key) {
  if (/(^|[-_])(3p|claude|gpt|openai|third[-_]?party)($|[-_])/.test(key)) return '3p';
  if (/(^|[-_])gemini($|[-_])/.test(key)) return 'gemini';
  return 'generic';
}

function scoreQuotaBucket(rawKey, modelInfo) {
  const key = sanitize(typeof rawKey === 'string' ? rawKey : '').toLowerCase();
  const bucketFamily = detectBucketFamily(key);

  // Reject a bucket belonging to a different explicit model pool.
  if (modelInfo.family !== 'unknown' && bucketFamily !== 'generic' && bucketFamily !== modelInfo.family) {
    return -1;
  }

  const keyTokens = SUBMODEL_TOKEN_PATTERNS
    .filter(([, re]) => re.test(key))
    .map(([tok]) => tok);
  const hasMismatchingSubmodel =
    keyTokens.length > 0 &&
    modelInfo.tokens.size > 0 &&
    !keyTokens.some(tok => modelInfo.tokens.has(tok));
  if (hasMismatchingSubmodel) return 10;

  if (
    bucketFamily !== 'generic' &&
    bucketFamily === modelInfo.family &&
    /^(gemini|3p)[-_](5h|weekly|7d|five_?hour|seven_?day)$/.test(key)
  ) {
    return 95;
  }
  if (/^(five_?hour|seven_?day|weekly|session|5h|7d)$/.test(key)) {
    return 90;
  }
  if (keyTokens.some(tok => modelInfo.tokens.has(tok))) {
    return 85;
  }
  if (bucketFamily !== 'generic' && bucketFamily === modelInfo.family) {
    return 75;
  }
  if (modelInfo.family === 'unknown') {
    return bucketFamily === 'gemini' ? 60 : bucketFamily === 'generic' ? 80 : 40;
  }
  return 50;
}

function pickBestCandidate(candidates) {
  if (candidates.length === 0) return null;
  const sorted = [...candidates].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.usedPct - a.usedPct;
  });
  return { usedPct: sorted[0].usedPct, resetInSeconds: sorted[0].resetInSeconds };
}

function collectQuotaCandidates(source, modelInfo, nowMs, buckets) {
  if (!source || typeof source !== 'object') return;

  if (Array.isArray(source.windows)) {
    for (const win of source.windows) {
      if (!win || typeof win !== 'object' || win.disabled === true) continue;
      const rawKey = win.type || win.window || win.name || win.id || win.period || '';
      const kind = classifyQuotaWindow(rawKey);
      if (!kind) continue;
      const usedPct = parseUsedPercentage(win);
      if (usedPct === null) continue;
      const score = scoreQuotaBucket(rawKey, modelInfo);
      if (score < 0) continue;
      buckets[kind].push({ usedPct, resetInSeconds: parseResetSeconds(win, nowMs), score });
    }
  }

  for (const [key, val] of Object.entries(source)) {
    if (key === 'windows' || !val || typeof val !== 'object' || Array.isArray(val)) continue;
    if (val.disabled === true) continue;
    const kind = classifyQuotaWindow(key);
    if (!kind) continue;
    const usedPct = parseUsedPercentage(val);
    if (usedPct === null) continue;
    const score = scoreQuotaBucket(key, modelInfo);
    if (score < 0) continue;
    buckets[kind].push({ usedPct, resetInSeconds: parseResetSeconds(val, nowMs), score });
  }
}

/**
 * Extracts the best-matching 5-hour and weekly quota usage limits from a status payload.
 *
 * @param {Record<string, any>} payload - Session status JSON payload.
 * @param {{ now?: number }} [options={}] - Optional current timestamp override in epoch milliseconds.
 * @returns {{ fiveHour: { usedPct: number, resetInSeconds: number | null } | null, weekly: { usedPct: number, resetInSeconds: number | null } | null } | null} Extracted quota limits, or `null` when unavailable.
 */
function extractQuotaLimits(payload, options = {}) {
  const safePayload = payload && typeof payload === 'object' ? payload : {};
  const nowMs = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now();
  const modelInfo = detectModelInfo(safePayload);
  const buckets = { fiveHour: [], weekly: [] };

  const sources = [safePayload.quota, safePayload.rate_limits].filter(
    src => src && typeof src === 'object'
  );
  if (sources.length === 0) return null;

  for (const source of sources) {
    collectQuotaCandidates(source, modelInfo, nowMs, buckets);
  }

  let fiveHour = pickBestCandidate(buckets.fiveHour);
  const weekly = pickBestCandidate(buckets.weekly);

  if (!fiveHour && !weekly) {
    for (const source of sources) {
      if (source.disabled === true) continue;
      const usedPct = parseUsedPercentage(source);
      if (usedPct !== null) {
        fiveHour = { usedPct, resetInSeconds: parseResetSeconds(source, nowMs) };
        break;
      }
    }
  }

  if (!fiveHour && !weekly) return null;
  return { fiveHour, weekly };
}

function renderQuotaEntry(entry, { fullLabel, shortLabel, barWidth, resetStyle, shortLabels }, paint) {
  const pctColor = entry.usedPct >= 90 ? 'red' : entry.usedPct >= 70 ? 'yellow' : 'green';
  const label = shortLabels ? shortLabel : fullLabel;
  const parts = [label];

  if (barWidth > 0) {
    parts.push(paint(pctColor, renderProgressBar(entry.usedPct, barWidth)));
  }
  parts.push(paint(`bold ${pctColor}`, `${entry.usedPct}%`));

  const duration = formatResetDuration(entry.resetInSeconds);
  if (duration && resetStyle === 'full') {
    parts.push(paint('gray', `(resets in ${duration})`));
  } else if (duration && resetStyle === 'short') {
    parts.push(paint('gray', `(${duration})`));
  }

  return parts.join(' ');
}

function formatQuotaLine(quotaLimits, terminalWidth, paint) {
  if (!quotaLimits || (!quotaLimits.fiveHour && !quotaLimits.weekly)) return '';

  const sep = paint('gray', ' | ');
  const presets = [
    { barWidth: 10, resetStyle: 'full', shortLabels: false },
    { barWidth: 8, resetStyle: 'full', shortLabels: false },
    { barWidth: 6, resetStyle: 'short', shortLabels: false },
    { barWidth: 0, resetStyle: 'short', shortLabels: false },
    { barWidth: 0, resetStyle: 'none', shortLabels: true },
  ];

  const renderPreset = preset => {
    const entries = [];
    if (quotaLimits.fiveHour) {
      entries.push(
        renderQuotaEntry(
          quotaLimits.fiveHour,
          { ...preset, fullLabel: 'Usage', shortLabel: '5h' },
          paint
        )
      );
    }
    if (quotaLimits.weekly) {
      entries.push(
        renderQuotaEntry(
          quotaLimits.weekly,
          { ...preset, fullLabel: 'Weekly', shortLabel: '7d' },
          paint
        )
      );
    }
    return entries.join(sep);
  };

  for (const preset of presets) {
    const candidate = renderPreset(preset);
    if (visibleLength(candidate) <= terminalWidth) {
      return candidate;
    }
  }

  return truncateAnsi(renderPreset(presets[presets.length - 1]), terminalWidth);
}

function extractCost(payload) {
  if (!payload.cost || typeof payload.cost !== 'object') return null;
  const amount =
    typeof payload.cost.estimated === 'number'
      ? payload.cost.estimated
      : typeof payload.cost.total_cost_usd === 'number'
        ? payload.cost.total_cost_usd
        : null;
  if (amount === null || !Number.isFinite(amount) || amount < 0) return null;
  return amount < 0.01 && amount > 0 ? `$${amount.toFixed(4)}` : `$${amount.toFixed(2)}`;
}

function formatPrimaryLine(payload, options, terminalWidth, paint) {
  const sep = paint('gray', ' │ ');
  const modelText = extractModel(payload);
  const ws = extractWorkspace(payload, options);
  const ctx = extractContext(payload);
  const cost = extractCost(payload);

  const mode = sanitize(payload.agent_mode || payload.mode || '');
  const sandbox =
    payload.sandbox && typeof payload.sandbox === 'object' && typeof payload.sandbox.enabled === 'boolean'
      ? payload.sandbox.enabled
      : null;
  const vimMode = sanitize(payload.vim && typeof payload.vim === 'object' ? payload.vim.mode : '');
  const rawState = sanitize(payload.agent_state || '');
  const stateKey = rawState.toLowerCase();
  const stateInfo = Object.hasOwn(STATE_MAP, stateKey)
    ? STATE_MAP[stateKey]
    : rawState
      ? { label: rawState.toUpperCase(), color: 'gray' }
      : null;

  const subagentCount = Array.isArray(payload.subagents) ? payload.subagents.length : 0;
  const bgTasks =
    typeof payload.bg_tasks === 'number' && payload.bg_tasks > 0
      ? payload.bg_tasks
      : typeof payload.task_count === 'number' && payload.task_count > 0
        ? payload.task_count
        : 0;

  function buildSegments({
    includeTokens,
    barWidth,
    includeExtras,
    includeDirWithBranch,
    includeMode,
  }) {
    const segments = [];

    if (modelText) {
      segments.push(paint('bold brightCyan', modelText));
    }

    if (ws.dirName || ws.branch) {
      let loc = '';
      if (ws.dirName && (includeDirWithBranch || !ws.branch)) {
        loc += paint('blue', ws.dirName);
      }
      if (ws.branch) {
        const dirtyMark = ws.dirty ? paint('yellow', '*') : '';
        const branchText = `${paint('magenta', ws.branch)}${dirtyMark}`;
        loc = loc ? `${loc} ${paint('gray', '(')}${branchText}${paint('gray', ')')}` : branchText;
      }
      if (loc) segments.push(loc);
    }

    if (ctx) {
      const ctxColor = ctx.pct >= 80 ? 'red' : ctx.pct >= 50 ? 'yellow' : 'green';
      const parts = [];
      if (barWidth > 0) {
        parts.push(paint(ctxColor, renderProgressBar(ctx.pct, barWidth)));
      }
      parts.push(paint(`bold ${ctxColor}`, `${ctx.pct}%`));
      if (includeTokens && ctx.usedTokens !== null && ctx.size !== null) {
        parts.push(
          paint(
            'gray',
            `(${formatCompactTokens(ctx.usedTokens)}/${formatCompactTokens(ctx.size)})`
          )
        );
      }
      segments.push(parts.join(' '));
    }

    if (includeExtras && cost) {
      segments.push(paint('gray', cost));
    }

    const meta = [];
    if (vimMode) {
      meta.push(paint('bold magenta', `[${vimMode.toUpperCase()}]`));
    }
    if (includeMode && mode) {
      const modeKey = mode.toLowerCase();
      meta.push(paint(Object.hasOwn(MODE_COLORS, modeKey) ? MODE_COLORS[modeKey] : 'cyan', mode));
    }
    if (includeExtras && sandbox !== null) {
      meta.push(sandbox ? paint('dim green', 'sandbox') : paint('yellow', 'no-sandbox'));
    }
    if (subagentCount > 0) {
      meta.push(paint('cyan', `sub:${subagentCount}`));
    }
    if (bgTasks > 0) {
      meta.push(paint('yellow', `bg:${bgTasks}`));
    }
    if (stateInfo) {
      meta.push(paint(`bold ${stateInfo.color}`, stateInfo.label));
    }
    if (meta.length > 0) {
      segments.push(meta.join(paint('gray', ' · ')));
    }

    return segments.join(sep);
  }

  // Progressive compaction so the primary line stays on a single line without wrapping,
  // preserving the visual progress bar down to standard 80-column terminals.
  const presets = [
    { includeTokens: true, barWidth: 8, includeExtras: true, includeDirWithBranch: true, includeMode: true },
    { includeTokens: false, barWidth: 8, includeExtras: true, includeDirWithBranch: true, includeMode: true },
    { includeTokens: false, barWidth: 6, includeExtras: false, includeDirWithBranch: true, includeMode: true },
    { includeTokens: false, barWidth: 6, includeExtras: false, includeDirWithBranch: false, includeMode: true },
    { includeTokens: false, barWidth: 6, includeExtras: false, includeDirWithBranch: false, includeMode: false },
    { includeTokens: false, barWidth: 0, includeExtras: false, includeDirWithBranch: false, includeMode: false },
  ];

  for (const preset of presets) {
    const candidate = buildSegments(preset);
    if (visibleLength(candidate) <= terminalWidth) {
      return candidate;
    }
  }

  return truncateAnsi(buildSegments(presets[presets.length - 1]), terminalWidth);
}

/**
 * Formats a session status JSON payload into a 1- or 2-line terminal status bar.
 *
 * @param {Record<string, any>} rawPayload - Live session state payload.
 * @param {object} [options={}] - Rendering options.
 * @param {boolean} [options.useColor] - Override ANSI color output.
 * @param {number} [options.terminalWidth] - Override terminal column width.
 * @param {string} [options.fallbackCwd] - Fallback working directory when omitted from payload.
 * @param {boolean} [options.disableGitFallback] - Skip invoking `git` when VCS data is absent.
 * @param {boolean} [options.disableQuota] - Omit the second quota line.
 * @param {(cwd: string) => { branch: string, dirty: boolean } | null} [options.gitDetector] - Custom git detector for testing.
 * @param {number} [options.now] - Current epoch milliseconds for quota countdowns.
 * @returns {string} Rendered status line(s) joined by `\n`.
 */
function formatStatusLine(rawPayload, options = {}) {
  const payload = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
  const useColor =
    options.useColor !== undefined
      ? Boolean(options.useColor)
      : !process.env.NO_COLOR && process.env.AGY_STATUSLINE_NO_COLOR !== '1';
  const paint = createPainter(useColor);

  const envWidth = Number.parseInt(process.env.AGY_STATUSLINE_WIDTH || '', 10);
  const terminalWidth =
    (typeof options.terminalWidth === 'number' && options.terminalWidth > 0
      ? options.terminalWidth
      : null) ||
    (typeof payload.terminal_width === 'number' && payload.terminal_width > 0
      ? payload.terminal_width
      : null) ||
    (Number.isFinite(envWidth) && envWidth > 0 ? envWidth : null) ||
    (process.stdout && process.stdout.columns ? process.stdout.columns : 120);

  const primaryLine = formatPrimaryLine(payload, options, terminalWidth, paint);
  const quotaLimits = options.disableQuota ? null : extractQuotaLimits(payload, options);
  const quotaLine = formatQuotaLine(quotaLimits, terminalWidth, paint);

  return [primaryLine, quotaLine].filter(Boolean).join('\n');
}

function readStdin() {
  try {
    const fs = require('node:fs');
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function main() {
  try {
    const raw = readStdin().trim();
    let payload = {};
    if (raw) {
      try {
        payload = JSON.parse(raw);
      } catch {
        payload = {};
      }
    }
    const line = formatStatusLine(payload, {
      fallbackCwd: process.cwd(),
      disableGitFallback: process.env.AGY_STATUSLINE_NO_GIT === '1',
      disableQuota: process.env.AGY_STATUSLINE_NO_QUOTA === '1',
    });
    if (line) {
      process.stdout.write(`${line}\n`);
    }
  } catch {
    // Never fail the CLI UI on unexpected runtime errors.
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  formatStatusLine,
  formatCompactTokens,
  formatResetDuration,
  extractQuotaLimits,
  renderProgressBar,
  parseGitStatus,
  visibleLength,
  truncateAnsi,
  sanitize,
};
