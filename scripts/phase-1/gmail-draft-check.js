/**
 * @module scripts/phase-1/gmail-draft-check
 * Throwaway Phase 1 check: verifies that a Gmail draft can be sent exactly once with only
 * `gmail.compose`, and that the refresh token remains valid. The only recipient is the authorized account itself.
 * Nothing here prints tokens, authorization codes, addresses, or draft/message IDs.
 * The authorization URL is printed on purpose, so a person can open it; do not copy it into records.
 */
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const {
  ApiError,
  CheckError,
  requestJson,
  requireEnv,
  safeMessage,
  runCli,
  assertOutsideRepo,
  readJson,
  writePrivateJson,
} = require('./common');

const NAME = 'gmail-draft-check';
const COMPOSE_SCOPE = 'https://www.googleapis.com/auth/gmail.compose';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const GMAIL_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const COMMANDS = ['authorize', 'send', 'refresh', 'revoke'];
const USAGE = `usage: ${NAME}.js authorize | send [--race] | refresh | revoke`;
const SENDER_NAME = '株式会社VivaStack';
const BODY_TEXT = 'これは Phase 1 の下書きの送信の検証のためのメールです。返信は不要です。';
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const ADDRESS_PATTERN = /^[^@\s<>",;]+@[^@\s<>",;]+$/;
const AUTHORIZE_TIMEOUT_MS = 600_000;
const REVOKE_CHECK_ATTEMPTS = 3;
const REVOKE_CHECK_INTERVAL_MS = 10_000;
const MS_PER_DAY = 86_400_000;
const MIN_DAYS_FOR_V13 = 8;
const MAX_WORD_BYTES = 45; // 45 bytes -> 60 base64 characters -> 72 characters with the =?UTF-8?B?...?= frame (limit 75)
const BODY_LINE_LENGTH = 76;
const CLOSE_GRACE_MS = 2000;
const SIGNAL_NAMES = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const MANUAL_REVOKE =
  'Remove the access by hand: open your Google Account, Security, "Third-party apps and services", choose this app and delete access.';

/**
 * Parses CLI arguments for `gmail-draft-check`.
 *
 * @param {string[]} argv - Command-line arguments (excluding `node` and script path).
 * @returns {{ cmd: string, race: boolean }} Parsed subcommand and `--race` flag.
 * @throws {CheckError} If the subcommand or flags are invalid.
 */
function parseArgv(argv) {
  const [cmd, ...rest] = argv;
  if (!COMMANDS.includes(cmd)) throw new CheckError(USAGE);
  const race = cmd === 'send' && rest.length === 1 && rest[0] === '--race';
  if (rest.length > 0 && !race) throw new CheckError(USAGE);
  return { cmd, race };
}

// ---- messages ----

function assertHeaderValue(value, label) {
  if (typeof value !== 'string' || /[\r\n\0]/.test(value)) throw new CheckError(`${label} must be a single line`);
}

function assertAddress(value, label) {
  assertHeaderValue(value, label);
  if (!ADDRESS_PATTERN.test(value)) throw new CheckError(`${label} is not a plain address`);
}

// RFC 2047 encoded words, split on character boundaries so that no word passes 75 characters.
function encodeWords(text) {
  const parts = [];
  let current = '';
  for (const ch of text) {
    if (Buffer.byteLength(current + ch) > MAX_WORD_BYTES) {
      parts.push(current);
      current = '';
    }
    current += ch;
  }
  if (current) parts.push(current);
  return parts.map((part) => `=?UTF-8?B?${Buffer.from(part).toString('base64')}?=`).join('\r\n ');
}

const headerText = (text) => (/^[\x20-\x7e]*$/.test(text) ? text : encodeWords(text));

/**
 * Builds an RFC 2822 / MIME UTF-8 message encoded as base64url for Gmail `drafts.create`.
 *
 * @param {{ from: { name: string, address: string }, to: string, subject: string, body: string }} params - Message fields.
 * @returns {string} Base64url-encoded raw MIME message.
 * @throws {CheckError} If header values contain newlines/NUL or addresses are malformed.
 */
function buildRawMessage({ from, to, subject, body }) {
  assertHeaderValue(from && from.name, 'the sender name');
  assertAddress(from && from.address, 'the sender address');
  assertAddress(to, 'the recipient');
  assertHeaderValue(subject, 'the subject');
  const bodyLines = Buffer.from(body, 'utf8').toString('base64').match(new RegExp(`.{1,${BODY_LINE_LENGTH}}`, 'g')) || [];
  const headers = [
    `From: ${encodeWords(from.name)} <${from.address}>`,
    `To: ${to}`,
    `Subject: ${headerText(subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ];
  return Buffer.from(`${headers.join('\r\n')}\r\n\r\n${bodyLines.join('\r\n')}`, 'utf8').toString('base64url');
}

// ---- classification ----

/**
 * Classifies the outcome of a failed first `drafts.send` attempt.
 * A first send whose result is unknown must never be repeated or cleaned up because it may have been sent.
 *
 * @param {number} status - HTTP status code (0 for network/timeout).
 * @returns {'unknown' | 'rejected'} Whether the send outcome is ambiguous or definitively rejected.
 */
function classifyFirstSend(status) {
  return status === 0 || status === 408 || status >= 500 || status < 400 ? 'unknown' : 'rejected';
}

/**
 * Classifies the outcome of the second `drafts.send` duplicate-prevention probe.
 *
 * @param {{ ok: boolean, status: number, reason?: string }} result - Attempt result from the second send.
 * @returns {{ verdict: 'pass' | 'fail' | 'unknown' | 'undetermined' | 'human', code: number }} Classification verdict and exit code.
 */
function classifySecondSend({ ok, status, reason }) {
  if (ok) return { verdict: 'fail', code: 1 };
  if (status === 404 && reason === 'notFound') return { verdict: 'pass', code: 0 };
  if (status === 0 || status === 408 || status >= 500) return { verdict: 'unknown', code: 1 };
  if ([401, 403, 429].includes(status)) return { verdict: 'undetermined', code: 1 };
  return { verdict: 'human', code: 2 };
}

// ---- API access ----

async function attempt(fn) {
  try {
    const { status, data } = await fn();
    return { ok: true, status, data };
  } catch (e) {
    if (e instanceof ApiError) return { ok: false, status: e.status, reason: e.reason };
    throw e;
  }
}

const describe = (r) => (r.ok ? `HTTP ${r.status}` : `HTTP ${r.status} (${r.reason})`);

// An ID goes into a URL path, so only a plain token is accepted ('.' and '..' would change the path).
function pathSegment(id) {
  if (!ID_PATTERN.test(String(id))) throw new CheckError('the API returned an unexpected draft ID; check the Drafts folder by hand');
  return id;
}

function createGmail(accessToken, fetchImpl) {
  const call = (operation, rest, options = {}) =>
    requestJson(operation, `${GMAIL_BASE}/${rest}`, { token: accessToken, fetchImpl, ...options });
  return {
    getProfile: () => call('gmail.getProfile', 'profile'),
    createDraft: (raw) => call('gmail.drafts.create', 'drafts', { method: 'POST', body: { message: { raw } } }),
    getDraft: (id) => call('gmail.drafts.get', `drafts/${pathSegment(id)}`),
    sendDraft: (id) => call('gmail.drafts.send', 'drafts/send', { method: 'POST', body: { id: pathSegment(id) } }),
    deleteDraft: (id) => call('gmail.drafts.delete', `drafts/${pathSegment(id)}`, { method: 'DELETE' }),
    listDrafts: () => call('gmail.drafts.list', 'drafts?maxResults=1'),
  };
}

async function refreshAccessToken(client, refreshToken, fetchImpl) {
  const form = new URLSearchParams({
    client_id: client.id,
    client_secret: client.secret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });
  const { status, data } = await requestJson('oauth.token.refresh', TOKEN_URL, { method: 'POST', form, fetchImpl });
  if (!data || typeof data.access_token !== 'string') throw new ApiError('oauth.token.refresh', status, 'invalid_response');
  return { status, accessToken: data.access_token };
}

const revokeToken = (token, fetchImpl) =>
  requestJson('oauth.revoke', REVOKE_URL, { method: 'POST', form: new URLSearchParams({ token }), fetchImpl });

// ---- configuration ----

function loadConfig(env) {
  const config = {
    expectedSender: requireEnv('GMAIL_EXPECTED_SENDER', env),
    clientFile: requireEnv('GMAIL_CLIENT_FILE', env),
    tokenFile: requireEnv('GMAIL_TOKEN_FILE', env),
  };
  assertOutsideRepo(config.clientFile);
  assertOutsideRepo(config.tokenFile);
  return config;
}

function loadClient(clientFile) {
  const installed = (readJson(clientFile, 'OAuth client file') || {}).installed || {};
  if (typeof installed.client_id !== 'string' || !installed.client_id || typeof installed.client_secret !== 'string' || !installed.client_secret) {
    throw new CheckError('the OAuth client file must hold a desktop client (installed.client_id and installed.client_secret)');
  }
  return { id: installed.client_id, secret: installed.client_secret };
}

function loadToken(tokenFile) {
  const stored = readJson(tokenFile, 'token file') || {};
  if (typeof stored.refresh_token !== 'string' || !stored.refresh_token) throw new CheckError('the token file has no refresh_token');
  return stored;
}

const normalizeAddress = (value) => String(value).trim().toLowerCase();

// Returns the address of the authorized account. The address itself is never printed.
async function assertExpectedSender(ctx, gmail) {
  const profile = await gmail.getProfile();
  ctx.log(`gmail.getProfile: HTTP ${profile.status}`);
  const address = profile.data && profile.data.emailAddress;
  if (typeof address !== 'string' || normalizeAddress(address) !== normalizeAddress(ctx.config.expectedSender)) {
    throw new CheckError('authorized account does not match the expected sender');
  }
  return address;
}

async function openSession(ctx) {
  const stored = loadToken(ctx.config.tokenFile);
  const { status, accessToken } = await refreshAccessToken(ctx.client, stored.refresh_token, ctx.fetchImpl);
  ctx.log(`oauth.token.refresh: HTTP ${status}`);
  return { stored, gmail: createGmail(accessToken, ctx.fetchImpl) };
}

// ---- authorize ----

/**
 * Builds the Google OAuth 2.0 PKCE authorization URL restricted to `gmail.compose`.
 *
 * @param {{ clientId: string, redirectUri: string, challenge: string, state: string }} params - OAuth parameters.
 * @returns {string} Fully constructed authorization URL.
 */
function buildAuthUrl({ clientId, redirectUri, challenge, state }) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: COMPOSE_SCOPE,
    access_type: 'offline',
    prompt: 'consent select_account',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  });
  return `${AUTH_URL}?${params}`;
}

function reply(res, status, text) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
  res.end(text);
}

// An exception here never reaches runCli by itself: it becomes a rejection of the wait.
function handleCallback(req, res, expectedState, settle) {
  try {
    const { pathname, searchParams: params } = new URL(req.url, 'http://127.0.0.1');
    if (pathname !== '/' || (!params.get('code') && !params.get('error'))) return reply(res, 404, 'not found');
    if (params.get('state') !== expectedState) {
      reply(res, 400, 'state mismatch');
      return settle.reject(new CheckError('the authorization response had a wrong state; nothing was exchanged'));
    }
    if (params.get('error')) {
      reply(res, 200, 'Authorization was not granted. You can close this tab.');
      return settle.reject(new CheckError('authorization was denied'));
    }
    reply(res, 200, 'Authorization received. You can close this tab and return to the terminal.');
    return settle.resolve(params.get('code'));
  } catch (e) {
    settle.reject(e);
    try {
      res.statusCode = 500;
      res.setHeader('connection', 'close');
      res.end('error');
    } catch {
      // the connection is already gone
    }
    return undefined;
  }
}

// Stops listening at once. A reply still being written gets a short time to finish (every reply says
// "connection: close"); anything left after that is cut.
function closeServer(server) {
  return new Promise((resolve) => {
    const force = setTimeout(() => server.closeAllConnections(), CLOSE_GRACE_MS);
    server.close(() => {
      clearTimeout(force);
      resolve();
    });
    server.closeIdleConnections();
  });
}

function installInterrupt({ signals, flow, log, exit }) {
  const handler = () => {
    flow.signals += 1;
    if (flow.signals === 1) {
      flow.interrupted = true;
      flow.abort.abort();
      log('interrupted: closing the local listener and revoking anything already obtained');
      return;
    }
    log(MANUAL_REVOKE);
    exit(1);
  };
  SIGNAL_NAMES.forEach((name) => signals.on(name, handler));
  return () => SIGNAL_NAMES.forEach((name) => signals.off(name, handler));
}

function throwIfInterrupted(flow) {
  if (flow.interrupted) throw new CheckError('interrupted by signal');
}

function waitFor(promise, { flow, timeoutMs }) {
  let timer;
  let onAbort;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new CheckError('timed out waiting for the authorization')), timeoutMs);
    onAbort = () => reject(new CheckError('interrupted by signal'));
    if (flow.abort.signal.aborted) onAbort();
    else flow.abort.signal.addEventListener('abort', onAbort, { once: true });
  });
  guard.catch(() => {});
  return Promise.race([promise, guard]).finally(() => {
    clearTimeout(timer);
    flow.abort.signal.removeEventListener('abort', onAbort);
  });
}

// Listens on a free local port, prints the URL, and returns the authorization code and the redirect URI.
async function receiveCode(ctx, flow, { challenge, state }) {
  const settle = {};
  const result = new Promise((resolve, reject) => Object.assign(settle, { resolve, reject }));
  result.catch(() => {});
  const server = ctx.createServer((req, res) => handleCallback(req, res, state, settle));
  try {
    const port = await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });
    const redirectUri = `http://127.0.0.1:${port}`;
    throwIfInterrupted(flow);
    const url = buildAuthUrl({ clientId: ctx.client.id, redirectUri, challenge, state });
    ctx.log(`open this URL in a private window signed in only as the sender account: ${url}`);
    return { code: await waitFor(result, { flow, timeoutMs: ctx.authorizeTimeoutMs }), redirectUri };
  } finally {
    await closeServer(server);
  }
}

async function exchangeCode(ctx, { code, verifier, redirectUri }) {
  const form = new URLSearchParams({
    code,
    client_id: ctx.client.id,
    client_secret: ctx.client.secret,
    code_verifier: verifier,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  });
  const { status, data } = await requestJson('oauth.token.exchange', TOKEN_URL, { method: 'POST', form, fetchImpl: ctx.fetchImpl });
  ctx.log(`oauth.token.exchange: HTTP ${status}`);
  if (!data || (typeof data.access_token !== 'string' && typeof data.refresh_token !== 'string')) {
    throw new CheckError('the token response had no token');
  }
  return data;
}

function assertGrant(tokens) {
  const scopes = String(tokens.scope || '').split(/\s+/).filter(Boolean);
  if (scopes.length !== 1 || scopes[0] !== COMPOSE_SCOPE) throw new CheckError('the granted scope is not exactly gmail.compose');
  if (typeof tokens.access_token !== 'string' || !tokens.access_token) throw new CheckError('the token response had no access token');
  if (typeof tokens.refresh_token !== 'string' || !tokens.refresh_token) throw new CheckError('no refresh token was returned');
  const expiresIn = tokens.refresh_token_expires_in;
  if (expiresIn !== undefined && expiresIn !== null) {
    const seconds = Number.isFinite(expiresIn) ? ` (refresh_token_expires_in: ${expiresIn} s)` : '';
    throw new CheckError(`the refresh token expires${seconds}, so it was not saved: check that the publishing status of the OAuth consent screen is "In production"`);
  }
}

async function verifyAndSave(ctx, flow, tokens) {
  throwIfInterrupted(flow);
  assertGrant(tokens);
  await assertExpectedSender(ctx, createGmail(tokens.access_token, ctx.fetchImpl));
  throwIfInterrupted(flow);
  writePrivateJson(ctx.config.tokenFile, { refresh_token: tokens.refresh_token, obtained_at: ctx.now().toISOString() });
  ctx.log('token saved (permissions 0600)');
}

// The token was obtained but not saved: it must not stay valid.
async function revokeUnsaved(ctx, tokens) {
  const token = [tokens.refresh_token, tokens.access_token].find((value) => typeof value === 'string' && value);
  ctx.log('the token was not saved');
  const result = await attempt(() => revokeToken(token, ctx.fetchImpl));
  ctx.log(`revoke request: ${describe(result)}`);
  if (!result.ok) ctx.log(MANUAL_REVOKE);
}

const toSafeError = (e) => (e instanceof ApiError || e instanceof CheckError ? e : new CheckError(safeMessage(e)));

async function authorize(ctx) {
  if (fs.existsSync(ctx.config.tokenFile)) {
    throw new CheckError('a token file already exists: run revoke first so the old token is revoked, then run authorize again. If you cannot revoke, remove this app\'s access in the Google account settings and delete the token file by hand');
  }
  const verifier = ctx.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const state = ctx.randomBytes(16).toString('base64url');
  const flow = { interrupted: false, signals: 0, abort: new AbortController() };
  const uninstall = installInterrupt({ signals: ctx.signals, flow, log: ctx.log, exit: ctx.exit });
  let tokens = null;
  try {
    const { code, redirectUri } = await receiveCode(ctx, flow, { challenge, state });
    throwIfInterrupted(flow);
    tokens = await exchangeCode(ctx, { code, verifier, redirectUri });
    await verifyAndSave(ctx, flow, tokens);
    return 0;
  } catch (e) {
    if (tokens) await revokeUnsaved(ctx, tokens);
    throw toSafeError(e);
  } finally {
    uninstall();
  }
}

// ---- send ----

async function openSender(ctx) {
  const { gmail } = await openSession(ctx);
  const address = await assertExpectedSender(ctx, gmail);
  return { gmail, address };
}

async function createTestDraft(ctx, gmail, address) {
  const raw = buildRawMessage({
    from: { name: SENDER_NAME, address },
    to: address,
    subject: `[DEV] Phase 1 下書きの送信の検証 ${ctx.now().toISOString()}`,
    body: BODY_TEXT,
  });
  const { status, data } = await gmail.createDraft(raw);
  ctx.log(`gmail.drafts.create: HTTP ${status}`);
  return pathSegment(data && data.id);
}

// Only ever used on a draft this run made and that was not (knowingly) sent.
async function deleteOwnDraft(ctx, gmail, id) {
  const result = await attempt(() => gmail.deleteDraft(id));
  ctx.log(`gmail.drafts.delete: ${describe(result)}`);
  if (!result.ok) ctx.log('could not delete the test draft: delete it by hand from the Drafts folder of the sender account');
  return result.ok;
}

async function failFirstSend(ctx, gmail, id, first) {
  if (classifyFirstSend(first.status) === 'unknown') {
    ctx.log('the result of the first send is unknown. Do not send again: check the Sent folder (and Drafts) by hand');
    throw new CheckError('the first send has an unknown result; nothing was retried or deleted');
  }
  const deleted = await deleteOwnDraft(ctx, gmail, id);
  throw new CheckError(`the first send was rejected; the test draft ${deleted ? 'was deleted' : 'is still there'}`);
}

async function secondSendVerdict(ctx, gmail, second) {
  const classified = classifySecondSend(second);
  if (classified.verdict === 'pass' || classified.verdict === 'human') {
    const alive = await attempt(() => gmail.getProfile());
    ctx.log(`gmail.getProfile right after: ${describe(alive)}`);
    if (!alive.ok) return { verdict: 'undetermined', code: 1 };
  }
  return classified;
}

const NO_RERUN = "Do not run send or send --race again without the owner's approval";
const VERDICT_TEXT = {
  pass: 'PASS: the second send was refused with 404 notFound and the authenticated call right after it worked',
  fail: `FAIL: the second send succeeded, so a double send is possible. ${NO_RERUN}`,
  unknown: `UNKNOWN: the result of the second send is unknown, so it may have gone out. Do not run send again until a person has checked that the Sent folder does not hold two messages with the same subject. ${NO_RERUN}`,
  undetermined: `UNDETERMINED: one message was already sent. The second send failed with an authentication, permission or rate-limit error, or the call right after it failed; this is not a refusal as a duplicate, so the result does not show that a second send is refused. Remove the cause, get the owner's approval, then start again with a new draft. ${NO_RERUN}`,
  human: 'A person must decide: the second send was refused with a value that is not 404 notFound. Show these values to the owner',
};

async function sendInOrder(ctx, gmail, address) {
  const id = await createTestDraft(ctx, gmail, address);
  const before = await attempt(() => gmail.getDraft(id));
  ctx.log(`gmail.drafts.get before the send: ${describe(before)}`);
  if (!before.ok) {
    await deleteOwnDraft(ctx, gmail, id);
    throw new CheckError('the draft could not be read after it was created; nothing was sent');
  }
  const first = await attempt(() => gmail.sendDraft(id));
  ctx.log(`gmail.drafts.send 1: ${describe(first)}`);
  if (!first.ok) return failFirstSend(ctx, gmail, id, first);
  const labels = first.data && first.data.labelIds;
  if (!Array.isArray(labels) || !labels.includes('SENT')) {
    throw new CheckError('the first send succeeded but the message has no SENT label: check the Sent folder by hand; no second send was made');
  }
  const after = await attempt(() => gmail.getDraft(id));
  ctx.log(`gmail.drafts.get after the send: ${describe(after)}`);
  if (after.ok || after.status !== 404 || after.reason !== 'notFound') {
    ctx.log('UNDETERMINED: the draft did not disappear as expected, so no second send was made');
    return 1;
  }
  const second = await attempt(() => gmail.sendDraft(id));
  ctx.log(`gmail.drafts.send 2: ${describe(second)}`);
  const result = await secondSendVerdict(ctx, gmail, second);
  ctx.log(VERDICT_TEXT[result.verdict]);
  return result.code;
}

async function sendRace(ctx, gmail, address) {
  const id = await createTestDraft(ctx, gmail, address);
  ctx.log('race: sending the same draft twice at the same time');
  const results = await Promise.all([attempt(() => gmail.sendDraft(id)), attempt(() => gmail.sendDraft(id))]);
  results.forEach((r, i) => ctx.log(`gmail.drafts.send ${i + 1}: ${describe(r)}`));
  const successes = results.filter((r) => r.ok);
  ctx.log(`successes: ${successes.length}`);
  if (successes.length === 2) {
    ctx.log(`same message ID: ${successes[0].data && successes[0].data.id === (successes[1].data && successes[1].data.id) ? 'yes' : 'no'}`);
    ctx.log(`both sends succeeded: exclusive locking is required (a draft alone does not prevent a double send). ${NO_RERUN}`);
  }
  const failed = results.find((r) => !r.ok);
  let undetermined = false;
  if (successes.length === 1 && !(failed.status === 404 && failed.reason === 'notFound')) {
    ctx.log(`UNDETERMINED: the failed send was not 404 notFound, so the race does not show that a second send is refused. ${NO_RERUN}`);
    undetermined = true;
  }
  if (results.some((r) => !r.ok && classifyFirstSend(r.status) === 'unknown')) {
    ctx.log('at least one result is unknown. Do not send again: check the Sent folder by hand');
    return 1;
  }
  if (successes.length === 0) {
    await deleteOwnDraft(ctx, gmail, id);
    return 1;
  }
  return undetermined ? 1 : 0;
}

async function send(ctx) {
  const { gmail, address } = await openSender(ctx);
  return ctx.race ? sendRace(ctx, gmail, address) : sendInOrder(ctx, gmail, address);
}

// ---- refresh and revoke ----

function daysSince(isoText, now) {
  const then = Date.parse(isoText);
  return Number.isNaN(then) ? null : Math.floor((now.getTime() - then) / MS_PER_DAY);
}

async function refresh(ctx) {
  const { stored, gmail } = await openSession(ctx);
  const { status } = await gmail.listDrafts();
  ctx.log(`gmail.drafts.list: HTTP ${status}`);
  const days = daysSince(stored.obtained_at, ctx.now());
  ctx.log(`token age: ${days === null ? 'unknown' : days} days since obtained_at`);
  if (days === null || days < MIN_DAYS_FOR_V13) {
    ctx.log(`not yet usable for the V-13 judgement (needs ${MIN_DAYS_FOR_V13} days or more since obtained_at)`);
  }
  return 0;
}

// True only when the refresh token is refused with invalid_grant. A token that still works is retried a few times,
// because the revoke can take a while to apply; any other failure says nothing and counts as not confirmed.
async function confirmUnusable(ctx, refreshToken) {
  for (let i = 1; i <= REVOKE_CHECK_ATTEMPTS; i += 1) {
    const result = await attempt(() => refreshAccessToken(ctx.client, refreshToken, ctx.fetchImpl));
    ctx.log(`refresh after revoke: ${describe(result)}`);
    if (!result.ok) return result.status === 400 && result.reason === 'invalid_grant';
    if (i < REVOKE_CHECK_ATTEMPTS) await ctx.sleep(REVOKE_CHECK_INTERVAL_MS);
  }
  return false;
}

async function revoke(ctx) {
  const stored = loadToken(ctx.config.tokenFile);
  const request = await attempt(() => revokeToken(stored.refresh_token, ctx.fetchImpl));
  ctx.log(`revoke request: ${describe(request)}`);
  if (!(await confirmUnusable(ctx, stored.refresh_token))) {
    throw new CheckError('could not confirm that the token stopped working; the token file was kept. Run revoke again or remove the access by hand');
  }
  try {
    fs.rmSync(ctx.config.tokenFile, { force: true });
  } catch {
    throw new CheckError('the token no longer works but the token file could not be deleted: delete it by hand');
  }
  ctx.log(`${request.ok ? '' : 'the revoke request failed, but '}the token no longer works and the token file was deleted`);
  return 0;
}

const HANDLERS = { authorize, send, refresh, revoke };

/**
 * Runs the `gmail-draft-check` CLI subcommand (`authorize`, `send`, `refresh`, or `revoke`).
 *
 * @param {string[]} argv - Command-line arguments.
 * @param {Record<string, unknown>} [overrides={}] - Optional dependency overrides for testing.
 * @returns {Promise<number>} Process exit code (`0` on pass, `1` on fail/unknown, `2` for human review).
 * @throws {CheckError|ApiError} On validation, OAuth, or Gmail API failures.
 */
async function main(argv, overrides = {}) {
  const deps = {
    env: process.env,
    fetchImpl: fetch,
    now: () => new Date(),
    sleep: (ms) => delay(ms),
    log: (message) => process.stdout.write(`[${NAME}] ${message}\n`),
    signals: process,
    exit: (code) => process.exit(code),
    createServer: (handler) => http.createServer(handler),
    randomBytes: crypto.randomBytes,
    authorizeTimeoutMs: AUTHORIZE_TIMEOUT_MS,
    ...overrides,
  };
  const { cmd, race } = parseArgv(argv);
  const config = loadConfig(deps.env);
  const client = loadClient(config.clientFile);
  return HANDLERS[cmd]({ ...deps, config, client, race });
}

if (require.main === module) {
  runCli(NAME, main);
}

module.exports = { parseArgv, buildAuthUrl, buildRawMessage, classifyFirstSend, classifySecondSend, main };
