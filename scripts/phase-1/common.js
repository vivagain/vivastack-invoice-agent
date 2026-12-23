'use strict';

// Shared helpers for the throwaway Phase 1 verification scripts.
// Error messages never carry URLs, IDs, addresses or response bodies:
// Google error bodies and child-process errors can hold secrets (NFR-06).

const REQUEST_TIMEOUT_MS = 30_000;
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

module.exports = {
  REQUEST_TIMEOUT_MS,
  ApiError,
  CheckError,
  extractReason,
  requestJson,
  requireEnv,
  safeMessage,
  runCli,
};
