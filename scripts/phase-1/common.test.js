'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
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
} = require('./common');

const FILE_ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
const EMAIL = 'someone@example.com';
const URL_WITH_ID = `https://www.googleapis.com/drive/v3/files/${FILE_ID}/permissions`;

function jsonResponse(status, value) {
  return new Response(value === undefined ? '' : JSON.stringify(value), { status });
}

test('extractReason: reads the Drive error reason first', () => {
  assert.equal(
    extractReason({ error: { errors: [{ reason: 'insufficientFilePermissions' }], status: 'PERMISSION_DENIED' } }),
    'insufficientFilePermissions',
  );
});

test('extractReason: falls back to error.status, then to a string error (OAuth)', () => {
  assert.equal(extractReason({ error: { status: 'NOT_FOUND' } }), 'NOT_FOUND');
  assert.equal(extractReason({ error: 'invalid_grant', error_description: `for ${EMAIL}` }), 'invalid_grant');
});

test('extractReason: returns unknown for missing, long or odd values', () => {
  assert.equal(extractReason(null), 'unknown');
  assert.equal(extractReason({}), 'unknown');
  assert.equal(extractReason({ error: { errors: [{ reason: 'x'.repeat(65) }] } }), 'unknown');
  assert.equal(extractReason({ error: `contains ${EMAIL}` }), 'unknown');
  assert.equal(extractReason({ error: { errors: [{ reason: 42 }] } }), 'unknown');
});

test('ApiError: message holds only operation, status and reason', () => {
  const e = new ApiError('drive.files.get', 403, 'forbidden');
  assert.equal(e.message, 'drive.files.get failed: HTTP 403 (forbidden)');
  assert.equal(e.status, 403);
  assert.equal(e.reason, 'forbidden');
  assert.equal(e.operation, 'drive.files.get');
  assert.ok(e instanceof Error);
});

test('CheckError: exitCode defaults to 1 and can be 2', () => {
  assert.equal(new CheckError('boom').exitCode, 1);
  assert.equal(new CheckError('judge by a person', 2).exitCode, 2);
});

test('requestJson: error message omits the URL, file ID and address from the body', async () => {
  const fetchImpl = async () =>
    jsonResponse(403, {
      error: { message: `File ${FILE_ID} owned by ${EMAIL}`, errors: [{ reason: 'insufficientFilePermissions' }] },
    });
  await assert.rejects(
    () => requestJson('drive.permissions.list', URL_WITH_ID, { token: 't', fetchImpl }),
    (e) => {
      assert.ok(e instanceof ApiError);
      assert.equal(e.message, 'drive.permissions.list failed: HTTP 403 (insufficientFilePermissions)');
      assert.ok(!e.message.includes(FILE_ID));
      assert.ok(!e.message.includes(EMAIL));
      assert.ok(!e.message.includes('googleapis.com'));
      return true;
    },
  );
});

test('requestJson: returns status and parsed data on 2xx', async () => {
  const fetchImpl = async () => jsonResponse(200, { permissions: [] });
  const res = await requestJson('op', URL_WITH_ID, { token: 't', fetchImpl });
  assert.deepEqual(res, { status: 200, data: { permissions: [] } });
});

test('requestJson: an empty 2xx body gives data null', async () => {
  const fetchImpl = async () => new Response(null, { status: 204 });
  const res = await requestJson('op', URL_WITH_ID, { method: 'DELETE', token: 't', fetchImpl });
  assert.deepEqual(res, { status: 204, data: null });
});

test('requestJson: a 2xx body that is not JSON is an invalid_response error', async () => {
  const fetchImpl = async () => new Response('<html>', { status: 200 });
  await assert.rejects(
    () => requestJson('op', URL_WITH_ID, { fetchImpl }),
    (e) => e instanceof ApiError && e.status === 200 && e.reason === 'invalid_response',
  );
});

test('requestJson: a non-JSON error body gives reason unknown', async () => {
  const fetchImpl = async () => new Response('<html>', { status: 502 });
  await assert.rejects(
    () => requestJson('op', URL_WITH_ID, { fetchImpl }),
    (e) => e instanceof ApiError && e.status === 502 && e.reason === 'unknown',
  );
});

test('requestJson: sends the bearer token, the JSON body and the method', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return jsonResponse(200, { id: 'x' });
  };
  await requestJson('op', 'https://example.test/a', {
    method: 'POST',
    token: 'tok',
    body: { type: 'anyone' },
    headers: { 'x-goog-user-project': 'p' },
    fetchImpl,
  });
  assert.equal(calls.length, 1);
  const { init } = calls[0];
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.authorization, 'Bearer tok');
  assert.equal(init.headers['content-type'], 'application/json');
  assert.equal(init.headers['x-goog-user-project'], 'p');
  assert.equal(init.body, JSON.stringify({ type: 'anyone' }));
  assert.ok(init.signal instanceof AbortSignal);
});

test('requestJson: sends a form body as URLSearchParams without a token header', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(init);
    return jsonResponse(200, {});
  };
  await requestJson('op', 'https://example.test/revoke', {
    method: 'POST',
    form: new URLSearchParams({ token: 'abc' }),
    fetchImpl,
  });
  assert.ok(calls[0].body instanceof URLSearchParams);
  assert.equal(calls[0].body.get('token'), 'abc');
  assert.equal(calls[0].headers.authorization, undefined);
  assert.equal(calls[0].headers['content-type'], undefined);
});

test('requestJson: a timeout becomes status 0 with reason timeout', async () => {
  const fetchImpl = async () => {
    throw new DOMException('The operation timed out', 'TimeoutError');
  };
  await assert.rejects(
    () => requestJson('op', URL_WITH_ID, { fetchImpl }),
    (e) => e instanceof ApiError && e.status === 0 && e.reason === 'timeout',
  );
});

test('requestJson: a network failure becomes status 0 with reason network and hides the cause', async () => {
  const fetchImpl = async () => {
    throw new TypeError(`fetch failed for ${URL_WITH_ID}`);
  };
  await assert.rejects(
    () => requestJson('op', URL_WITH_ID, { fetchImpl }),
    (e) => {
      assert.ok(e instanceof ApiError);
      assert.equal(e.status, 0);
      assert.equal(e.reason, 'network');
      assert.ok(!e.message.includes(FILE_ID));
      return true;
    },
  );
});

test('requireEnv: returns the value', () => {
  assert.equal(requireEnv('A', { A: 'v' }), 'v');
});

test('requireEnv: unset or empty names the variable', () => {
  assert.throws(() => requireEnv('A', {}), /missing environment variable: A/);
  assert.throws(() => requireEnv('A', { A: '' }), /missing environment variable: A/);
});

test('safeMessage: passes ApiError and CheckError messages through', () => {
  assert.equal(safeMessage(new ApiError('op', 404, 'notFound')), 'op failed: HTTP 404 (notFound)');
  assert.equal(safeMessage(new CheckError('fixed sentence')), 'fixed sentence');
});

test('safeMessage: hides everything else but the error name', () => {
  const e = new Error('Command failed: gcloud auth ... secret-token-value');
  e.stderr = Buffer.from('secret-token-value');
  assert.equal(safeMessage(e), 'unexpected error: Error');
  assert.equal(safeMessage(new TypeError('x')), 'unexpected error: TypeError');
  assert.equal(safeMessage('a string'), 'unexpected error: unknown');
  assert.equal(safeMessage(null), 'unexpected error: unknown');
});

function fakeProc() {
  return { exitCode: undefined };
}

function fakeStream() {
  const chunks = [];
  return { chunks, write: (s) => chunks.push(s) };
}

test('runCli: success leaves exitCode unset and passes argv to main', async () => {
  const proc = fakeProc();
  const stderr = fakeStream();
  let seen;
  await runCli('tool', async (argv) => { seen = argv; }, { argv: ['a', 'b'], stderr, proc });
  assert.deepEqual(seen, ['a', 'b']);
  assert.equal(proc.exitCode, undefined);
  assert.deepEqual(stderr.chunks, []);
});

test('runCli: a number returned by main becomes the exit code', async () => {
  const proc = fakeProc();
  await runCli('tool', async () => 2, { argv: [], stderr: fakeStream(), proc });
  assert.equal(proc.exitCode, 2);
});

test('runCli: failure is written through safeMessage with the tool name', async () => {
  const proc = fakeProc();
  const stderr = fakeStream();
  await runCli('tool', async () => { throw new CheckError('not private'); }, { argv: [], stderr, proc });
  assert.deepEqual(stderr.chunks, ['[tool] not private\n']);
  assert.equal(proc.exitCode, 1);
});

test('runCli: uses the exitCode of a CheckError and hides unexpected errors', async () => {
  const proc = fakeProc();
  const stderr = fakeStream();
  await runCli('tool', async () => { throw new CheckError('judge', 2); }, { argv: [], stderr, proc });
  assert.equal(proc.exitCode, 2);

  const proc2 = fakeProc();
  const stderr2 = fakeStream();
  await runCli('tool', async () => { throw new Error(`leak ${EMAIL}`); }, { argv: [], stderr: stderr2, proc: proc2 });
  assert.deepEqual(stderr2.chunks, ['[tool] unexpected error: Error\n']);
  assert.equal(proc2.exitCode, 1);
});

// ---- secret files (slice 2) ----

function tempRoot() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'phase1-common-')));
  fs.mkdirSync(path.join(root, 'repo'));
  fs.mkdirSync(path.join(root, 'outside'));
  return { root, repo: path.join(root, 'repo'), outside: path.join(root, 'outside'), done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('assertOutsideRepo: a file inside the repo is rejected, one outside passes', () => {
  const t = tempRoot();
  try {
    assert.throws(() => assertOutsideRepo(path.join(t.repo, 'token.json'), t.repo), CheckError);
    assert.throws(() => assertOutsideRepo(t.repo, t.repo), CheckError);
    assert.doesNotThrow(() => assertOutsideRepo(path.join(t.outside, 'token.json'), t.repo));
  } finally {
    t.done();
  }
});

test('assertOutsideRepo: .. segments cannot hide a path inside the repo, and the message has no path', () => {
  const t = tempRoot();
  try {
    const sneaky = path.join(t.outside, '..', 'repo', 'deep', 'token.json');
    assert.throws(
      () => assertOutsideRepo(sneaky, t.repo),
      (e) => e instanceof CheckError && !e.message.includes(t.root),
    );
    assert.doesNotThrow(() => assertOutsideRepo(path.join(t.repo, '..', 'outside', 'x.json'), t.repo));
  } finally {
    t.done();
  }
});

test('assertOutsideRepo: a path that does not exist yet is resolved through its nearest existing parent', () => {
  const t = tempRoot();
  try {
    fs.mkdirSync(path.join(t.repo, 'sub'));
    assert.throws(() => assertOutsideRepo(path.join(t.repo, 'sub', 'new', 'dir', 'x.json'), t.repo), CheckError);
    assert.doesNotThrow(() => assertOutsideRepo(path.join(t.outside, 'new', 'dir', 'x.json'), t.repo));
  } finally {
    t.done();
  }
});

test('assertOutsideRepo: symlinks that point into the repo are rejected (directory, file and dangling)', () => {
  const t = tempRoot();
  try {
    fs.mkdirSync(path.join(t.repo, 'sub'));
    fs.symlinkSync(path.join(t.repo, 'sub'), path.join(t.outside, 'dirlink'));
    fs.writeFileSync(path.join(t.repo, 'real.json'), '{}');
    fs.symlinkSync(path.join(t.repo, 'real.json'), path.join(t.outside, 'filelink.json'));
    fs.symlinkSync(path.join(t.repo, 'not-yet.json'), path.join(t.outside, 'dangling.json'));
    assert.throws(() => assertOutsideRepo(path.join(t.outside, 'dirlink', 'x.json'), t.repo), CheckError);
    assert.throws(() => assertOutsideRepo(path.join(t.outside, 'filelink.json'), t.repo), CheckError);
    assert.throws(() => assertOutsideRepo(path.join(t.outside, 'dangling.json'), t.repo), CheckError);
  } finally {
    t.done();
  }
});

test('assertOutsideRepo: a symlink inside the repo that points outside is rejected by its own location', () => {
  const t = tempRoot();
  try {
    fs.symlinkSync(path.join(t.outside, 'token.json'), path.join(t.repo, 'link.json'));
    assert.throws(() => assertOutsideRepo(path.join(t.repo, 'link.json'), t.repo), CheckError);
  } finally {
    t.done();
  }
});

test('assertOutsideRepo: a relative dangling link is read from the resolved parent, not from the path as written', () => {
  const t = tempRoot();
  try {
    fs.mkdirSync(path.join(t.repo, 'sub'));
    fs.symlinkSync(path.join(t.repo, 'sub'), path.join(t.outside, 'dirlink'));
    fs.symlinkSync('../inrepo.json', path.join(t.repo, 'sub', 'dang.json'));
    assert.throws(() => assertOutsideRepo(path.join(t.outside, 'dirlink', 'dang.json'), t.repo), CheckError);
  } finally {
    t.done();
  }
});

test('assertOutsideRepo: a symlink loop is rejected instead of looping forever', () => {
  const t = tempRoot();
  try {
    fs.symlinkSync(path.join(t.outside, 'b'), path.join(t.outside, 'a'));
    fs.symlinkSync(path.join(t.outside, 'a'), path.join(t.outside, 'b'));
    assert.throws(() => assertOutsideRepo(path.join(t.outside, 'a'), t.repo), CheckError);
  } finally {
    t.done();
  }
});

test('assertOutsideRepo: the default repo root is this repository', () => {
  assert.throws(() => assertOutsideRepo(__filename), CheckError);
  assert.doesNotThrow(() => assertOutsideRepo(path.join(os.tmpdir(), 'phase1-not-in-repo.json')));
});

test('writePrivateJson: creates the directory as 0700 and the file as 0600, and readJson reads it back', () => {
  const t = tempRoot();
  try {
    const file = path.join(t.outside, 'a', 'b', 'token.json');
    writePrivateJson(file, { refresh_token: 'x', n: 1 });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    assert.deepEqual(readJson(file), { refresh_token: 'x', n: 1 });
  } finally {
    t.done();
  }
});

test('writePrivateJson: an existing 0644 file becomes 0600 and is replaced', () => {
  const t = tempRoot();
  try {
    const file = path.join(t.outside, 'token.json');
    fs.writeFileSync(file, '{"old":true}', { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    writePrivateJson(file, { fresh: true });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readJson(file), { fresh: true });
    assert.deepEqual(fs.readdirSync(t.outside), ['token.json'], 'no temp file is left behind');
  } finally {
    t.done();
  }
});

test('writePrivateJson: a symlink target is written through, so the link stays a link', () => {
  const t = tempRoot();
  try {
    const real = path.join(t.outside, 'real.json');
    const link = path.join(t.outside, 'link.json');
    fs.symlinkSync(real, link);
    writePrivateJson(link, { fresh: true });
    assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the link must not be replaced by a file');
    assert.deepEqual(readJson(real), { fresh: true });
    assert.equal(fs.statSync(real).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(t.outside).sort(), ['link.json', 'real.json']);
  } finally {
    t.done();
  }
});

test('writePrivateJson: a failed write leaves no temp file and rethrows', () => {
  const t = tempRoot();
  try {
    const file = path.join(t.outside, 'token.json');
    fs.mkdirSync(file);
    assert.throws(() => writePrivateJson(file, { a: 1 }));
    assert.deepEqual(fs.readdirSync(t.outside), ['token.json']);
  } finally {
    t.done();
  }
});

test('readJson: a missing or invalid file fails with a fixed message that has neither path nor content', () => {
  const t = tempRoot();
  try {
    const bad = path.join(t.outside, 'bad.json');
    fs.writeFileSync(bad, '{"secret": "abc"');
    for (const file of [bad, path.join(t.outside, 'missing.json')]) {
      assert.throws(
        () => readJson(file, 'token file'),
        (e) => e instanceof CheckError && /token file/.test(e.message) && !e.message.includes(t.root) && !e.message.includes('abc'),
      );
    }
  } finally {
    t.done();
  }
});
