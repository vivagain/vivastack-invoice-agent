'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { CheckError, runCli } = require('./common');
const {
  parseArgv,
  buildAuthUrl,
  buildRawMessage,
  classifyFirstSend,
  classifySecondSend,
  main,
} = require('./gmail-draft-check');

// Every value below is a made-up marker. The tests check that none of them is ever printed.
const CLIENT_ID = 'clientIdSECRET.apps.example.test';
const CLIENT_SECRET = 'clientSecretSECRET';
const REFRESH = 'refreshTokenSECRET';
const AUTH_CODE = 'authCodeSECRET';
const PROFILE_EMAIL = 'sender@example.test';
const EXPECTED_SENDER = '  Sender@Example.TEST ';
const COMPOSE = 'https://www.googleapis.com/auth/gmail.compose';
const NOW = new Date('2026-12-23T00:00:00.000Z');
const SECRETS = [CLIENT_SECRET, REFRESH, AUTH_CODE, PROFILE_EMAIL, 'accessTokenSECRET', 'draftIdSECRET', 'msgIdSECRET'];

const json = (status, value) => new Response(value === undefined ? null : JSON.stringify(value), { status });
const apiError = (status, reason, rpcStatus = 'ERROR') =>
  json(status, { error: { code: status, errors: [{ reason }], status: rpcStatus } });
const oauthError = (status, error) => json(status, { error, error_description: `detail about ${PROFILE_EMAIL}` });

// ---- a small stateful Google: OAuth endpoints and the Gmail drafts API ----

function fakeGoogle({ hook, profileEmail = PROFILE_EMAIL, codeResponse } = {}) {
  const g = {
    calls: [],
    counters: {},
    validRefresh: new Set([REFRESH]),
    accessTokens: new Set(),
    drafts: new Map(),
    sentMessages: 0,
    profileEmail,
    challenge: null,
    redirectUri: null,
    issued: 0,
    codeResponse: codeResponse || {
      access_token: 'accessTokenSECRET-code',
      refresh_token: REFRESH,
      scope: COMPOSE,
      token_type: 'Bearer',
    },
  };
  const count = (kind) => {
    g.counters[kind] = (g.counters[kind] || 0) + 1;
    return g.counters[kind];
  };
  const kinds = () => g.calls.map((c) => c.kind);

  function token(form) {
    if (form.get('client_id') !== CLIENT_ID || form.get('client_secret') !== CLIENT_SECRET) {
      return oauthError(401, 'invalid_client');
    }
    if (form.get('grant_type') === 'refresh_token') {
      if (!g.validRefresh.has(form.get('refresh_token'))) return oauthError(400, 'invalid_grant');
      g.issued += 1;
      const access = `accessTokenSECRET-${g.issued}`;
      g.accessTokens.add(access);
      return json(200, { access_token: access, expires_in: 3599, token_type: 'Bearer', scope: COMPOSE });
    }
    const expected = crypto.createHash('sha256').update(form.get('code_verifier') || '').digest('base64url');
    if (form.get('grant_type') !== 'authorization_code' || form.get('code') !== AUTH_CODE) return oauthError(400, 'invalid_grant');
    if (!g.challenge || expected !== g.challenge) return oauthError(400, 'invalid_grant');
    if (form.get('redirect_uri') !== g.redirectUri) return oauthError(400, 'redirect_uri_mismatch');
    g.accessTokens.add(g.codeResponse.access_token);
    return json(200, g.codeResponse);
  }

  function revokeRoute(form) {
    const value = form.get('token');
    if (g.validRefresh.has(value)) {
      g.validRefresh.delete(value);
      return json(200, {});
    }
    return g.accessTokens.has(value) ? json(200, {}) : oauthError(400, 'invalid_token');
  }

  function gmail(kind, rest, init, id) {
    const authorization = init.headers && init.headers.authorization;
    if (!authorization || !g.accessTokens.has(authorization.replace(/^Bearer /, ''))) {
      return apiError(401, 'authError', 'UNAUTHENTICATED');
    }
    const missing = () => apiError(404, 'notFound', 'NOT_FOUND');
    switch (kind) {
      case 'profile':
        return json(200, { emailAddress: g.profileEmail, messagesTotal: 1 });
      case 'draft-create': {
        const body = JSON.parse(init.body);
        if (!body.message || typeof body.message.raw !== 'string') return apiError(400, 'invalidArgument', 'INVALID_ARGUMENT');
        const draftId = `draftIdSECRET${count('draft-id')}`;
        g.drafts.set(draftId, body.message.raw);
        return json(200, { id: draftId, message: { id: `msgIdSECRET-d${g.drafts.size}` } });
      }
      case 'draft-get':
        return g.drafts.has(id) ? json(200, { id }) : missing();
      case 'draft-delete':
        return g.drafts.delete(id) ? json(204) : missing();
      case 'draft-send': {
        const draftId = JSON.parse(init.body).id;
        if (!g.drafts.has(draftId)) return missing();
        g.drafts.delete(draftId);
        g.sentMessages += 1;
        return json(200, { id: `msgIdSECRET${g.sentMessages}`, threadId: 'threadSECRET', labelIds: ['SENT'] });
      }
      case 'draft-list':
        return json(200, { resultSizeEstimate: 0 });
      default:
        throw new Error(`unrouted ${rest}`);
    }
  }

  function classify(url, init) {
    const u = new URL(url);
    if (url.startsWith('https://oauth2.googleapis.com/token')) return { kind: init.body.get('grant_type') === 'refresh_token' ? 'token-refresh' : 'token-code' };
    if (url.startsWith('https://oauth2.googleapis.com/revoke')) return { kind: 'revoke' };
    const m = u.pathname.match(/^\/gmail\/v1\/users\/me\/(.*)$/);
    if (u.host !== 'gmail.googleapis.com' || !m) throw new Error(`unexpected request: ${u.host}`);
    const [first, second] = m[1].split('/');
    const method = init.method || 'GET';
    if (first === 'profile') return { kind: 'profile' };
    if (first === 'drafts' && second === 'send') return { kind: 'draft-send' };
    if (first === 'drafts' && !second) return { kind: method === 'POST' ? 'draft-create' : 'draft-list' };
    return { kind: method === 'DELETE' ? 'draft-delete' : 'draft-get', id: decodeURIComponent(second), rest: m[1] };
  }

  async function fetchImpl(url, init = {}) {
    const { kind, id, rest } = classify(url, init);
    const n = count(kind);
    g.calls.push({ kind, n, url, init, id });
    const hooked = hook && (await hook({ kind, n, init, g, id }));
    if (hooked) return hooked;
    if (kind === 'token-refresh' || kind === 'token-code') return token(init.body);
    if (kind === 'revoke') return revokeRoute(init.body);
    return gmail(kind, rest, init, id);
  }

  return { g, fetchImpl, kinds };
}

// ---- harness ----

function setup({ hook, profileEmail, codeResponse, overrides = {}, writeToken = true, writeClient = true } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'phase1-gmail-')));
  const clientFile = path.join(dir, 'client.json');
  const tokenFile = path.join(dir, 'secrets', 'token.json');
  if (writeClient) fs.writeFileSync(clientFile, JSON.stringify({ installed: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET } }));
  if (writeToken) {
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
    fs.writeFileSync(tokenFile, JSON.stringify({ refresh_token: REFRESH, obtained_at: '2026-12-15T00:00:00.000Z' }));
  }
  const google = fakeGoogle({ hook, profileEmail, codeResponse });
  const lines = [];
  const sleeps = [];
  const exits = [];
  const signals = new EventEmitter();
  const urlSeen = Promise.withResolvers();
  const t = {
    dir,
    clientFile,
    tokenFile,
    ...google,
    lines,
    sleeps,
    exits,
    signals,
    urlSeen: urlSeen.promise,
    env: { GMAIL_EXPECTED_SENDER: EXPECTED_SENDER, GMAIL_CLIENT_FILE: clientFile, GMAIL_TOKEN_FILE: tokenFile },
    done: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
  t.deps = {
    env: t.env,
    fetchImpl: google.fetchImpl,
    now: () => NOW,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    log: (line) => {
      lines.push(line);
      const url = String(line).match(/https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\S*/);
      if (url) urlSeen.resolve(url[0]);
    },
    signals,
    exit: (code) => exits.push(code),
    authorizeTimeoutMs: 5000,
    ...overrides,
  };
  t.run = (...argv) => main(argv, t.deps);
  t.output = () => lines.join('\n');
  // The authorization URL is printed on purpose, so it is left out of the leak checks.
  t.safeOutput = () => lines.filter((l) => !String(l).includes('accounts.google.com/o/oauth2')).join('\n');
  t.tokenFileText = () => (fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf8') : null);
  return t;
}

async function outcome(promise) {
  try {
    return { code: await promise, error: null };
  } catch (e) {
    return { code: Number.isInteger(e && e.exitCode) ? e.exitCode : 1, error: e };
  }
}

function assertNoSecrets(text, allow = []) {
  for (const secret of SECRETS.filter((s) => !allow.includes(s))) {
    assert.ok(!text.includes(secret), `output must not contain ${secret}`);
  }
}

const NO_RERUN_TEXT = "Do not run send or send --race again without the owner's approval";

// One message is already sent when the second result cannot be judged: the output must say so and not read as a duplicate rejection.
function assertUndeterminedAfterOneSend(text) {
  assert.match(text, /one message was already sent/);
  assert.match(text, /not a refusal as a duplicate/);
  assert.match(text, /get the owner's approval, then start again with a new draft/);
  assert.ok(!/was refused, but/.test(text), 'must not call the failure a refusal');
  assert.ok(text.includes(NO_RERUN_TEXT));
}

const decodeRaw = (raw) => Buffer.from(raw, 'base64url').toString('utf8');

function decodeWords(headerValue) {
  const words = [...headerValue.matchAll(/=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/g)];
  return words.map((w) => Buffer.from(w[1], 'base64').toString('utf8')).join('');
}

// ---- pure functions ----

test('parseArgv: accepts the four subcommands and send --race only', () => {
  assert.deepEqual(parseArgv(['authorize']), { cmd: 'authorize', race: false });
  assert.deepEqual(parseArgv(['send']), { cmd: 'send', race: false });
  assert.deepEqual(parseArgv(['send', '--race']), { cmd: 'send', race: true });
  assert.deepEqual(parseArgv(['refresh']), { cmd: 'refresh', race: false });
  assert.deepEqual(parseArgv(['revoke']), { cmd: 'revoke', race: false });
});

test('parseArgv: rejects unknown subcommands, a missing one and extra arguments (no way to set a recipient)', () => {
  for (const argv of [[], ['nope'], ['send', '--to', 'x@example.test'], ['send', '--race', 'x'], ['refresh', '--race'], ['authorize', 'x']]) {
    assert.throws(() => parseArgv(argv), (e) => e instanceof CheckError && /usage/.test(e.message), JSON.stringify(argv));
  }
});

test('buildAuthUrl: only gmail.compose, S256, state, offline, consent select_account, and no login_hint', () => {
  const url = new URL(buildAuthUrl({ clientId: CLIENT_ID, redirectUri: 'http://127.0.0.1:5555', challenge: 'chal', state: 'st' }));
  assert.equal(`${url.origin}${url.pathname}`, 'https://accounts.google.com/o/oauth2/v2/auth');
  const p = url.searchParams;
  assert.equal(p.get('response_type'), 'code');
  assert.equal(p.get('scope'), COMPOSE);
  assert.equal(p.get('access_type'), 'offline');
  assert.equal(p.get('prompt'), 'consent select_account');
  assert.equal(p.get('code_challenge_method'), 'S256');
  assert.equal(p.get('code_challenge'), 'chal');
  assert.equal(p.get('state'), 'st');
  assert.equal(p.get('client_id'), CLIENT_ID);
  assert.equal(p.get('redirect_uri'), 'http://127.0.0.1:5555');
  assert.ok(!p.has('login_hint'));
  assert.ok(!url.href.includes('@'));
});

test('buildRawMessage: headers decode back, the body is base64 and the whole is base64url', () => {
  const raw = buildRawMessage({
    from: { name: '株式会社VivaStack', address: 'from@example.test' },
    to: 'to@example.test',
    subject: '[DEV] Phase 1 下書きの送信の検証 2026-12-23T00:00:00.000Z',
    body: 'これは検証のメールです。',
  });
  assert.match(raw, /^[A-Za-z0-9_-]+$/);
  const [head, ...bodyParts] = decodeRaw(raw).split('\r\n\r\n');
  const unfolded = head.replace(/\r\n[ \t]/g, ' ');
  const header = (name) => unfolded.split('\r\n').find((l) => l.startsWith(`${name}:`)).slice(name.length + 1).trim();
  assert.equal(decodeWords(header('Subject')), '[DEV] Phase 1 下書きの送信の検証 2026-12-23T00:00:00.000Z'.replace(/ /g, ' '));
  assert.equal(decodeWords(header('From')), '株式会社VivaStack');
  assert.match(header('From'), /<from@example\.test>$/);
  assert.equal(header('To'), 'to@example.test');
  assert.equal(header('MIME-Version'), '1.0');
  assert.match(header('Content-Type'), /text\/plain; charset=UTF-8/);
  assert.equal(header('Content-Transfer-Encoding'), 'base64');
  assert.equal(Buffer.from(bodyParts.join('\r\n\r\n').replace(/\s+/g, ''), 'base64').toString('utf8'), 'これは検証のメールです。');
});

test('buildRawMessage: a long Japanese subject is split on character boundaries into words of at most 75 characters', () => {
  const subject = 'あいうえおかきくけこ'.repeat(12);
  const text = decodeRaw(buildRawMessage({ from: { name: 'x', address: 'a@example.test' }, to: 'b@example.test', subject, body: 'b' }));
  const line = text.split('\r\n\r\n')[0].replace(/\r\n[ \t]/g, '\u0000').split('\r\n').find((l) => l.startsWith('Subject:'));
  const words = line.slice('Subject:'.length).trim().split('\u0000');
  assert.ok(words.length > 1);
  for (const word of words) {
    assert.ok(word.length <= 75, `word of ${word.length} characters`);
    assert.match(word, /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
  }
  assert.equal(decodeWords(line), subject);
});

test('buildRawMessage: an ASCII subject is kept readable', () => {
  const text = decodeRaw(buildRawMessage({ from: { name: 'Viva', address: 'a@example.test' }, to: 'b@example.test', subject: 'Hello', body: 'b' }));
  assert.match(text, /\r\nSubject: Hello\r\n/);
});

test('buildRawMessage: a line break in any header value is rejected', () => {
  const ok = { from: { name: 'x', address: 'a@example.test' }, to: 'b@example.test', subject: 's', body: 'b' };
  for (const bad of [
    { ...ok, subject: 'a\nBcc: evil@example.test' },
    { ...ok, subject: 'a\r\nb' },
    { ...ok, to: 'b@example.test\nBcc: evil@example.test' },
    { ...ok, from: { name: 'x\ny', address: 'a@example.test' } },
    { ...ok, from: { name: 'x', address: 'a@example.test\r\nBcc: e@example.test' } },
  ]) {
    assert.throws(() => buildRawMessage(bad), (e) => e instanceof CheckError && !e.message.includes('evil'));
  }
});

test('classifyFirstSend: unknown results are never retried; other 4xx are firm rejections', () => {
  for (const status of [0, 408, 500, 502, 503, 504]) assert.equal(classifyFirstSend(status), 'unknown', String(status));
  for (const status of [400, 401, 403, 404, 409, 429]) assert.equal(classifyFirstSend(status), 'rejected', String(status));
});

test('classifySecondSend: only 404 notFound passes; 2xx fails; a refusal that sent nothing is undetermined, no answer is unknown; other 4xx go to a person', () => {
  assert.deepEqual(classifySecondSend({ ok: false, status: 404, reason: 'notFound' }), { verdict: 'pass', code: 0 });
  assert.equal(classifySecondSend({ ok: true, status: 200 }).verdict, 'fail');
  assert.equal(classifySecondSend({ ok: true, status: 200 }).code, 1);
  for (const status of [401, 403, 429]) {
    assert.deepEqual(classifySecondSend({ ok: false, status, reason: 'x' }), { verdict: 'undetermined', code: 1 }, String(status));
  }
  for (const status of [0, 408, 500, 503]) {
    assert.deepEqual(classifySecondSend({ ok: false, status, reason: 'x' }), { verdict: 'unknown', code: 1 }, String(status));
  }
  assert.deepEqual(classifySecondSend({ ok: false, status: 400, reason: 'failedPrecondition' }), { verdict: 'human', code: 2 });
  assert.deepEqual(classifySecondSend({ ok: false, status: 404, reason: 'other' }), { verdict: 'human', code: 2 });
  assert.deepEqual(classifySecondSend({ ok: false, status: 409, reason: 'x' }), { verdict: 'human', code: 2 });
});

// ---- entry point ----

test('main: an unknown subcommand shows the usage and touches nothing', async () => {
  const t = setup();
  const r = await outcome(t.run('nope'));
  t.done();
  assert.equal(r.code, 1);
  assert.match(r.error.message, /usage/);
  assert.equal(t.g.calls.length, 0);
});

test('main: missing environment variables are named, and the file paths must be outside the repo', async () => {
  const t = setup();
  for (const name of ['GMAIL_EXPECTED_SENDER', 'GMAIL_CLIENT_FILE', 'GMAIL_TOKEN_FILE']) {
    const env = { ...t.env, [name]: '' };
    const r = await outcome(main(['refresh'], { ...t.deps, env }));
    assert.match(r.error.message, new RegExp(name), name);
  }
  const insideClient = await outcome(main(['refresh'], { ...t.deps, env: { ...t.env, GMAIL_CLIENT_FILE: __filename } }));
  assert.match(insideClient.error.message, /outside the repository/);
  const insideToken = await outcome(main(['refresh'], { ...t.deps, env: { ...t.env, GMAIL_TOKEN_FILE: path.join(__dirname, 'token.json') } }));
  assert.match(insideToken.error.message, /outside the repository/);
  t.done();
  assert.equal(t.g.calls.length, 0);
});

test('main: a client file without installed.client_id and client_secret fails without printing its content', async () => {
  const t = setup();
  fs.writeFileSync(t.clientFile, JSON.stringify({ web: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET } }));
  const r = await outcome(t.run('refresh'));
  t.done();
  assert.equal(r.code, 1);
  assert.ok(!r.error.message.includes(CLIENT_ID) && !r.error.message.includes(CLIENT_SECRET));
  assert.equal(t.g.calls.length, 0);
});

// ---- authorize ----

// Starts authorize, waits for the URL, and calls the local callback like the browser would.
async function authorizeWith(t, query = (params) => ({ code: AUTH_CODE, state: params.get('state') }), { setChallenge = true } = {}) {
  const running = outcome(t.run('authorize'));
  const url = new URL(await Promise.race([t.urlSeen, running.then(() => null)]));
  if (setChallenge) t.g.challenge = url.searchParams.get('code_challenge');
  t.g.redirectUri = url.searchParams.get('redirect_uri');
  const redirect = new URL(url.searchParams.get('redirect_uri'));
  const callback = new URL(redirect.origin);
  callback.search = new URLSearchParams(query(url.searchParams)).toString();
  const browser = await fetch(callback);
  const text = await browser.text();
  return { result: await running, browser, text, redirect };
}

async function assertClosed(redirect) {
  await assert.rejects(fetch(redirect.origin), 'the local server must be closed');
}

test('authorize: a full run through main saves only refresh_token and obtained_at as 0600 and prints no secret', async () => {
  const t = setup({ writeToken: false });
  const { result, browser, text, redirect } = await authorizeWith(t);
  assert.equal(result.error, null, result.error && result.error.message);
  assert.equal(result.code, 0);
  assert.equal(browser.status, 200);
  assert.ok(!text.includes(AUTH_CODE));
  const saved = JSON.parse(t.tokenFileText());
  assert.deepEqual(saved, { refresh_token: REFRESH, obtained_at: NOW.toISOString() });
  assert.equal(fs.statSync(t.tokenFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(t.tokenFile)).mode & 0o777, 0o700);
  assertNoSecrets(t.safeOutput());
  assertNoSecrets(text);
  assert.ok(t.kinds().includes('token-code'));
  assert.ok(!t.kinds().includes('revoke'));
  const exchange = t.g.calls.find((c) => c.kind === 'token-code').init.body;
  assert.equal(exchange.get('grant_type'), 'authorization_code');
  assert.equal(exchange.get('client_id'), CLIENT_ID);
  assert.equal(exchange.get('client_secret'), CLIENT_SECRET);
  assert.ok(exchange.get('redirect_uri').startsWith('http://127.0.0.1:'));
  await assertClosed(redirect);
  assert.equal(t.signals.listenerCount('SIGINT') + t.signals.listenerCount('SIGTERM') + t.signals.listenerCount('SIGHUP'), 0);
  t.done();
});

test('authorize: a refresh token with an expiry is revoked, not saved, and the publishing status is to be checked', async () => {
  const t = setup({
    writeToken: false,
    codeResponse: { access_token: 'accessTokenSECRET-code', refresh_token: REFRESH, scope: COMPOSE, refresh_token_expires_in: 604799 },
  });
  const { result } = await authorizeWith(t);
  assert.equal(result.code, 1);
  assert.equal(t.tokenFileText(), null);
  assert.equal(t.g.calls.find((c) => c.kind === 'revoke').init.body.get('token'), REFRESH);
  assert.match(result.error.message, /refresh_token_expires_in: 604799 s/);
  assert.match(result.error.message, /In production/);
  assert.ok(!t.kinds().includes('profile'), 'the token is not used once it is known to expire');
  assertNoSecrets(t.safeOutput());
  assertNoSecrets(result.error.message);
  t.done();
});

test('authorize: a token file that already exists is refused first, with no listener, no URL and no call; revoke comes first', async () => {
  const t = setup();
  const before = t.tokenFileText();
  const r = await outcome(t.run('authorize'));
  assert.equal(r.code, 1);
  assert.match(r.error.message, /run revoke first/);
  assert.match(r.error.message, /cannot revoke.*remove this app's access in the Google account settings.*delete the token file by hand/);
  assert.equal(t.lines.length, 0, 'no URL is printed');
  assert.equal(t.g.calls.length, 0);
  assert.equal(t.tokenFileText(), before, 'the old token file is untouched');
  assert.equal(t.signals.listenerCount('SIGINT'), 0);
  t.done();
});

test('authorize: a signal after the code was received and before the exchange stops without exchanging', async () => {
  const t = setup({
    writeToken: false,
    overrides: {
      createServer: (handler) =>
        http.createServer((req, res) => {
          res.on('finish', () => t.signals.emit('SIGINT'));
          handler(req, res);
        }),
    },
  });
  const { result } = await authorizeWith(t);
  assert.equal(result.code, 1);
  assert.match(result.error.message, /interrupted by signal/);
  assert.ok(!t.kinds().includes('token-code'), 'no exchange after the interrupt');
  assert.equal(t.tokenFileText(), null);
  t.done();
});

test('authorize: the exchange sends the very redirect_uri of the authorization URL (the fake Google compares the strings)', async () => {
  const t = setup({ writeToken: false });
  const { result } = await authorizeWith(t);
  assert.equal(result.code, 0);
  const url = new URL(t.lines.map((l) => String(l).match(/https:\/\/accounts\.google\.com\S*/)).find(Boolean)[0]);
  assert.equal(t.g.calls.find((c) => c.kind === 'token-code').init.body.get('redirect_uri'), url.searchParams.get('redirect_uri'));
  t.done();
});

test('authorize: a sender that differs only in case and surrounding spaces is accepted', async () => {
  const t = setup({ writeToken: false, profileEmail: 'SENDER@example.test' });
  const { result } = await authorizeWith(t);
  assert.equal(result.code, 0);
  assert.ok(t.tokenFileText());
  t.done();
});

test('authorize: a state mismatch is refused, nothing is exchanged and nothing is saved', async () => {
  const t = setup({ writeToken: false });
  const { result, browser, redirect } = await authorizeWith(t, () => ({ code: AUTH_CODE, state: 'wrong' }));
  assert.equal(result.code, 1);
  assert.match(result.error.message, /state/);
  assert.equal(browser.status, 400);
  assert.ok(!t.kinds().includes('token-code'));
  assert.equal(t.tokenFileText(), null);
  await assertClosed(redirect);
  t.done();
});

test('authorize: a denied consent fails without an exchange', async () => {
  const t = setup({ writeToken: false });
  const { result } = await authorizeWith(t, (params) => ({ error: 'access_denied', state: params.get('state') }));
  assert.equal(result.code, 1);
  assert.match(result.error.message, /denied/);
  assert.ok(!t.kinds().includes('token-code'));
  t.done();
});

test('authorize: requests without a code (a favicon, a probe) do not end the wait', async () => {
  const t = setup({ writeToken: false });
  const running = outcome(t.run('authorize'));
  const url = new URL(await t.urlSeen);
  t.g.challenge = url.searchParams.get('code_challenge');
  t.g.redirectUri = url.searchParams.get('redirect_uri');
  const origin = new URL(url.searchParams.get('redirect_uri')).origin;
  assert.equal((await fetch(`${origin}/favicon.ico`)).status, 404);
  const ok = await fetch(`${origin}/?code=${AUTH_CODE}&state=${url.searchParams.get('state')}`);
  await ok.text();
  assert.equal((await running).code, 0);
  t.done();
});

for (const [label, response] of [
  ['a broader scope', { access_token: 'accessTokenSECRET-code', refresh_token: REFRESH, scope: `${COMPOSE} https://mail.google.com/` }],
  ['no access_token but a refresh_token', { refresh_token: REFRESH, scope: COMPOSE }],
  ['no refresh_token', { access_token: 'accessTokenSECRET-code', scope: COMPOSE }],
  ['an unrelated scope', { access_token: 'accessTokenSECRET-code', refresh_token: REFRESH, scope: 'https://www.googleapis.com/auth/gmail.readonly' }],
]) {
  test(`authorize: ${label} is not saved and the token is revoked`, async () => {
    const t = setup({ writeToken: false, codeResponse: response });
    const { result } = await authorizeWith(t);
    assert.equal(result.code, 1);
    assert.equal(t.tokenFileText(), null);
    const revoke = t.g.calls.find((c) => c.kind === 'revoke');
    assert.ok(revoke, 'revoke must be called');
    assert.equal(revoke.init.body.get('token'), response.refresh_token || response.access_token);
    assert.match(t.output(), /revoke request: HTTP 200/);
    assertNoSecrets(t.safeOutput());
    assertNoSecrets(result.error.message);
    t.done();
  });
}

test('authorize: a different sender is not saved, is revoked, and the address is not printed', async () => {
  const t = setup({ writeToken: false, profileEmail: 'someone.else@example.test' });
  const { result } = await authorizeWith(t);
  assert.equal(result.code, 1);
  assert.equal(result.error.message.includes('authorized account does not match the expected sender'), true);
  assert.equal(t.tokenFileText(), null);
  assert.ok(t.kinds().includes('revoke'));
  const everything = `${t.output()}\n${result.error.message}`;
  assert.ok(!everything.includes('someone.else') && !everything.includes('sender@example.test'));
  t.done();
});

test('authorize: when the revoke also fails, the person is told to remove the app from the Google account', async () => {
  const t = setup({
    writeToken: false,
    codeResponse: { access_token: 'accessTokenSECRET-code', refresh_token: REFRESH, scope: 'https://mail.google.com/' },
    hook: ({ kind }) => (kind === 'revoke' ? apiError(503, 'backendError') : undefined),
  });
  const { result } = await authorizeWith(t);
  assert.equal(result.code, 1);
  assert.match(t.output(), /revoke request: HTTP 503/);
  assert.match(t.output(), /Third-party apps/i);
  assert.ok(!/was revoked|has been revoked/.test(t.output()), 'must not claim a revoke that was not confirmed');
  t.done();
});

test('authorize: a failure to save revokes the token and hides the cause', async () => {
  const t = setup({ writeToken: false });
  fs.writeFileSync(path.join(t.dir, 'secrets'), 'a file where a directory is needed');
  const { result } = await authorizeWith(t);
  assert.equal(result.code, 1);
  assert.ok(t.kinds().includes('revoke'));
  assert.ok(!result.error.message.includes(t.dir));
  assertNoSecrets(result.error.message);
  t.done();
});

test('authorize: an exception in the HTTP callback fails through safeMessage and does not reach the browser', async () => {
  const leak = `boom ${REFRESH} ${PROFILE_EMAIL}`;
  const t = setup({
    writeToken: false,
    overrides: {
      createServer: (handler) =>
        http.createServer((req, res) => {
          Object.defineProperty(req, 'url', {
            get() {
              throw new Error(leak);
            },
          });
          handler(req, res);
        }),
    },
  });
  const running = outcome(t.run('authorize'));
  const url = new URL(await t.urlSeen);
  const origin = new URL(url.searchParams.get('redirect_uri')).origin;
  const browser = await fetch(`${origin}/?code=${AUTH_CODE}&state=${url.searchParams.get('state')}`);
  const text = await browser.text();
  const result = await running;
  assert.equal(result.code, 1);
  assert.equal(result.error.message, 'unexpected error: Error');
  assert.ok(!text.includes('boom') && !text.includes(REFRESH));
  assert.ok(!t.kinds().includes('token-code'));
  t.done();
});

test('authorize: the wait ends after the timeout and the port is closed', async () => {
  const t = setup({ writeToken: false, overrides: { authorizeTimeoutMs: 40 } });
  const running = outcome(t.run('authorize'));
  const url = new URL(await t.urlSeen);
  const result = await running;
  assert.equal(result.code, 1);
  assert.match(result.error.message, /timed out/);
  await assertClosed(new URL(url.searchParams.get('redirect_uri')));
  assert.equal(t.signals.listenerCount('SIGINT'), 0);
  assert.equal(t.g.calls.length, 0);
  t.done();
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  test(`authorize: ${signal} while waiting closes the port and leaves nothing behind`, async () => {
    const t = setup({ writeToken: false });
    const running = outcome(t.run('authorize'));
    const url = new URL(await t.urlSeen);
    t.signals.emit(signal);
    const result = await running;
    assert.equal(result.code, 1);
    assert.match(result.error.message, /interrupted by signal/);
    await assertClosed(new URL(url.searchParams.get('redirect_uri')));
    assert.equal(t.tokenFileText(), null);
    assert.equal(t.g.calls.length, 0);
    assert.equal(t.signals.listenerCount(signal), 0);
    t.done();
  });
}

test('authorize: a signal during the code exchange revokes the token it got and does not save it', async () => {
  let t;
  t = setup({
    writeToken: false,
    hook: ({ kind, n }) => {
      if (kind === 'token-code' && n === 1) t.signals.emit('SIGINT');
    },
  });
  const { result } = await authorizeWith(t);
  assert.equal(result.code, 1);
  assert.match(result.error.message, /interrupted by signal/);
  assert.equal(t.tokenFileText(), null);
  assert.ok(t.kinds().includes('revoke'));
  assert.ok(!t.kinds().includes('profile'), 'no further call is made with the token');
  assert.match(t.output(), /revoke request: HTTP 200/);
  assert.equal(t.exits.length, 0);
  assert.equal(t.signals.listenerCount('SIGINT'), 0);
  t.done();
});

test('authorize: a signal during the sender check revokes too, and a second signal shows the manual steps and exits', async () => {
  let t;
  t = setup({
    writeToken: false,
    hook: ({ kind }) => {
      if (kind === 'profile') {
        t.signals.emit('SIGTERM');
        t.signals.emit('SIGTERM');
      }
    },
  });
  const { result } = await authorizeWith(t);
  assert.equal(result.code, 1);
  assert.equal(t.tokenFileText(), null);
  assert.ok(t.kinds().includes('revoke'));
  assert.deepEqual(t.exits, [1]);
  assert.match(t.output(), /Third-party apps/i);
  t.done();
});

test('authorize: a second signal while waiting shows the manual steps and exits at once', async () => {
  const t = setup({ writeToken: false });
  const running = outcome(t.run('authorize'));
  await t.urlSeen;
  t.signals.emit('SIGINT');
  t.signals.emit('SIGINT');
  const result = await running;
  assert.equal(result.code, 1);
  assert.deepEqual(t.exits, [1]);
  assert.match(t.output(), /Third-party apps/i);
  t.done();
});

test('authorize: a client file inside the repository stops before anything is opened', async () => {
  const t = setup({ writeToken: false });
  const r = await outcome(main(['authorize'], { ...t.deps, env: { ...t.env, GMAIL_CLIENT_FILE: __filename } }));
  assert.equal(r.code, 1);
  assert.equal(t.lines.length, 0);
  t.done();
});

test('authorize: a real SIGINT to the real script closes the wait and exits with a failure', { timeout: 30_000 }, async () => {
  const t = setup({ writeToken: false });
  const child = spawn(process.execPath, [path.join(__dirname, 'gmail-draft-check.js'), 'authorize'], {
    env: { PATH: process.env.PATH, ...t.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let signalled = false;
  child.stderr.on('data', (c) => (stderr += c));
  child.stdout.on('data', (c) => {
    stdout += c;
    if (!signalled && /accounts\.google\.com\/o\/oauth2\/v2\/auth/.test(stdout)) {
      signalled = true;
      child.kill('SIGINT');
    }
  });
  const code = await new Promise((resolve) => child.on('close', resolve));
  t.done();
  assert.equal(code, 1);
  assert.match(stderr, /interrupted by signal/);
  assert.ok(!/at .*\.js:\d+/.test(stderr), 'no stack trace');
});

// ---- send ----

const kindsOf = (t) => t.kinds().filter((k) => !k.startsWith('token'));

test('send: the happy path runs in order, ends with 0, sends to the sender and prints no secret', async () => {
  const t = setup();
  const r = await outcome(t.run('send'));
  assert.equal(r.error, null, r.error && r.error.message);
  assert.equal(r.code, 0);
  assert.deepEqual(t.kinds(), [
    'token-refresh', 'profile', 'draft-create', 'draft-get', 'draft-send', 'draft-get', 'draft-send', 'profile',
  ]);
  assert.equal(t.g.sentMessages, 1);
  assert.match(t.output(), /PASS/);
  assertNoSecrets(t.output());
  t.done();
});

test('send: the real wiring uses the refresh token on the token endpoint and the issued access token on Gmail', async () => {
  const t = setup();
  await t.run('send');
  const refresh = t.g.calls.find((c) => c.kind === 'token-refresh').init.body;
  assert.equal(refresh.get('refresh_token'), REFRESH);
  assert.equal(refresh.get('client_id'), CLIENT_ID);
  assert.equal(refresh.get('client_secret'), CLIENT_SECRET);
  assert.equal(refresh.get('grant_type'), 'refresh_token');
  for (const c of t.g.calls.filter((x) => !x.kind.startsWith('token'))) {
    assert.match(c.init.headers.authorization, /^Bearer accessTokenSECRET-1$/, c.kind);
  }
  const sends = t.g.calls.filter((c) => c.kind === 'draft-send');
  assert.equal(sends.length, 2);
  assert.equal(sends[0].init.method, 'POST');
  assert.equal(JSON.parse(sends[0].init.body).id, JSON.parse(sends[1].init.body).id);
  t.done();
});

test('send: the draft goes to the profile address only, with the display name and a [DEV] subject', async () => {
  const t = setup();
  await t.run('send');
  const create = t.g.calls.find((c) => c.kind === 'draft-create');
  const text = decodeRaw(JSON.parse(create.init.body).message.raw);
  const headers = text.split('\r\n\r\n')[0].replace(/\r\n[ \t]/g, ' ');
  assert.match(headers, /\r?\nTo: sender@example\.test(\r|$)/);
  assert.equal((headers.match(/^To:/gm) || []).length, 1);
  assert.ok(!/^(Cc|Bcc):/im.test(headers));
  assert.equal(decodeWords(headers.match(/^From: (.*)$/m)[1]), '株式会社VivaStack');
  assert.match(decodeWords(headers.match(/^Subject: (.*)$/m)[1]), /^\[DEV\] Phase 1 下書きの送信の検証 2026-12-23T00:00:00\.000Z$/);
  t.done();
});

test('send: the recipient comes from getProfile, not from GMAIL_EXPECTED_SENDER', async () => {
  const t = setup({ profileEmail: 'Real.Account@example.test' });
  t.deps.env = { ...t.env, GMAIL_EXPECTED_SENDER: 'real.account@example.test' };
  await t.run('send');
  const create = t.g.calls.find((c) => c.kind === 'draft-create');
  assert.match(decodeRaw(JSON.parse(create.init.body).message.raw), /\r\nTo: Real\.Account@example\.test\r\n/);
  t.done();
});

test('send: a sender that does not match the expected one fails before any draft is created', async () => {
  const t = setup({ profileEmail: 'other@example.test' });
  const r = await outcome(t.run('send'));
  assert.equal(r.code, 1);
  assert.match(r.error.message, /authorized account does not match the expected sender/);
  assert.ok(!t.kinds().includes('draft-create'));
  assert.ok(!r.error.message.includes('other@') && !t.output().includes('other@'));
  t.done();
});

test('send: an expired refresh token fails with the reason and creates nothing', async () => {
  const t = setup();
  t.g.validRefresh.clear();
  const r = await outcome(t.run('send'));
  assert.equal(r.code, 1);
  assert.match(r.error.message, /HTTP 400 \(invalid_grant\)/);
  assert.deepEqual(t.kinds(), ['token-refresh']);
  t.done();
});

test('send: a draft ID that could change the request path stops before the draft is used', async () => {
  const t = setup({ hook: ({ kind }) => (kind === 'draft-create' ? json(200, { id: '..' }) : undefined) });
  const r = await outcome(t.run('send'));
  assert.equal(r.code, 1);
  assert.deepEqual(kindsOf(t), ['profile', 'draft-create']);
  assert.match(r.error.message, /draft/i);
  t.done();
});

test('send: when drafts.get fails after create, the draft is deleted and nothing is sent', async () => {
  const t = setup({ hook: ({ kind, n }) => (kind === 'draft-get' && n === 1 ? apiError(500, 'backendError') : undefined) });
  const r = await outcome(t.run('send'));
  assert.equal(r.code, 1);
  assert.deepEqual(kindsOf(t), ['profile', 'draft-create', 'draft-get', 'draft-delete']);
  assert.equal(t.g.drafts.size, 0);
  t.done();
});

for (const [label, fail] of [
  ['HTTP 503', () => apiError(503, 'backendError')],
  ['a network failure', () => {
    throw new TypeError('fetch failed');
  }],
  ['HTTP 408', () => apiError(408, 'requestTimeout')],
]) {
  test(`send: a first send that ends in ${label} is not retried, the draft is kept and the person must check Sent`, async () => {
    const t = setup({ hook: ({ kind, n }) => (kind === 'draft-send' && n === 1 ? fail() : undefined) });
    const r = await outcome(t.run('send'));
    assert.equal(r.code, 1);
    assert.equal(t.g.counters['draft-send'], 1, 'must not send again');
    assert.ok(!t.kinds().includes('draft-delete'), 'must not delete the draft');
    assert.equal(t.g.drafts.size, 1);
    assert.match(`${t.output()}\n${r.error.message}`, /Sent/);
    assertNoSecrets(`${t.output()}\n${r.error.message}`);
    t.done();
  });
}

test('send: a first send that is firmly rejected (400) deletes the draft it made and fails', async () => {
  const t = setup({ hook: ({ kind, n }) => (kind === 'draft-send' && n === 1 ? apiError(400, 'invalidArgument') : undefined) });
  const r = await outcome(t.run('send'));
  assert.equal(r.code, 1);
  assert.equal(t.g.counters['draft-send'], 1);
  assert.ok(t.kinds().includes('draft-delete'));
  assert.equal(t.g.drafts.size, 0);
  t.done();
});

test('send: when the cleanup delete also fails, the person is told to delete the draft by hand', async () => {
  const t = setup({
    hook: ({ kind, n }) => {
      if (kind === 'draft-send' && n === 1) return apiError(400, 'invalidArgument');
      if (kind === 'draft-delete') return apiError(500, 'backendError');
      return undefined;
    },
  });
  const r = await outcome(t.run('send'));
  assert.equal(r.code, 1);
  assert.match(t.output(), /delete .*draft.* by hand/i);
  t.done();
});

test('send: a first send without the SENT label fails and does not send a second time', async () => {
  const t = setup({ hook: ({ kind, n }) => (kind === 'draft-send' && n === 1 ? json(200, { id: 'msgIdSECRET9', labelIds: ['DRAFT'] }) : undefined) });
  const r = await outcome(t.run('send'));
  assert.equal(r.code, 1);
  assert.equal(t.g.counters['draft-send'], 1);
  t.done();
});

for (const [label, response] of [
  ['the draft still exists (200)', () => json(200, { id: 'x' })],
  ['an error other than notFound (500)', () => apiError(500, 'backendError')],
  ['a 404 with another reason', () => apiError(404, 'somethingElse')],
]) {
  test(`send: ${label} after the first send is undetermined and no second send is made`, async () => {
    const t = setup({ hook: ({ kind, n }) => (kind === 'draft-get' && n === 2 ? response() : undefined) });
    const r = await outcome(t.run('send'));
    assert.equal(r.code, 1);
    assert.equal(t.g.counters['draft-send'], 1);
    assert.match(t.output(), /UNDETERMINED/);
    t.done();
  });
}

test('send: a second send that succeeds (200) fails the check', async () => {
  const t = setup({ hook: ({ kind, n }) => (kind === 'draft-send' && n === 2 ? json(200, { id: 'msgIdSECRET2', labelIds: ['SENT'] }) : undefined) });
  const r = await outcome(t.run('send'));
  assert.equal(r.code, 1);
  assert.match(t.output(), /FAIL/);
  assert.match(t.output(), /double send/i);
  assert.match(t.output(), /Do not run send or send --race again without the owner's approval/);
  t.done();
});

for (const [label, make] of [
  ['401', () => apiError(401, 'authError', 'UNAUTHENTICATED')],
  ['429', () => apiError(429, 'rateLimitExceeded')],
  ['403', () => apiError(403, 'forbidden', 'PERMISSION_DENIED')],
]) {
  test(`send: a second send that ends in ${label} sent nothing, so it is undetermined (exit 1) and may be run again after the cause is removed`, async () => {
    const t = setup({ hook: ({ kind, n }) => (kind === 'draft-send' && n === 2 ? make() : undefined) });
    const r = await outcome(t.run('send'));
    assert.equal(r.code, 1);
    assert.match(t.output(), /UNDETERMINED/);
    assertUndeterminedAfterOneSend(t.output());
    assert.ok(!/PASS|UNKNOWN/.test(t.output()));
    t.done();
  });
}

for (const [label, make] of [
  ['408', () => apiError(408, 'requestTimeout')],
  ['503', () => apiError(503, 'backendError')],
  ['a network failure', () => {
    throw new TypeError('fetch failed');
  }],
]) {
  test(`send: a second send that ends in ${label} may have gone out: unknown (exit 1), no rerun until a person checks Sent`, async () => {
    const t = setup({ hook: ({ kind, n }) => (kind === 'draft-send' && n === 2 ? make() : undefined) });
    const r = await outcome(t.run('send'));
    assert.equal(r.code, 1);
    assert.match(t.output(), /UNKNOWN: the result of the second send is unknown/);
    assert.match(t.output(), /Do not run send again until a person has checked that the Sent folder does not hold two messages with the same subject/);
    assert.match(t.output(), /Do not run send or send --race again without the owner's approval/);
    assert.ok(!/PASS|UNDETERMINED|start again with a new draft/.test(t.output()));
    t.done();
  });
}

for (const [label, make] of [
  ['400', () => apiError(400, 'failedPrecondition')],
  ['a 404 with another reason', () => apiError(404, 'draftGone')],
]) {
  test(`send: a second send that ends in ${label} leaves the decision to a person (exit 2) and shows the values`, async () => {
    const t = setup({ hook: ({ kind, n }) => (kind === 'draft-send' && n === 2 ? make() : undefined) });
    const r = await outcome(t.run('send'));
    assert.equal(r.code, 2);
    assert.match(t.output(), /HTTP (400|404) \((failedPrecondition|draftGone)\)/);
    assert.match(t.output(), /person/i);
    t.done();
  });
}

test('send: a notFound second send is not a pass when the authenticated call right after it fails', async () => {
  const t = setup({ hook: ({ kind, n }) => (kind === 'profile' && n === 2 ? apiError(401, 'authError', 'UNAUTHENTICATED') : undefined) });
  const r = await outcome(t.run('send'));
  assert.equal(r.code, 1);
  assert.match(t.output(), /UNDETERMINED/);
  assertUndeterminedAfterOneSend(t.output());
  assert.ok(!/PASS/.test(t.output()));
  t.done();
});

test('send: a firm second rejection that a person must judge also needs a live authenticated call', async () => {
  const t = setup({
    hook: ({ kind, n }) => {
      if (kind === 'draft-send' && n === 2) return apiError(400, 'failedPrecondition');
      if (kind === 'profile' && n === 2) throw new TypeError('fetch failed');
      return undefined;
    },
  });
  const r = await outcome(t.run('send'));
  assert.equal(r.code, 1);
  assert.match(t.output(), /UNDETERMINED/);
  assertUndeterminedAfterOneSend(t.output());
  t.done();
});

// ---- send --race ----

test('send --race: one success and one firm rejection ends with 0 and prints counts only', async () => {
  const t = setup();
  const r = await outcome(t.run('send', '--race'));
  assert.equal(r.code, 0, r.error && r.error.message);
  assert.equal(t.g.counters['draft-send'], 2);
  assert.equal(t.g.sentMessages, 1);
  assert.match(t.output(), /successes: 1/);
  assert.match(t.output(), /HTTP 404 \(notFound\)/);
  assert.ok(!/UNDETERMINED/.test(t.output()));
  assert.ok(!t.output().includes(NO_RERUN_TEXT), 'a clean result needs no rerun warning');
  assertNoSecrets(t.output());
  t.done();
});

for (const [label, ids, same] of [
  ['the same message ID', ['msgIdSECRET-A', 'msgIdSECRET-A'], 'yes'],
  ['different message IDs', ['msgIdSECRET-A', 'msgIdSECRET-B'], 'no'],
]) {
  test(`send --race: two successes with ${label} end with 0 and say exclusive locking is required`, async () => {
    const t = setup({ hook: ({ kind, n }) => (kind === 'draft-send' ? json(200, { id: ids[n - 1], labelIds: ['SENT'] }) : undefined) });
    const r = await outcome(t.run('send', '--race'));
    assert.equal(r.code, 0);
    assert.match(t.output(), /successes: 2/);
    assert.match(t.output(), new RegExp(`same message ID: ${same}`));
    assert.match(t.output(), /exclusive locking is required/);
    assert.ok(t.output().includes(NO_RERUN_TEXT));
    assertNoSecrets(t.output());
    t.done();
  });
}

test('send: a verdict that needs a person (exit 2) reaches process.exitCode through runCli', async () => {
  const t = setup({ hook: ({ kind, n }) => (kind === 'draft-send' && n === 2 ? apiError(400, 'failedPrecondition') : undefined) });
  const proc = { exitCode: undefined };
  const stderr = { write: () => {} };
  await runCli('gmail-draft-check', (argv) => main(argv, t.deps), { argv: ['send'], stderr, proc });
  assert.equal(proc.exitCode, 2);
  t.done();
});

test('send --race: one success and a failure other than 404 notFound cannot show the refusal: undetermined (exit 1) and no rerun without approval', async () => {
  const t = setup({ hook: ({ kind, n }) => (kind === 'draft-send' && n === 2 ? apiError(400, 'failedPrecondition') : undefined) });
  const r = await outcome(t.run('send', '--race'));
  assert.equal(r.code, 1);
  assert.equal(t.g.sentMessages, 1);
  assert.match(t.output(), /UNDETERMINED: .*not 404 notFound/);
  assert.ok(t.output().includes(NO_RERUN_TEXT));
  t.done();
});

test('send --race: one success and one unknown result is not retried and needs a look at Sent (exit 1)', async () => {
  const t = setup({
    hook: ({ kind, n }) => {
      if (kind !== 'draft-send') return undefined;
      if (n === 2) throw new TypeError('fetch failed');
      return undefined;
    },
  });
  const r = await outcome(t.run('send', '--race'));
  assert.equal(r.code, 1);
  assert.equal(t.g.counters['draft-send'], 2);
  assert.match(t.output(), /Sent/);
  t.done();
});

test('send --race: when both sends are firmly rejected the draft is deleted (exit 1)', async () => {
  const t = setup({ hook: ({ kind }) => (kind === 'draft-send' ? apiError(400, 'invalidArgument') : undefined) });
  const r = await outcome(t.run('send', '--race'));
  assert.equal(r.code, 1);
  assert.equal(t.g.counters['draft-send'], 2);
  assert.ok(t.kinds().includes('draft-delete'));
  assert.equal(t.g.drafts.size, 0);
  t.done();
});

test('send --race: a different sender is refused before a draft is made', async () => {
  const t = setup({ profileEmail: 'other@example.test' });
  const r = await outcome(t.run('send', '--race'));
  assert.equal(r.code, 1);
  assert.ok(!t.kinds().includes('draft-create'));
  t.done();
});

// ---- refresh ----

test('refresh: lists one draft, prints the days since obtained_at and sends no mail', async () => {
  const t = setup();
  const r = await outcome(t.run('refresh'));
  assert.equal(r.code, 0, r.error && r.error.message);
  assert.deepEqual(t.kinds(), ['token-refresh', 'draft-list']);
  assert.match(t.output(), /drafts\.list: HTTP 200/);
  assert.match(t.output(), /8 days/);
  assert.ok(!/not yet usable/.test(t.output()), '8 days is enough for the V-13 judgement');
  assert.match(t.g.calls[1].url, /drafts\?maxResults=1$/);
  assertNoSecrets(t.output());
  t.done();
});

test('refresh: an invalid_grant is reported with its reason and a failure code', async () => {
  const t = setup();
  t.g.validRefresh.clear();
  const r = await outcome(t.run('refresh'));
  assert.equal(r.code, 1);
  assert.match(r.error.message, /HTTP 400 \(invalid_grant\)/);
  t.done();
});

test('refresh: a missing or invalid obtained_at is reported as unknown days', async () => {
  const t = setup();
  fs.writeFileSync(t.tokenFile, JSON.stringify({ refresh_token: REFRESH, obtained_at: 'not a date' }));
  const r = await outcome(t.run('refresh'));
  assert.equal(r.code, 0);
  assert.match(t.output(), /unknown days/);
  assert.match(t.output(), /not yet usable for the V-13 judgement/);
  t.done();
});

test('refresh: a token younger than 8 days works but is not yet usable for the V-13 judgement (exit 0)', async () => {
  const t = setup();
  fs.writeFileSync(t.tokenFile, JSON.stringify({ refresh_token: REFRESH, obtained_at: '2026-12-16T00:00:01.000Z' }));
  const r = await outcome(t.run('refresh'));
  assert.equal(r.code, 0);
  assert.match(t.output(), /6 days/);
  assert.match(t.output(), /not yet usable for the V-13 judgement/);
  t.done();
});

test('refresh: a token file without refresh_token fails with a fixed message', async () => {
  const t = setup();
  fs.writeFileSync(t.tokenFile, JSON.stringify({ obtained_at: '2026-12-15T00:00:00.000Z' }));
  const r = await outcome(t.run('refresh'));
  assert.equal(r.code, 1);
  assert.match(r.error.message, /refresh_token/);
  t.done();
});

// ---- revoke ----

test('revoke: the token stops working, so the file is deleted and the run succeeds', async () => {
  const t = setup();
  const r = await outcome(t.run('revoke'));
  assert.equal(r.code, 0, r.error && r.error.message);
  assert.equal(t.tokenFileText(), null);
  assert.deepEqual(t.kinds(), ['revoke', 'token-refresh']);
  assert.ok(!/request failed/.test(t.output()), 'a successful request is not described as failed');
  assert.equal(t.g.calls[0].init.body.get('token'), REFRESH);
  assert.match(t.output(), /revoke request: HTTP 200/);
  assert.match(t.output(), /refresh after revoke: HTTP 400 \(invalid_grant\)/);
  assertNoSecrets(t.output());
  t.done();
});

test('revoke: while the refresh still works it tries again every 10 seconds, at most 3 times, then deletes the file', async () => {
  const t = setup({
    hook: ({ kind, n, g }) => {
      if (kind === 'token-refresh' && n < 3) {
        g.issued += 1;
        const access = `accessTokenSECRET-late${g.issued}`;
        g.accessTokens.add(access);
        return json(200, { access_token: access, expires_in: 3599 });
      }
      return undefined;
    },
  });
  const r = await outcome(t.run('revoke'));
  assert.equal(r.code, 0);
  assert.equal(t.g.counters['token-refresh'], 3);
  assert.deepEqual(t.sleeps, [10_000, 10_000]);
  assert.equal(t.tokenFileText(), null);
  t.done();
});

test('revoke: if the refresh keeps working the file is kept and the run fails', async () => {
  const t = setup({
    hook: ({ kind, g }) => {
      if (kind === 'token-refresh') {
        g.issued += 1;
        return json(200, { access_token: `accessTokenSECRET-late${g.issued}`, expires_in: 3599 });
      }
      return undefined;
    },
  });
  const r = await outcome(t.run('revoke'));
  assert.equal(r.code, 1);
  assert.equal(t.g.counters['token-refresh'], 3);
  assert.ok(t.tokenFileText(), 'the token file must stay');
  assert.match(r.error.message, /still works|could not confirm/i);
  t.done();
});

test('revoke: a refresh that cannot be judged (503, network) does not count as revoked and keeps the file', async () => {
  for (const make of [() => apiError(503, 'backendError'), () => {
    throw new TypeError('fetch failed');
  }]) {
    const t = setup({ hook: ({ kind }) => (kind === 'token-refresh' ? make() : undefined) });
    const r = await outcome(t.run('revoke'));
    assert.equal(r.code, 1);
    assert.ok(t.tokenFileText());
    t.done();
  }
});

test('revoke: a token that was already invalid ends with the file deleted and success', async () => {
  const t = setup();
  t.g.validRefresh.clear();
  const r = await outcome(t.run('revoke'));
  assert.equal(r.code, 0);
  assert.equal(t.tokenFileText(), null);
  assert.match(t.output(), /revoke request: HTTP 400 \(invalid_token\)/);
  assert.match(t.output(), /the revoke request failed, but the token no longer works/);
  t.done();
});

test('revoke: a failed request followed by invalid_grant says the request failed but the token is already unusable', async () => {
  const t = setup({ hook: ({ kind }) => (kind === 'revoke' ? apiError(503, 'backendError') : undefined) });
  t.g.validRefresh.clear();
  const r = await outcome(t.run('revoke'));
  assert.equal(r.code, 0);
  assert.match(t.output(), /revoke request: HTTP 503/);
  assert.match(t.output(), /the revoke request failed, but the token no longer works/);
  assert.equal(t.tokenFileText(), null);
  t.done();
});

test('revoke: a failed revoke request is reported, and the file stays when the token still works', async () => {
  const t = setup({ hook: ({ kind }) => (kind === 'revoke' ? apiError(503, 'backendError') : undefined) });
  const r = await outcome(t.run('revoke'));
  assert.equal(r.code, 1);
  assert.match(t.output(), /revoke request: HTTP 503/);
  assert.ok(t.tokenFileText());
  assert.equal(t.g.counters['token-refresh'], 3);
  t.done();
});

test('revoke: a missing token file fails with a fixed message and calls nothing', async () => {
  const t = setup({ writeToken: false });
  const r = await outcome(t.run('revoke'));
  assert.equal(r.code, 1);
  assert.equal(t.g.calls.length, 0);
  assert.ok(!r.error.message.includes(t.dir));
  t.done();
});
