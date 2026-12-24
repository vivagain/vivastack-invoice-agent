/**
 * @module .agents/hooks/state
 * Persistent local state helpers (directory creation, atomic JSON/text writes, and safe JSON reads) for `agy` hooks.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

/** Root directory for `agy` hook runtime state files. */
const STATE_ROOT = path.join(__dirname, 'state');

/**
 * Resolves a path under {@link STATE_ROOT} and ensures its parent directory exists with mode `0700`.
 *
 * @param {...string} parts - Path segments relative to {@link STATE_ROOT}.
 * @returns {string} Absolute target file path.
 */
function statePath(...parts) {
  const target = path.join(STATE_ROOT, ...parts);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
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
 * Reads and parses a JSON file, returning `fallback` if reading or parsing fails.
 *
 * @param {string} file - Path to the JSON file.
 * @param {any} [fallback=null] - Value returned when the file is missing or invalid JSON.
 * @returns {any} Parsed JSON content or `fallback`.
 */
function readJSON(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

module.exports = { statePath, atomicWrite, readJSON, STATE_ROOT };
