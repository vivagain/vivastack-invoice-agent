/**
 * @module .codex/hooks/state
 * Persistent local state helpers for Codex CLI hooks.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const STATE_ROOT = path.join(__dirname, 'state');

/**
 * Resolves a path under the Codex hook state root and ensures its parent directory exists.
 *
 * @param {...string} parts - Path segments relative to the state root.
 * @returns {string} Absolute target file path.
 */
function statePath(...parts) {
  const target = path.join(STATE_ROOT, ...parts);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  return target;
}

/**
 * Atomically writes text or JSON data to `file` with mode `0600` via a temporary sibling file.
 *
 * @param {string} file - Destination file path.
 * @param {string | unknown} data - Raw string or JSON-serializable object to write.
 * @returns {void}
 */
function atomicWrite(file, data) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const content = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  fs.writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temporary, file);
}

/**
 * Reads and parses a JSON file, returning `null` if reading or parsing fails.
 *
 * @param {string} file - Path to the JSON file.
 * @returns {any} Parsed JSON content, or `null` on error.
 */
function readJSON(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return null; }
}

module.exports = { statePath, atomicWrite, readJSON };
