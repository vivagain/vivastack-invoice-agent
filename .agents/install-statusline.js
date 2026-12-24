#!/usr/bin/env node
/**
 * @module .agents/install-statusline
 * Installs this repository's `.agents/statusline.js` into the user-level Antigravity CLI `settings.json`.
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * Default path to the user-level Antigravity CLI settings file.
 * @returns {string}
 */
function getDefaultSettingsPath() {
  return process.env.AGY_SETTINGS_PATH || path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json');
}

/**
 * Build a safely quoted `node <statusline.js>` command string.
 * @param {string} statuslinePath - Absolute or relative path to `statusline.js`.
 * @returns {string} Shell-safe command string.
 * @throws {Error} If `statuslinePath` is empty, contains control characters, or has unsupported Windows shell metacharacters.
 */
function buildCommand(statuslinePath) {
  if (typeof statuslinePath !== 'string' || statuslinePath.length === 0) {
    throw new Error('statuslinePath must be a non-empty string');
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(statuslinePath)) {
    throw new Error('statuslinePath must not contain control characters');
  }
  if (process.platform === 'win32') {
    if (/["%!&|<>^]/.test(statuslinePath)) {
      throw new Error('statuslinePath contains unsupported Windows shell metacharacters');
    }
    return /\s/.test(statuslinePath) ? `node "${statuslinePath}"` : `node ${statuslinePath}`;
  }
  if (/^[\w@%+=:,./-]+$/.test(statuslinePath)) {
    return `node ${statuslinePath}`;
  }
  return `node '${statuslinePath.replace(/'/g, "'\\''")}'`;
}

/**
 * Update Antigravity CLI settings so `statusLine.command` points to this repo's statusline.js.
 * @param {object} [options] - Installation overrides.
 * @param {string} [options.settingsPath] - Target `settings.json` path.
 * @param {string} [options.statuslinePath] - Path to `statusline.js`.
 * @returns {{ settingsPath: string, command: string }} Updated settings path and configured command string.
 * @throws {Error} If `statusline.js` is missing or `settings.json` is not a JSON object.
 */
function installStatusline(options = {}) {
  const settingsPath = path.resolve(options.settingsPath || getDefaultSettingsPath());
  const statuslinePath = path.resolve(options.statuslinePath || path.join(__dirname, 'statusline.js'));

  const stat = fs.statSync(statuslinePath, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) {
    throw new Error(`statusline.js file not found at: ${statuslinePath}`);
  }

  let current = {};
  if (fs.existsSync(settingsPath)) {
    const raw = fs.readFileSync(settingsPath, 'utf8').trim();
    if (raw.length > 0) {
      current = JSON.parse(raw);
      if (!current || typeof current !== 'object' || Array.isArray(current)) {
        throw new Error(`Expected JSON object in ${settingsPath}`);
      }
    }
  }

  const command = buildCommand(statuslinePath);
  const prevStatusLine =
    current.statusLine && typeof current.statusLine === 'object' && !Array.isArray(current.statusLine)
      ? current.statusLine
      : {};

  const next = {
    ...current,
    statusLine: {
      ...prevStatusLine,
      type: 'command',
      command,
      enabled: true,
    },
  };

  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');

  return { settingsPath, command };
}

function main(argv = process.argv.slice(2)) {
  const idx = argv.indexOf('--settings');
  let settingsPath;
  if (idx !== -1) {
    if (!argv[idx + 1] || argv[idx + 1].startsWith('-')) {
      throw new Error('--settings requires a file path argument');
    }
    settingsPath = argv[idx + 1];
  }
  const result = installStatusline({ settingsPath });
  console.log(`Updated ${result.settingsPath}`);
  console.log(`statusLine.command = ${result.command}`);
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`Failed to install statusline: ${err.message}`);
    process.exit(1);
  }
}

module.exports = {
  buildCommand,
  getDefaultSettingsPath,
  installStatusline,
};
