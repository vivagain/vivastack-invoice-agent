/**
 * @module scripts/phase-1/common
 * Shared helpers for the throwaway Phase 1 verification scripts.
 * Error messages never carry URLs, IDs, addresses or response bodies:
 * Google error bodies and child-process errors can hold secrets (NFR-06).
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

/** Default HTTP request timeout in milliseconds. */
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_SYMLINK_DEPTH = 40;
const REASON_PATTERN = /^[\w.-]{1,64}$/;

/**
 * Error thrown when an upstream HTTP API call fails or returns an invalid payload.
 */
class ApiError extends Error {
  /**
   * @param {string} operation - Logical API operation name.
   * @param {number} status - HTTP status code (0 for network/timeout errors).
   * @param {string} reason - Sanitized error reason token.
   */
  constructor(operation, status, reason) {
    super(`${operation} failed: HTTP ${status} (${reason})`);
    this.name = 'ApiError';
    this.operation = operation;
    this.status = status;
    this.reason = reason;
  }
}

/**
 * Safe, user-facing verification error carrying an explicit CLI exit code.
 */
class CheckError extends Error {
  /**
   * @param {string} message - Secret-free error description.
   * @param {number} [exitCode=1] - Exit code to report from the CLI.
   */
  constructor(message, exitCode = 1) {
    super(message);
    this.name = 'CheckError';
    this.exitCode = exitCode;
  }
}

/**
 * Extracts a sanitized error reason string from a parsed Google API error payload.
 *
 * @param {unknown} data - Parsed JSON response body.
 * @returns {string} Matched reason token, or `'unknown'` if none is safe.
 */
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

/**
 * Sends an HTTP request with a 30s timeout and parses a JSON response body.
 *
 * @param {string} operation - Logical operation label used in {@link ApiError}.
 * @param {string} url - Request URL.
 * @param {object} [options] - Request configuration.
 * @param {string} [options.method='GET'] - HTTP method.
 * @param {string} [options.token] - Bearer access token.
 * @param {unknown} [options.body] - JSON-serializable request payload.
 * @param {URLSearchParams|FormData} [options.form] - Form-encoded request payload.
 * @param {Record<string, string>} [options.headers] - Additional HTTP headers.
 * @param {typeof fetch} [options.fetchImpl=fetch] - Fetch implementation override.
 * @returns {Promise<{ status: number, data: any }>} HTTP status code and parsed JSON data.
 * @throws {ApiError} On network/timeout failure, non-2xx status, or invalid JSON response.
 */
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

/**
 * Reads a required environment variable or throws a {@link CheckError}.
 *
 * @param {string} name - Environment variable name.
 * @param {NodeJS.ProcessEnv} [env=process.env] - Environment map to inspect.
 * @returns {string} Non-empty variable value.
 * @throws {CheckError} If the variable is unset or empty.
 */
function requireEnv(name, env = process.env) {
  const value = env[name];
  if (!value) throw new CheckError(`missing environment variable: ${name}`);
  return value;
}

/**
 * Converts an arbitrary thrown value into a secret-free diagnostic message.
 * Every place that prints an exception must go through this.
 *
 * @param {unknown} e - Thrown error or value.
 * @returns {string} Safe error message without paths, URLs, or payloads.
 */
function safeMessage(e) {
  if (e instanceof ApiError || e instanceof CheckError) return e.message;
  return `unexpected error: ${(e && e.name) || 'unknown'}`;
}

/**
 * Executes a CLI entrypoint, writing sanitized errors to stderr and setting `exitCode`.
 *
 * @param {string} name - CLI script name prefix for stderr messages.
 * @param {(argv: string[]) => Promise<number|void>} main - Async CLI handler returning an optional exit code.
 * @param {object} [io] - I/O and process overrides for testing.
 * @param {string[]} [io.argv=process.argv.slice(2)] - CLI arguments.
 * @param {NodeJS.WritableStream} [io.stderr=process.stderr] - Error output stream.
 * @param {NodeJS.Process} [io.proc=process] - Process object whose `exitCode` is updated.
 * @returns {Promise<void>}
 */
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

/**
 * Verifies that both the literal path and its symlink-resolved target lie outside the repository root.
 *
 * @param {string} filePath - Candidate secret file path.
 * @param {string} [repoRoot] - Repository root directory to guard against.
 * @throws {CheckError} If the path or its resolved target falls inside `repoRoot`.
 */
function assertOutsideRepo(filePath, repoRoot = path.resolve(__dirname, '../..')) {
  const roots = [path.resolve(repoRoot), resolveThroughSymlinks(path.resolve(repoRoot))];
  const candidates = [path.resolve(filePath), resolveThroughSymlinks(path.resolve(filePath))];
  if (roots.some((root) => candidates.some((candidate) => isInside(root, candidate)))) {
    throw new CheckError('a secret file must be outside the repository');
  }
}

/**
 * Reads and parses a JSON file without leaking its path or contents on failure.
 *
 * @param {string} filePath - Path to the JSON file.
 * @param {string} [label='file'] - Human-readable label included in error messages.
 * @returns {any} Parsed JSON value.
 * @throws {CheckError} If the file cannot be read or contains invalid JSON.
 */
function readJson(filePath, label = 'file') {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    throw new CheckError(`could not read the ${label} (missing or not valid JSON)`);
  }
}

/**
 * Atomically writes a JSON value with mode `0600`, following symlinks without replacing them.
 *
 * @param {string} filePath - Destination file path.
 * @param {unknown} value - JSON-serializable value to write.
 * @throws {Error} On filesystem write or rename failure.
 */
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
