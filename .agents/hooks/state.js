'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const STATE_ROOT = path.join(__dirname, 'state');

function statePath(...parts) {
  const target = path.join(STATE_ROOT, ...parts);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  return target;
}

function atomicWrite(file, data) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const content = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  fs.writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temporary, file);
}

function readJSON(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

module.exports = { statePath, atomicWrite, readJSON, STATE_ROOT };
