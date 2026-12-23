'use strict';

// Shared helpers for the throwaway Phase 1 verification scripts.
// Error messages never carry URLs, IDs, addresses or response bodies:
// Google error bodies and child-process errors can hold secrets (NFR-06).

const fs = require('node:fs');
const path = require('node:path');

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_SYMLINK_DEPTH = 40;
const REASON_PATTERN = /^[\w.-]{1,64}$/;

class ApiError extends Error {
  constructor(operation, status, reason) {
    super(`${operation} failed: HTTP ${status} (${reason})`);
    this.name = 'ApiError';
    this.operation = operation;
    this.status = status;
    this.reason = reason;
  }
}

class CheckError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = 'CheckError';
    this.exitCode = exitCode;
  }
}

function extractReason(data) {
  const error = data && data.error;
  const candidate =
    (error && error.errors && error.errors[0] && error.errors[0].reason) ||
    (error && error.status) ||
    error;
  return typeof candidate === 'string' && REASON_PATTERN.test(candidate) ? candidate : 'unknown';
}

function parseBody(text) {
  if (!text) return { data: null, valid: true };
  try {
    return { data: JSON.parse(text), valid: true };
  } catch {
    return { data: null, valid: false };
  }
}

function buildInit({ method, token, body, form, headers, signal }) {
  const init = { method, headers: { ...headers }, signal };
  if (token) init.headers.authorization = `Bearer ${token}`;
  if (form) {
    init.body = form;
  } else if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  return init;
}

async function requestJson(operation, url, options = {}) {
  const { method = 'GET', token, body, form, headers, fetchImpl = fetch } = options;
  const init = buildInit({ method, token, body, form, headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  let res;
  let text;
  try {
    res = await fetchImpl(url, init);
    text = await res.text();
  } catch (e) {
    const timedOut = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
    throw new ApiError(operation, 0, timedOut ? 'timeout' : 'network');
  }
  const { data, valid } = parseBody(text);
  if (res.status < 200 || res.status > 299) {
    throw new ApiError(operation, res.status, extractReason(data));
  }
  if (!valid) throw new ApiError(operation, res.status, 'invalid_response');
  return { status: res.status, data };
}

function requireEnv(name, env = process.env) {
  const value = env[name];
  if (!value) throw new CheckError(`missing environment variable: ${name}`);
  return value;
}

// Every place that prints an exception must go through this.
function safeMessage(e) {
  if (e instanceof ApiError || e instanceof CheckError) return e.message;
  return `unexpected error: ${(e && e.name) || 'unknown'}`;
}

async function runCli(name, main, { argv = process.argv.slice(2), stderr = process.stderr, proc = process } = {}) {
  try {
    const code = await main(argv);
    if (Number.isInteger(code) && code !== 0) proc.exitCode = code;
  } catch (e) {
    stderr.write(`[${name}] ${safeMessage(e)}\n`);
    proc.exitCode = Number.isInteger(e && e.exitCode) ? e.exitCode : 1;
  }
}

// ---- secret files ----

// Resolves symlinks of the nearest existing part of the path, so a file that does not exist yet
// (or a dangling symlink) is judged by where writing to it would really land. The parent is resolved
// first: a relative link is read from the directory it really lives in.
function resolveThroughSymlinks(target, depth = 0) {
  if (depth > MAX_SYMLINK_DEPTH) throw new CheckError('too many symbolic links in a secret file path');
  try {
    return fs.realpathSync(target);
  } catch {
    // not resolvable as a whole: look at the parent, then at the link
  }
  const parent = path.dirname(target);
  if (parent === target) return target;
  const joined = path.join(resolveThroughSymlinks(parent, depth + 1), path.basename(target));
  let linkTarget;
  try {
    linkTarget = fs.readlinkSync(joined);
  } catch {
    return joined;
  }
  return resolveThroughSymlinks(path.resolve(path.dirname(joined), linkTarget), depth + 1);
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

// Both the path as written and where it really lands must be outside: a link inside the repository
// would otherwise be replaced by the secret file when it is written.
function assertOutsideRepo(filePath, repoRoot = path.resolve(__dirname, '../..')) {
  const roots = [path.resolve(repoRoot), resolveThroughSymlinks(path.resolve(repoRoot))];
  const candidates = [path.resolve(filePath), resolveThroughSymlinks(path.resolve(filePath))];
  if (roots.some((root) => candidates.some((candidate) => isInside(root, candidate)))) {
    throw new CheckError('a secret file must be outside the repository');
  }
}

// The error never carries the path or the content.
function readJson(filePath, label = 'file') {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    throw new CheckError(`could not read the ${label} (missing or not valid JSON)`);
  }
}

// Writes a temp file created as 0600 and renames it over the real target (a symlink is followed,
// never replaced), so the content is never readable by others, even when the target existed with
// wider permissions.
function writePrivateJson(filePath, value) {
  const target = resolveThroughSymlinks(path.resolve(filePath));
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, target);
  } catch (e) {
    fs.rmSync(temp, { force: true });
    throw e;
  }
}

module.exports = {
  REQUEST_TIMEOUT_MS,
  ApiError,
  CheckError,
  extractReason,
  requestJson,
  requireEnv,
  safeMessage,
  runCli,
  assertOutsideRepo,
  readJson,
  writePrivateJson,
};
