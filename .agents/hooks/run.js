#!/usr/bin/env node
/**
 * @module .agents/hooks/run
 * Antigravity CLI (`agy`) hook dispatcher that delegates workspace lifecycle events
 * (`SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`) to shared hook scripts under `.claude/hooks/`.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '../..');
const SHARED = path.join(REPO, '.claude/hooks');
const ALL = ['minimal', 'standard', 'strict'];
const STANDARD = ['standard', 'strict'];

const EDIT_TOOL_RE = /^(edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file|Edit|Write|MultiEdit)$/;
const SHELL_TOOL_RE = /^(run_command|Bash)$/;

const MCP_BACKOFF_MS = {
  auth_error: 5 * 60 * 1000,
  rate_limit: 2 * 60 * 1000,
  transport_error: 30 * 1000,
  server_error: 60 * 1000,
};

/**
 * Extracts the invoked tool name from a hook payload.
 *
 * @param {Record<string, any>} input - Raw hook input payload.
 * @returns {string} Tool name, or empty string if absent.
 */
function toolNameOf(input) {
  return String(input?.toolCall?.name || input?.tool_name || '');
}

/**
 * Extracts the tool argument object from a hook payload.
 *
 * @param {Record<string, any>} input - Raw hook input payload.
 * @returns {Record<string, any>} Tool arguments object.
 */
function toolArgsOf(input) {
  return input?.toolCall?.args || input?.tool_input || {};
}

/**
 * Extracts the shell command string from shell tool arguments.
 *
 * @param {Record<string, any>} args - Tool arguments object.
 * @returns {string} Command line string, or empty string if absent.
 */
function shellCommandOf(args) {
  return String(args?.CommandLine || args?.command || '');
}

/**
 * Extracts the target file path from file-editing tool arguments.
 *
 * @param {Record<string, any>} args - Tool arguments object.
 * @returns {string} Target file path, or empty string if absent.
 */
function editPathOf(args) {
  return String(args?.Path || args?.TargetFile || args?.AbsolutePath || args?.file_path || args?.path || '');
}

/**
 * Extracts the MCP server identifier from an `mcp_*` tool name.
 *
 * @param {string} toolName - Full MCP tool name.
 * @returns {string} Parsed server name, or `toolName` if it does not match the convention.
 */
function mcpServerName(toolName) {
  const m = toolName.match(/^mcp_([^_]+(?:_[^_]+)*?)(?:__|_)[^_]/);
  return m ? m[1] : toolName;
}

/**
 * Classifies an MCP error message into a backoff category.
 *
 * @param {unknown} output - Error text or object emitted by the MCP call.
 * @returns {'auth_error' | 'rate_limit' | 'transport_error' | 'server_error'} Classified error category.
 */
function classifyMcpError(output) {
  const s = String(output || '').toLowerCase();
  if (/401|403|unauthorized|forbidden/.test(s)) return 'auth_error';
  if (/429|rate.?limit/.test(s)) return 'rate_limit';
  if (/503|502|connection|transport/.test(s)) return 'transport_error';
  return 'server_error';
}

/**
 * Checks whether a target file path (or its nearest existing symlink-resolved ancestor) lies under `.claude/`.
 *
 * @param {string} filePath - Target file path to inspect.
 * @param {string} cwd - Current working directory for resolving relative paths.
 * @param {string} [repoRoot=REPO] - Repository root directory.
 * @returns {boolean} `true` if the path resolves inside `.claude/`.
 */
function isUnderClaudeDir(filePath, cwd, repoRoot = REPO) {
  if (!filePath) return false;
  const resolved = path.resolve(cwd, filePath);
  const rel = path.relative(repoRoot, resolved);
  if (rel === '.claude' || rel.startsWith(`.claude${path.sep}`)) return true;
  // Also resolve symlinks on existing target or nearest existing ancestor
  let probe = resolved;
  while (probe && probe !== path.dirname(probe)) {
    if (fs.existsSync(probe)) {
      try {
        const real = fs.realpathSync(probe);
        const realRepo = fs.realpathSync(repoRoot);
        const relReal = path.relative(realRepo, real);
        if (relReal === '.claude' || relReal.startsWith(`.claude${path.sep}`)) return true;
      } catch {
        // ignore
      }
      break;
    }
    probe = path.dirname(probe);
  }
  return false;
}

function git(cwd, args) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

const DETECT_SKIP_DIRS = new Set([
  '.git',
  '.agents',
  '.claude',
  '.codex',
  '.venv',
  'venv',
  'node_modules',
  'cdk.out',
  'dist',
  'build',
  '__pycache__',
]);

/**
 * Scans the workspace up to `maxDepth` to detect primary programming languages from manifest files.
 *
 * @param {string} cwd - Directory to scan.
 * @param {number} [maxDepth=3] - Maximum subdirectory recursion depth.
 * @returns {string[]} Sorted list of detected language names.
 */
function detectLanguages(cwd, maxDepth = 3) {
  const found = new Set();

  function walk(dir, depth) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isFile()) {
        if (entry.name === 'tsconfig.json') found.add('typescript');
        else if (entry.name === 'package.json') found.add('javascript/typescript');
        else if (entry.name === 'pyproject.toml' || entry.name === 'setup.py') found.add('python');
        else if (entry.name === 'go.mod') found.add('go');
        else if (entry.name === 'Cargo.toml') found.add('rust');
        else if (entry.name === 'pom.xml' || entry.name === 'build.gradle' || entry.name === 'build.gradle.kts') {
          found.add('java');
        }
      } else if (entry.isDirectory() && depth < maxDepth && !DETECT_SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) {
        walk(path.join(dir, entry.name), depth + 1);
      }
    }
  }

  walk(cwd, 0);
  if (found.has('typescript')) found.delete('javascript/typescript');
  return [...found].sort();
}

function recordGovernance(statePath, sanitize, event, toolName, command, filePath) {
  if (process.env.VCW_GOVERNANCE_CAPTURE !== '1') return;
  const triggers = [];
  const hay = `${command} ${filePath}`;
  if (/(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9_]{36}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/i.test(hay)) {
    triggers.push('secret_pattern');
  }
  if (/(?:rm\s+-[a-z]*r[a-z]*f|git\s+push\s+(?:--force|-f)\b|DROP\s+TABLE)/i.test(command)) {
    triggers.push('destructive_command');
  }
  if (/(?:^|\/)(?:\.env(?:\.[^/]+)?|[^/]+\.(?:pem|key|p12))$/.test(filePath)) {
    triggers.push('sensitive_path');
  }
  if (triggers.length === 0) return;
  fs.appendFileSync(
    statePath('governance.jsonl'),
    JSON.stringify({
      ts: new Date().toISOString(),
      event,
      tool: toolName,
      triggers,
      command: command ? sanitize(command).slice(0, 400) : undefined,
      file: filePath || undefined,
    }) + '\n',
    'utf8',
  );
}

/**
 * Executes enabled workspace hooks for a single Antigravity lifecycle event.
 *
 * @param {Record<string, any>} input - Hook event payload received from the CLI.
 * @param {{ audioOnly?: boolean }} [options={}] - Execution mode options.
 * @returns {Promise<Record<string, any>>} Hook response object (e.g. `{ decision: 'allow' | 'deny' }`, `injectSteps`, or `{}`).
 */
async function run(input, options = {}) {
  // Always point shared scripts at this repository's read-only .claude directory.
  process.env.VCW_PLUGIN_ROOT = path.join(REPO, '.claude');
  const { statePath, atomicWrite, readJSON } = require('./state');
  const { isHookEnabled } = require(path.join(SHARED, 'lib', 'hook-flags'));
  const { sanitize } = require(path.join(SHARED, 'lib', 'sanitize'));

  const event = String(input?.hookEventName || input?.hook_event_name || '');
  const cwd = path.resolve(input?.cwd || input?.workspacePaths?.[0] || REPO);
  const sessionRaw = String(input?.conversationId || input?.session_id || 'default');
  const session = createHash('sha256').update(sessionRaw).digest('hex').slice(0, 24);
  const audioOnly = Boolean(options.audioOnly);

  if (audioOnly) {
    if (isHookEnabled(`agy:audio:${event}`, ALL)) {
      await require(path.join(SHARED, 'scripts', 'play-audio.js')).run({
        hook_event_name: event,
      });
    }
    return event === 'Stop' ? { decision: 'stop' } : {};
  }

  let blocked = null;
  const warnings = [];

  async function runShared(id, script, payload, profiles = STANDARD) {
    if (!isHookEnabled(id, profiles)) return null;
    const result = await require(path.join(SHARED, 'scripts', `${script}.js`)).run(payload);
    if (result?.decision === 'block' && !blocked) {
      blocked = result.reason || `Blocked by ${id}`;
    }
    return result;
  }

  function filesForSession(kind = 'files') {
    try {
      return [...new Set(
        fs.readFileSync(statePath('tmp', `${session}-${kind}.txt`), 'utf8')
          .split('\n')
          .filter(Boolean),
      )];
    } catch {
      return [];
    }
  }

  function saveSession() {
    if (!isHookEnabled('vcw:stop:session-end', STANDARD)) return;
    const summary = {
      session,
      updated: new Date().toISOString(),
      branch: git(cwd, ['branch', '--show-current']),
      files: filesForSession('files').map((file) => path.relative(REPO, file)),
    };
    atomicWrite(statePath('sessions', `${session}.json`), summary);
  }

  if (event === 'SessionStart') {
    const lines = [];
    if (isHookEnabled('vcw:session:start', ALL)) {
      const branch = git(cwd, ['branch', '--show-current']);
      const commit = git(cwd, ['log', '-1', '--oneline']);
      const status = git(cwd, ['status', '--short']);
      if (branch || commit) {
        lines.push(`=== Session Context (${new Date().toISOString().slice(0, 16).replace('T', ' ')}) ===`);
        if (branch) lines.push(`Branch: ${branch}`);
        if (commit) lines.push(`Latest commit: ${commit}`);
        lines.push(status ? `Working tree:\n${status}` : 'Working tree: clean');
      }
      const sessionsDir = statePath('sessions');
      try {
        const summaries = fs.readdirSync(sessionsDir)
          .filter((f) => f.endsWith('.json'))
          .map((f) => readJSON(path.join(sessionsDir, f)))
          .filter((s) => s && typeof s.updated === 'string')
          .sort((a, b) => b.updated.localeCompare(a.updated));
        if (summaries[0]) {
          lines.push(`Previous agy hook activity: ${JSON.stringify(summaries[0])}`);
        }
      } catch {
        // ignore
      }
      const langs = detectLanguages(cwd);
      if (langs.length) {
        lines.push(`Project languages: ${langs.join(', ')}`);
      }
      lines.push('Policy: .claude/ is read-only; workspace customizations live in .agents/.');
    }

    if (isHookEnabled('project:session:start:module-context', STANDARD)) {
      const modRes = await require(path.join(SHARED, 'scripts', 'module-context.js')).run({ cwd });
      const ctx = modRes?.hookSpecificOutput?.additionalContext;
      if (ctx) lines.push(ctx);
    }

    const text = sanitize(lines.join('\n')).slice(0, 12000);
    if (!text) return {};
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: text,
          },
        },
      ],
    };
  }

  if (event === 'PreToolUse') {
    const toolName = toolNameOf(input);
    const args = toolArgsOf(input);

    if (SHELL_TOOL_RE.test(toolName)) {
      const command = shellCommandOf(args);
      const payload = {
        cwd,
        session_id: session,
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command },
      };
      await runShared('vcw:pre:bash:block-no-verify', 'block-no-verify', payload, ALL);
      if (!blocked) await runShared('project:pre:bash:block-force-push', 'block-force-push', payload, STANDARD);
      if (!blocked) {
        const prevDir = process.env.CLAUDE_PROJECT_DIR;
        process.env.CLAUDE_PROJECT_DIR = REPO;
        try {
          await runShared('project:pre:bash:gitleaks', 'gitleaks', payload, STANDARD);
        } finally {
          if (prevDir === undefined) delete process.env.CLAUDE_PROJECT_DIR;
          else process.env.CLAUDE_PROJECT_DIR = prevDir;
        }
      }
      if (!blocked) await runShared('project:pre:bash:security-trigger', 'security-trigger', payload, STANDARD);
      if (!blocked) await runShared('vcw:pre:bash:commit-quality', 'commit-quality', payload, ['strict']);
      if (!blocked) await runShared('vcw:pre:bash:git-push-reminder', 'git-push-reminder', payload, ['strict']);
      if (!blocked && isHookEnabled('vcw:pre:bash:governance', STANDARD)) {
        recordGovernance(statePath, sanitize, event, toolName, command, '');
      }
    } else if (EDIT_TOOL_RE.test(toolName)) {
      const filePath = editPathOf(args);
      if (isHookEnabled('agy:pre:edit:claude-readonly', ALL) && isUnderClaudeDir(filePath, cwd)) {
        blocked =
          `[AGY] Modifying files under .claude/ is blocked (read-only policy): ${filePath}\n` +
          'Edit files under .agents/ instead, or set VCW_DISABLED_HOOKS=agy:pre:edit:claude-readonly if explicitly required.';
      }
      const payload = {
        cwd,
        session_id: session,
        hook_event_name: 'PreToolUse',
        tool_name: 'Edit',
        tool_input: { file_path: filePath },
      };
      if (!blocked) await runShared('vcw:pre:edit:config-protection', 'config-protection', payload, ALL);
      if (!blocked) await runShared('vcw:pre:write:doc-file-warning', 'doc-file-warning', payload, STANDARD);
      if (!blocked && isHookEnabled('vcw:pre:edit:governance', STANDARD)) {
        recordGovernance(statePath, sanitize, event, toolName, '', filePath);
      }
    } else if (toolName.startsWith('mcp_')) {
      if (isHookEnabled('vcw:pre:mcp:health-check', STANDARD)) {
        const cacheFile = statePath('mcp-health-cache.json');
        const cache = readJSON(cacheFile, {}) || {};
        const server = mcpServerName(toolName);
        const entry = cache[server];
        if (entry && entry.unhealthyUntil > Date.now()) {
          const remaining = Math.ceil((entry.unhealthyUntil - Date.now()) / 1000);
          blocked = `[VCW] MCP server "${server}" is unhealthy (${entry.reason}). Blocked for ${remaining}s more.`;
        } else if (entry && entry.unhealthyUntil <= Date.now()) {
          delete cache[server];
          atomicWrite(cacheFile, cache);
        }
      }
    }

    if (blocked) {
      return { decision: 'deny', reason: sanitize(blocked) };
    }
    return { decision: 'allow' };
  }

  if (event === 'PostToolUse') {
    const toolName = toolNameOf(input);
    const args = toolArgsOf(input);

    if (isHookEnabled('vcw:post:activity-tracker', STANDARD)) {
      fs.appendFileSync(
        statePath('metrics', 'tool-usage.jsonl'),
        JSON.stringify({ ts: new Date().toISOString(), tool: toolName || 'unknown', session }) + '\n',
        'utf8',
      );
    }

    if (SHELL_TOOL_RE.test(toolName)) {
      const command = shellCommandOf(args);
      if (isHookEnabled('vcw:post:bash:command-log', STANDARD)) {
        fs.appendFileSync(
          statePath('bash-commands.log'),
          `[${new Date().toISOString()}] ${sanitize(command)}\n`,
          'utf8',
        );
      }
      if (isHookEnabled('vcw:post:bash:governance', STANDARD)) {
        recordGovernance(statePath, sanitize, event, toolName, command, '');
      }
    } else if (EDIT_TOOL_RE.test(toolName)) {
      const filePath = editPathOf(args);
      if (filePath) {
        const absolute = path.resolve(cwd, filePath);
        if (fs.existsSync(absolute)) {
          const real = fs.realpathSync(absolute);
          const realRepo = fs.realpathSync(REPO);
          if (real.startsWith(realRepo + path.sep) && fs.statSync(real).isFile()) {
            if (isHookEnabled('vcw:post:edit:accumulator', STANDARD)) {
              fs.appendFileSync(statePath('tmp', `${session}-files.txt`), `${absolute}\n`, 'utf8');
              fs.appendFileSync(statePath('tmp', `${session}-pending.txt`), `${absolute}\n`, 'utf8');
            }
            const payload = {
              cwd,
              session_id: session,
              hook_event_name: 'PostToolUse',
              tool_name: 'Edit',
              tool_input: { file_path: absolute },
            };
            await runShared('vcw:post:edit:quality-gate', 'quality-gate', payload, STANDARD);
            await runShared('vcw:post:edit:console-warn', 'console-warn', payload, STANDARD);
            await runShared('vcw:post:edit:design-quality-check', 'design-quality-check', payload, STANDARD);
            if (isHookEnabled('vcw:post:edit:governance', STANDARD)) {
              recordGovernance(statePath, sanitize, event, toolName, '', absolute);
            }
          }
        }
      }
    } else if (toolName.startsWith('mcp_') && input?.error) {
      if (isHookEnabled('vcw:failure:mcp-health', STANDARD)) {
        const reason = classifyMcpError(input.error);
        const backoff = MCP_BACKOFF_MS[reason] || MCP_BACKOFF_MS.server_error;
        const cacheFile = statePath('mcp-health-cache.json');
        const cache = readJSON(cacheFile, {}) || {};
        const server = mcpServerName(toolName);
        cache[server] = { unhealthyUntil: Date.now() + backoff, reason };
        atomicWrite(cacheFile, cache);
      }
    }

    return {};
  }

  if (event === 'Stop') {
    if (!input?.continuationActive) {
      const pending = filesForSession('pending').filter((f) => fs.existsSync(f));
      const checks = [
        ['project:stop:format-yaml', /\.(yml|yaml)$/, 'yamllint', []],
        ['project:stop:format-markdown', /\.md$/, 'markdownlint-cli2', []],
        ['project:stop:shellcheck', /\.sh$/, 'shellcheck', []],
        ['project:stop:format-python', /\.py$/, 'ruff', ['check']],
      ];
      for (const [id, extRe, cmd, baseArgs] of checks) {
        const targets = pending.filter((f) => extRe.test(f));
        if (!targets.length || !isHookEnabled(id, STANDARD)) continue;
        try {
          const out = execFileSync(cmd, [...baseArgs, ...targets], {
            cwd: REPO,
            encoding: 'utf8',
            timeout: 15000,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          if (out.trim()) warnings.push(`${cmd}: ${out.trim()}`);
        } catch (err) {
          if (err.code !== 'ENOENT') {
            warnings.push(`${cmd}: ${err.stdout || ''}${err.stderr || err.message}`);
          }
        }
      }
      if (isHookEnabled('vcw:stop:format-typecheck', STANDARD)) {
        for (const file of pending.filter((f) => /\.(js|mjs|cjs)$/.test(f))) {
          try {
            execFileSync(process.execPath, ['--check', file], {
              cwd: REPO,
              encoding: 'utf8',
              timeout: 5000,
              stdio: ['ignore', 'pipe', 'pipe'],
            });
          } catch (err) {
            warnings.push(String(err.stderr || err.message));
          }
        }
      }
      fs.rmSync(statePath('tmp', `${session}-pending.txt`), { force: true });
      if (warnings.length) {
        const summary = sanitize(warnings.join('\n')).slice(0, 8000);
        atomicWrite(statePath('tmp', `${session}-last-stop-diagnostics.txt`), summary);
        process.stderr.write(`${summary}\n`);
      }
    }
    saveSession();
    return { decision: 'stop' };
  }

  return {};
}

async function main() {
  const audioOnly = process.argv.includes('--audio');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) {
      throw new Error('Hook input exceeds 1 MiB');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) throw new Error('Hook input is empty');
  const input = JSON.parse(raw);
  const result = await run(input, { audioOnly });
  process.stdout.write(JSON.stringify(result));
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`[AGY hooks] ${err.message}\n`);
    process.exitCode = 2;
  });
}

module.exports = {
  run,
  detectLanguages,
  isUnderClaudeDir,
  toolNameOf,
  toolArgsOf,
  shellCommandOf,
  editPathOf,
  mcpServerName,
  classifyMcpError,
};
