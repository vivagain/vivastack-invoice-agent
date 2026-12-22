'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');

const { CheckError } = require('./common');
const {
  parseArgv,
  assertTestTarget,
  checkAnonymous,
  getSaToken,
  main,
} = require('./drive-share-check');

const FOLDER = 'folderIdAAAAAAAAAAAAAAAAAAAAAAAAA';
const FILE = 'fileIdBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const INHERITED = 'inheritedIdCCCCCCCCCCCCCCCCCCCCCC';
const SUBFOLDER = 'subfolderIdDDDDDDDDDDDDDDDDDDDDD';
const SA = 'verify@example.test';

const ENV = {
  GCP_PROJECT_ID: 'project-x',
  VERIFY_SA_EMAIL: SA,
  DRIVE_TEST_FOLDER_ID: FOLDER,
  DRIVE_TEST_FILE_ID: FILE,
  DRIVE_TEST_INHERITED_FILE_ID: INHERITED,
};

function json(status, value) {
  return new Response(value === undefined ? null : JSON.stringify(value), { status });
}

function pdfResponse() {
  return new Response('%PDF-1.4 test', { status: 200 });
}

function loginResponse() {
  const res = new Response('<html>login</html>', { status: 200 });
  Object.defineProperty(res, 'url', { value: 'https://accounts.google.com/ServiceLogin' });
  return res;
}

// Keeps only the fields named in a Drive `fields` mask such as `a,b(c,d)`, as Drive does.
function splitTop(mask) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const ch of mask) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  return current ? [...parts, current] : parts;
}

function project(value, mask) {
  if (!mask) return value;
  if (Array.isArray(value)) return value.map((v) => project(v, mask));
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const part of splitTop(mask)) {
    const [, name, inner] = part.match(/^([^()]+)(?:\((.*)\))?$/);
    if (name in value) out[name] = inner ? project(value[name], inner) : value[name];
  }
  return out;
}

// A small stateful Drive. `hook` may take over a call by returning a Response (or a Promise of one).
function fakeDrive({ hook, files, permissions } = {}) {
  const state = {
    files: {
      [FOLDER]: { name: 'phase1-folder', mimeType: 'application/vnd.google-apps.folder', parents: ['root'], owners: [{ permissionId: 'owner1' }] },
      [FILE]: {
        name: 'phase1-test.pdf', mimeType: 'application/pdf', parents: [FOLDER],
        owners: [{ permissionId: 'owner1' }], writersCanShare: true, capabilities: { canShare: true },
      },
      [SUBFOLDER]: { name: 'phase1-inherited', mimeType: 'application/vnd.google-apps.folder', parents: [FOLDER] },
      [INHERITED]: { name: 'phase1-inherited.pdf', mimeType: 'application/pdf', parents: [SUBFOLDER] },
      ...files,
    },
    permissions: { [FILE]: [], [INHERITED]: [], ...permissions },
  };
  const events = [];
  const counts = {};
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const method = init.method;
    if (u.hostname === 'drive.google.com') {
      const id = u.searchParams.get('id');
      events.push('anon');
      return state.permissions[id] && state.permissions[id].some((p) => p.type === 'anyone') ? pdfResponse() : loginResponse();
    }
    const m = u.pathname.match(/^\/drive\/v3\/files\/([^/]+)(?:\/(permissions)(?:\/([^/]+))?)?$/);
    assert.ok(m, `unexpected URL path: ${u.pathname}`);
    const [, fileId, perms, permId] = m;
    const fields = u.searchParams.get('fields');
    const kind = !perms ? 'file' : permId ? 'perm-delete' : method === 'POST' ? 'perm-create' : 'perm-list';
    const key = `${kind}:${fileId}`;
    counts[key] = (counts[key] || 0) + 1;
    events.push(`${kind}:${fileId === FILE ? 'FILE' : fileId === INHERITED ? 'INH' : fileId}${permId ? `:${permId}` : ''}`);
    if (hook) {
      const hooked = await hook({ kind, fileId, permId, n: counts[key], body: init.body ? JSON.parse(init.body) : undefined, events, fields });
      if (hooked) return hooked;
    }
    if (kind === 'file') {
      return state.files[fileId] ? json(200, project(state.files[fileId], fields)) : json(404, { error: { errors: [{ reason: 'notFound' }] } });
    }
    const list = (state.permissions[fileId] = state.permissions[fileId] || []);
    if (kind === 'perm-list') return json(200, project({ permissions: list }, fields));
    if (kind === 'perm-create') {
      let p = list.find((x) => x.type === 'anyone');
      if (!p) {
        p = { id: 'anyoneWithLink', ...JSON.parse(init.body) };
        list.push(p);
      }
      events.push('create-done');
      return json(200, project(p, fields));
    }
    const idx = list.findIndex((x) => x.id === permId);
    if (idx < 0) return json(404, { error: { errors: [{ reason: 'notFound' }] } });
    list.splice(idx, 1);
    return json(204);
  };
  return { fetchImpl, state, events };
}

function fakeSignals() {
  const handlers = {};
  return {
    handlers,
    on: (name, fn) => { handlers[name] = fn; },
    off: (name, fn) => { if (handlers[name] === fn) delete handlers[name]; },
    emit: (name) => handlers[name] && handlers[name](),
  };
}

function setup(driveOpts) {
  const drive = fakeDrive(driveOpts);
  const logs = [];
  const signals = fakeSignals();
  const exits = [];
  const sleeps = [];
  const sleepSignals = [];
  const deps = {
    env: ENV,
    fetchImpl: drive.fetchImpl,
    getToken: async () => 'sa-token',
    log: (m) => logs.push(m),
    sleep: async (ms, signal) => { sleeps.push(ms); sleepSignals.push(signal); },
    signals,
    exit: (code) => exits.push(code),
  };
  return { ...drive, logs, signals, exits, sleeps, sleepSignals, deps, text: () => logs.join('\n') };
}

const run = (t, ...argv) => main(argv, t.deps);
const anyone = (extra) => ({ id: 'anyoneWithLink', type: 'anyone', role: 'reader', allowFileDiscovery: false, ...extra });
const count = (events, prefix) => events.filter((e) => e.startsWith(prefix)).length;

// ---- parseArgv ----

test('parseArgv: accepts the known subcommands', () => {
  assert.deepEqual(parseArgv(['status']), { cmd: 'status', permissionId: undefined });
  assert.deepEqual(parseArgv(['lost-access', 'anyoneWithLink']), { cmd: 'lost-access', permissionId: 'anyoneWithLink' });
});

test('parseArgv: rejects unknown subcommands, missing and odd permission IDs', () => {
  assert.throws(() => parseArgv([]), /usage/);
  assert.throws(() => parseArgv(['nope']), /usage/);
  assert.throws(() => parseArgv(['lost-access']), /usage/);
  assert.throws(() => parseArgv(['lost-access', 'a/b']), /usage/);
  for (const odd of ['.', '..', 'a.b', 'a b', 'a%2Fb', 'x'.repeat(129)]) {
    assert.throws(() => parseArgv(['lost-access', odd]), /usage/, odd);
  }
  assert.deepEqual(parseArgv(['lost-access', 'a_B-9']), { cmd: 'lost-access', permissionId: 'a_B-9' });
  assert.throws(() => parseArgv(['status', 'extra']), /usage/);
});

// ---- assertTestTarget ----

test('assertTestTarget: passes for a phase1- PDF directly under the test folder', () => {
  assert.doesNotThrow(() => assertTestTarget({ name: 'phase1-a.pdf', mimeType: 'application/pdf', parents: [FOLDER] }, FOLDER));
});

test('assertTestTarget: stops on a missing name marker, a wrong parent or a non-PDF', () => {
  assert.throws(() => assertTestTarget({ name: 'invoice.pdf', mimeType: 'application/pdf', parents: [FOLDER] }, FOLDER), CheckError);
  assert.throws(() => assertTestTarget({ name: 'phase1-a.pdf', mimeType: 'application/pdf', parents: ['other'] }, FOLDER), CheckError);
  assert.throws(() => assertTestTarget({ name: 'phase1-a.pdf', mimeType: 'application/pdf' }, FOLDER), CheckError);
  assert.throws(() => assertTestTarget({ name: 'phase1-a.txt', mimeType: 'text/plain', parents: [FOLDER] }, FOLDER), CheckError);
});

// ---- checkAnonymous ----

test('checkAnonymous: a PDF body is public', async () => {
  assert.equal(await checkAnonymous(FILE, async () => pdfResponse()), 'public');
});

test('checkAnonymous: a redirect to accounts.google.com, 401 and 403 are private', async () => {
  assert.equal(await checkAnonymous(FILE, async () => loginResponse()), 'private');
  assert.equal(await checkAnonymous(FILE, async () => new Response('x', { status: 401 })), 'private');
  assert.equal(await checkAnonymous(FILE, async () => new Response('x', { status: 403 })), 'private');
});

test('checkAnonymous: an unexpected page or a network failure is unknown', async () => {
  assert.equal(await checkAnonymous(FILE, async () => new Response('<html>hi</html>', { status: 200 })), 'unknown');
  assert.equal(await checkAnonymous(FILE, async () => new Response(null, { status: 404 })), 'unknown');
  assert.equal(await checkAnonymous(FILE, async () => { throw new TypeError('fetch failed'); }), 'unknown');
});

// ---- getSaToken ----

test('getSaToken: impersonates the service account with the Drive scope', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return json(200, { accessToken: 'sa-token' });
  };
  const execFileSyncImpl = (cmd, args) => {
    assert.equal(cmd, 'gcloud');
    assert.deepEqual(args, ['auth', 'print-access-token']);
    return 'user-token\n';
  };
  const token = await getSaToken(ENV, { fetchImpl, execFileSyncImpl });
  assert.equal(token, 'sa-token');
  assert.equal(calls[0].url, `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${SA}:generateAccessToken`);
  assert.equal(calls[0].init.headers.authorization, 'Bearer user-token');
  assert.equal(calls[0].init.headers['x-goog-user-project'], 'project-x');
  assert.deepEqual(JSON.parse(calls[0].init.body), { scope: ['https://www.googleapis.com/auth/drive'], lifetime: '600s' });
});

test('getSaToken: a gcloud failure is reported without its output', async () => {
  const execFileSyncImpl = () => {
    const e = new Error('Command failed: secret-in-message');
    e.stderr = Buffer.from('secret-in-stderr');
    throw e;
  };
  await assert.rejects(
    () => getSaToken(ENV, { fetchImpl: async () => json(200, {}), execFileSyncImpl }),
    (e) => e instanceof CheckError && !/secret/.test(e.message),
  );
});

test('getSaToken: rejects a malformed service account address and an empty token response', async () => {
  const execFileSyncImpl = () => 'user-token';
  await assert.rejects(
    () => getSaToken({ ...ENV, VERIFY_SA_EMAIL: 'a/b@x' }, { fetchImpl: async () => json(200, {}), execFileSyncImpl }),
    CheckError,
  );
  await assert.rejects(
    () => getSaToken(ENV, { fetchImpl: async () => json(200, {}), execFileSyncImpl }),
    CheckError,
  );
});

// ---- main wiring ----

test('main: a missing environment variable is reported by name', async () => {
  const t = setup();
  t.deps.env = { ...ENV, DRIVE_TEST_FILE_ID: '' };
  await assert.rejects(() => run(t, 'status'), /missing environment variable: DRIVE_TEST_FILE_ID/);
  assert.equal(t.events.length, 0);
});

test('main: inherited needs DRIVE_TEST_INHERITED_FILE_ID, the others do not', async () => {
  const t = setup();
  const { DRIVE_TEST_INHERITED_FILE_ID: _omit, ...withoutInherited } = ENV;
  t.deps.env = withoutInherited;
  await assert.rejects(() => run(t, 'inherited'), /missing environment variable: DRIVE_TEST_INHERITED_FILE_ID/);
  assert.equal(await run(t, 'status'), 0);
});

test('main: the borrowed token reaches Drive and the requested fields come back (no getToken override)', async () => {
  const drive = fakeDrive({ permissions: { [FILE]: [anyone()] } });
  const seen = [];
  const logs = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    if (u.hostname === 'iamcredentials.googleapis.com') {
      seen.push({ iam: true, headers: init.headers });
      return json(200, { accessToken: 'borrowed-token' });
    }
    if (u.hostname === 'www.googleapis.com') seen.push({ iam: false, headers: init.headers });
    return drive.fetchImpl(url, init);
  };
  const execFileSyncImpl = () => 'user-token\n';
  const code = await main(['status'], { env: ENV, fetchImpl, execFileSyncImpl, log: (m) => logs.push(m), sleep: async () => {} });
  assert.equal(code, 0);
  const iam = seen.filter((r) => r.iam);
  const driveCalls = seen.filter((r) => !r.iam);
  assert.equal(iam.length, 1);
  assert.equal(iam[0].headers.authorization, 'Bearer user-token');
  assert.equal(iam[0].headers['x-goog-user-project'], 'project-x');
  assert.ok(driveCalls.length >= 3);
  assert.ok(driveCalls.every((r) => r.headers.authorization === 'Bearer borrowed-token'), 'Drive gets the borrowed token');
  const out = logs.join('\n');
  assert.match(out, /canShare=true writersCanShare=true/);
  assert.match(out, /anyone permissions: 1 \(allowFileDiscovery=false\)/);
  assert.match(out, /owner of the PDF .*: same/);
});

// ---- status ----

test('status: reports sharing flags and a matching owner without printing IDs', async () => {
  const t = setup({ permissions: { [FILE]: [anyone()] } });
  assert.equal(await run(t, 'status'), 0);
  const out = t.text();
  assert.match(out, /canShare=true/);
  assert.match(out, /writersCanShare=true/);
  assert.match(out, /anyone permissions: 1/);
  assert.match(out, /allowFileDiscovery=false/);
  assert.match(out, /owner of the PDF .*: same/);
  assert.match(out, /anonymous access \(reference only\): public/);
  assert.ok(!out.includes(FILE) && !out.includes(FOLDER) && !out.includes('owner1'));
});

test('status: reports a different owner as different', async () => {
  const t = setup({ files: { [FILE]: { name: 'phase1-test.pdf', mimeType: 'application/pdf', parents: [FOLDER], owners: [{ permissionId: 'someone-else' }], capabilities: { canShare: false } } } });
  await run(t, 'status');
  assert.match(t.text(), /: different/);
  assert.match(t.text(), /anyone permissions: 0/);
  assert.ok(!t.text().includes('someone-else'));
});

test('status: reports an unknown owner comparison when owners are missing', async () => {
  const t = setup({ files: { [FOLDER]: { name: 'phase1-folder', mimeType: 'application/vnd.google-apps.folder' } } });
  await run(t, 'status');
  assert.match(t.text(), /: unknown/);
});

test('status: a permissions.list failure fails instead of reporting private', async () => {
  const t = setup({
    hook: ({ kind }) => (kind === 'perm-list' ? json(403, { error: { errors: [{ reason: 'insufficientFilePermissions' }] } }) : undefined),
  });
  await assert.rejects(() => run(t, 'status'), /public access may remain/);
});

test('status: a 200 list without a permissions array, or with a next page, is "cannot tell"', async () => {
  const noArray = setup({ hook: ({ kind }) => (kind === 'perm-list' ? json(200, {}) : undefined) });
  await assert.rejects(() => run(noArray, 'status'), /public access may remain/);
  const nextPage = setup({ hook: ({ kind }) => (kind === 'perm-list' ? json(200, { permissions: [], nextPageToken: 'more' }) : undefined) });
  await assert.rejects(() => run(nextPage, 'status'), /public access may remain/);
});

test('status: asks permissions.list for nextPageToken as well', async () => {
  const masks = [];
  const t = setup({ hook: ({ kind, fields }) => { if (kind === 'perm-list') masks.push(fields); } });
  await run(t, 'status');
  assert.match(masks[0], /nextPageToken/);
  assert.match(masks[0], /permissions\(id,type,role,allowFileDiscovery\)/);
});

// ---- grant ----

test('grant: stops without any permission call when the target has no phase1- name', async () => {
  const t = setup({ files: { [FILE]: { name: 'invoice.pdf', mimeType: 'application/pdf', parents: [FOLDER] } } });
  await assert.rejects(() => run(t, 'grant'), CheckError);
  assert.equal(count(t.events, 'perm-'), 0);
});

test('grant: stops when the parent is not the test folder or the file is not a PDF', async () => {
  const wrongParent = setup({ files: { [FILE]: { name: 'phase1-a.pdf', mimeType: 'application/pdf', parents: ['elsewhere'] } } });
  await assert.rejects(() => run(wrongParent, 'grant'), CheckError);
  assert.equal(count(wrongParent.events, 'perm-'), 0);
  const notPdf = setup({ files: { [FILE]: { name: 'phase1-a.txt', mimeType: 'text/plain', parents: [FOLDER] } } });
  await assert.rejects(() => run(notPdf, 'grant'), CheckError);
  assert.equal(count(notPdf.events, 'perm-'), 0);
});

test('grant: stops without creating when an anyone permission already exists', async () => {
  const t = setup({ permissions: { [FILE]: [anyone()] } });
  await assert.rejects(() => run(t, 'grant'), /already exists/);
  assert.equal(count(t.events, 'perm-create'), 0);
  assert.equal(count(t.events, 'perm-delete'), 0);
});

test('grant: sends the same anyone/reader grant twice in order and stays public', async () => {
  const bodies = [];
  const t = setup({ hook: ({ kind, body }) => { if (kind === 'perm-create') bodies.push(body); } });
  assert.equal(await run(t, 'grant'), 0);
  assert.deepEqual(bodies, [
    { type: 'anyone', role: 'reader', allowFileDiscovery: false },
    { type: 'anyone', role: 'reader', allowFileDiscovery: false },
  ]);
  assert.equal(count(t.events, 'perm-delete'), 0);
  assert.deepEqual(t.state.permissions[FILE].map((p) => p.type), ['anyone']);
  assert.match(t.text(), /grant 1: HTTP 200/);
  assert.match(t.text(), /grant 2: HTTP 200 .*same permission ID: yes/);
  assert.match(t.text(), /allowFileDiscovery=false/);
  assert.match(t.text(), /anonymous check: public/);
  assert.match(t.text(), /revoke/);
});

test('grant: the second request is recorded, not fatal, when Drive rejects it', async () => {
  const t = setup({
    hook: ({ kind, n }) => (kind === 'perm-create' && n === 2 ? json(409, { error: { errors: [{ reason: 'duplicate' }] } }) : undefined),
  });
  assert.equal(await run(t, 'grant'), 0);
  assert.match(t.text(), /grant 2: HTTP 409 \(duplicate\)/);
});

test('grant: polls every 5 seconds for up to 60 seconds, then still succeeds', async () => {
  const t = setup();
  const original = t.deps.fetchImpl;
  t.deps.fetchImpl = async (url, init) => (new URL(url).hostname === 'drive.google.com' ? loginResponse() : original(url, init));
  assert.equal(await run(t, 'grant'), 0);
  assert.equal(t.sleeps.length, 12);
  assert.ok(t.sleeps.every((ms) => ms === 5000));
  assert.match(t.text(), /anonymous check: private after 60 s \(reference only\)/);
});

test('grant cleanup: a failure after the first grant removes the permission and exits non-zero', async () => {
  const t = setup({
    hook: ({ kind, n }) => (kind === 'perm-list' && n === 2 ? json(500, {}) : undefined),
  });
  await assert.rejects(() => run(t, 'grant'), /HTTP 500 \(unknown\); the public permission was removed/);
  assert.equal(t.state.permissions[FILE].length, 0);
  assert.equal(count(t.events, 'perm-delete'), 1);
});

test('grant cleanup: a timed-out grant that did apply is removed', async () => {
  const t = setup({
    hook: async ({ kind, n }) => {
      if (kind === 'perm-create' && n === 1) {
        t.state.permissions[FILE].push(anyone());
        throw new DOMException('timed out', 'TimeoutError');
      }
    },
  });
  await assert.rejects(() => run(t, 'grant'), /timeout.*removed/s);
  assert.equal(t.state.permissions[FILE].length, 0);
});

test('grant cleanup: when the removal fails too, manual steps are printed and the exit is non-zero', async () => {
  const t = setup({
    hook: ({ kind, n }) => {
      if (kind === 'perm-list' && n === 2) return json(500, {});
      if (kind === 'perm-delete') return json(500, {});
    },
  });
  await assert.rejects(() => run(t, 'grant'), /COULD NOT confirm removal/);
  assert.match(t.text(), /Restricted/);
  assert.equal(t.state.permissions[FILE].length, 1);
});

test('grant cleanup: SIGINT during a grant request waits for it, then removes the permission', async () => {
  const t = setup({
    hook: async ({ kind, n, events }) => {
      if (kind === 'perm-create' && n === 1) {
        t.signals.emit('SIGINT');
        await new Promise((resolve) => setTimeout(resolve, 5));
        events.push('create-request-finished');
      }
    },
  });
  await assert.rejects(() => run(t, 'grant'), /interrupted by signal; the public permission was removed/);
  const finished = t.events.indexOf('create-request-finished');
  const deleted = t.events.findIndex((e) => e.startsWith('perm-delete'));
  assert.ok(finished >= 0 && deleted > finished, 'the delete must come after the in-flight request finished');
  assert.equal(count(t.events, 'perm-create'), 1);
  assert.equal(t.state.permissions[FILE].length, 0);
  assert.equal(t.signals.handlers.SIGINT, undefined, 'handlers are removed afterwards');
});

test('grant cleanup: a second signal prints the manual steps and exits at once', async () => {
  const t = setup({
    hook: async ({ kind, n }) => {
      if (kind === 'perm-create' && n === 1) {
        t.signals.emit('SIGTERM');
        t.signals.emit('SIGTERM');
      }
    },
  });
  await assert.rejects(() => run(t, 'grant'), /interrupted/);
  assert.deepEqual(t.exits, [1]);
  assert.match(t.text(), /Restricted/);
});

const forbidden = () => json(403, { error: { errors: [{ reason: 'forbidden' }] } });

test('grant cleanup: a first grant that is refused says nothing was public, not "removed"', async () => {
  const t = setup({ hook: ({ kind, n }) => (kind === 'perm-create' && n === 1 ? forbidden() : undefined) });
  await assert.rejects(() => run(t, 'grant'), (e) => /HTTP 403/.test(e.message) && /no public permission was left/.test(e.message) && !/was removed/.test(e.message));
  assert.equal(count(t.events, 'perm-delete'), 0);
  assert.equal(t.sleeps.length, 0, 'a refused grant is not an unknown result');
});

test('grant cleanup: a first grant that never reached Drive is re-checked after a pause and removed if it appeared late', async () => {
  const t = setup({
    hook: ({ kind, n }) => {
      if (kind === 'perm-create' && n === 1) throw new DOMException('timed out', 'TimeoutError');
    },
  });
  t.deps.sleep = async (ms) => {
    t.sleeps.push(ms);
    t.state.permissions[FILE].push(anyone());
  };
  await assert.rejects(() => run(t, 'grant'), (e) => /timeout/.test(e.message) && /was removed/.test(e.message) && /status/.test(e.message));
  assert.equal(t.sleeps.length, 1);
  assert.ok(t.sleeps[0] >= 1000 && t.sleeps[0] <= 10_000);
  assert.equal(t.state.permissions[FILE].length, 0);
  assert.equal(count(t.events, 'perm-delete'), 1);
});

test('grant cleanup: an unknown grant that stays absent is reported as nothing public, with a pointer to status', async () => {
  const t = setup({ hook: ({ kind, n }) => { if (kind === 'perm-create' && n === 1) throw new DOMException('timed out', 'TimeoutError'); } });
  await assert.rejects(() => run(t, 'grant'), (e) => /no public permission was left/.test(e.message) && /status/.test(e.message));
  assert.equal(t.sleeps.length, 1);
});

test('grant cleanup: every delete is tried and logged, and only the final list decides', async () => {
  const t = setup({
    hook: ({ kind, n, permId }) => {
      if (kind === 'perm-list' && n === 2) {
        t.state.permissions[FILE].push(anyone({ id: 'second' }));
        return json(500, {});
      }
      if (kind === 'perm-delete' && permId === 'anyoneWithLink') return json(500, {});
    },
  });
  await assert.rejects(() => run(t, 'grant'), /COULD NOT confirm removal/);
  assert.ok(count(t.events, 'perm-delete:FILE:second') >= 1, 'the second delete runs although the first failed');
  assert.match(t.text(), /cleanup delete: HTTP 500 \(unknown\)/);
  assert.match(t.text(), /cleanup delete: HTTP 204/);
  assert.match(t.text(), /Restricted/);
  assert.equal(t.state.permissions[FILE].length, 1);
});

test('grant cleanup: when the first cleanup list fails, the confirming list still triggers a delete round', async () => {
  const t = setup({
    hook: ({ kind, n }) => (kind === 'perm-list' && (n === 2 || n === 3) ? json(500, {}) : undefined),
  });
  await assert.rejects(() => run(t, 'grant'), /HTTP 500 \(unknown\); the public permission was removed/);
  assert.equal(count(t.events, 'perm-delete'), 1, 'the permission found by the confirming list is deleted');
  assert.equal(t.state.permissions[FILE].length, 0);
  assert.match(t.text(), /cleanup list: .*HTTP 500/);
});

test('grant cleanup: a retried delete round has a limit, and the outcome is "could not confirm"', async () => {
  const t = setup({
    hook: ({ kind, n }) => {
      if (kind === 'perm-list' && n === 2) return json(500, {});
      if (kind === 'perm-delete') return json(500, {});
    },
  });
  await assert.rejects(() => run(t, 'grant'), /COULD NOT confirm removal/);
  assert.equal(count(t.events, 'perm-delete'), 2, 'one delete round plus one more, never an endless loop');
  assert.equal(t.state.permissions[FILE].length, 1);
});

test('grant cleanup: when the cleanup list and the confirming list both fail, nothing is claimed', async () => {
  const t = setup({
    hook: ({ kind, n }) => (kind === 'perm-list' && n >= 2 ? json(500, {}) : undefined),
  });
  await assert.rejects(() => run(t, 'grant'), /COULD NOT confirm removal/);
  assert.equal(count(t.events, 'perm-delete'), 0);
  assert.match(t.text(), /Restricted/);
});

test('grant cleanup: a delete that fails but leaves the list empty still counts as private', async () => {
  const t = setup({
    hook: ({ kind, n }) => {
      if (kind === 'perm-list' && n === 2) return json(500, {});
      if (kind === 'perm-delete') {
        t.state.permissions[FILE].length = 0;
        return json(500, {});
      }
    },
  });
  await assert.rejects(() => run(t, 'grant'), (e) => !/COULD NOT/.test(e.message) && !/was removed/.test(e.message));
});

test('grant cleanup: an unexpected error is shown through safeMessage, never swallowed or leaked', async () => {
  const t = setup({
    hook: ({ kind, n }) => {
      if (kind === 'perm-list' && n === 2) return json(500, {});
      if (kind === 'perm-list' && n >= 3) return json(200, { permissions: [null] });
    },
  });
  await assert.rejects(() => run(t, 'grant'), /COULD NOT confirm removal/);
  assert.match(t.text(), /unexpected error: TypeError/);
  assert.doesNotMatch(t.text(), /Cannot read/);
});

test('grant: an empty body on the first grant does not break the ID comparison', async () => {
  const t = setup({
    hook: ({ kind, n }) => {
      if (kind === 'perm-create' && n === 1) {
        t.state.permissions[FILE].push(anyone());
        return json(200);
      }
    },
  });
  assert.equal(await run(t, 'grant'), 0);
  assert.match(t.text(), /grant 2: HTTP 200 .*same permission ID: no/);
});

// ---- grant: signals ----

const interrupted = /interrupted by signal; the public permission was removed/;

test('grant signals: SIGHUP is handled like SIGINT, and every handler is removed afterwards', async () => {
  const t = setup({ hook: ({ kind, n }) => { if (kind === 'perm-create' && n === 1) t.signals.emit('SIGHUP'); } });
  await assert.rejects(() => run(t, 'grant'), interrupted);
  assert.equal(t.state.permissions[FILE].length, 0);
  assert.deepEqual(Object.keys(t.signals.handlers), []);
});

test('grant signals: a signal during the last anonymous check still ends in a removal', async () => {
  const t = setup();
  const original = t.deps.fetchImpl;
  let checks = 0;
  t.deps.fetchImpl = async (url, init) => {
    if (new URL(url).hostname !== 'drive.google.com') return original(url, init);
    checks += 1;
    if (checks === 13) t.signals.emit('SIGINT');
    return loginResponse();
  };
  await assert.rejects(() => run(t, 'grant'), interrupted);
  assert.equal(checks, 13);
  assert.equal(t.state.permissions[FILE].length, 0);
  assert.deepEqual(t.exits, []);
});

test('grant signals: a signal during the wait cuts the wait short and removes at once', async () => {
  const t = setup();
  const original = t.deps.fetchImpl;
  t.deps.fetchImpl = async (url, init) => (new URL(url).hostname === 'drive.google.com' ? loginResponse() : original(url, init));
  t.deps.sleep = (ms, signal) => new Promise((resolve, reject) => {
    t.sleeps.push(ms);
    signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    t.signals.emit('SIGTERM');
  });
  await assert.rejects(() => run(t, 'grant'), interrupted);
  assert.equal(t.sleeps.length, 1, 'no further waiting after the signal');
  assert.equal(t.state.permissions[FILE].length, 0);
});

test('grant signals: a signal during the anonymous check aborts that request', async () => {
  const t = setup();
  const original = t.deps.fetchImpl;
  let aborted;
  t.deps.fetchImpl = async (url, init) => {
    if (new URL(url).hostname !== 'drive.google.com') return original(url, init);
    t.signals.emit('SIGINT');
    aborted = await Promise.race([
      new Promise((resolve) => (init.signal.aborted ? resolve(true) : init.signal.addEventListener('abort', () => resolve(true)))),
      new Promise((resolve) => setTimeout(() => resolve(false), 200)),
    ]);
    throw new TypeError('fetch failed');
  };
  await assert.rejects(() => run(t, 'grant'), interrupted);
  assert.equal(aborted, true, 'the request was aborted by the signal');
  assert.equal(t.state.permissions[FILE].length, 0);
});

test('grant signals: the permission requests themselves are not aborted by a signal', async () => {
  const signalsSeen = [];
  const t = setup({ hook: ({ kind, n }) => { if (kind === 'perm-create' && n === 1) t.signals.emit('SIGINT'); } });
  const original = t.deps.fetchImpl;
  t.deps.fetchImpl = async (url, init) => {
    if (/permissions/.test(url) && init.method !== 'GET') signalsSeen.push(init.signal);
    return original(url, init);
  };
  await assert.rejects(() => run(t, 'grant'), interrupted);
  assert.ok(signalsSeen.length >= 2);
  assert.ok(signalsSeen.every((sig) => !sig.aborted), 'create and delete ran to the end');
});

test('grant signals: a signal during the second grant removes the permission', async () => {
  const t = setup({ hook: ({ kind, n }) => { if (kind === 'perm-create' && n === 2) t.signals.emit('SIGINT'); } });
  await assert.rejects(() => run(t, 'grant'), interrupted);
  assert.equal(count(t.events, 'perm-create'), 2);
  assert.equal(t.state.permissions[FILE].length, 0);
});

test('grant signals: a signal during the permissions list removes the permission', async () => {
  const t = setup({ hook: ({ kind, n }) => { if (kind === 'perm-list' && n === 2) t.signals.emit('SIGINT'); } });
  await assert.rejects(() => run(t, 'grant'), interrupted);
  assert.equal(t.state.permissions[FILE].length, 0);
});

test('grant signals: a request that fails after the signal still goes through the cleanup', async () => {
  const t = setup({
    hook: ({ kind, n }) => {
      if (kind === 'perm-create' && n === 1) {
        t.state.permissions[FILE].push(anyone());
        t.signals.emit('SIGINT');
        return json(500, {});
      }
    },
  });
  await assert.rejects(() => run(t, 'grant'), /HTTP 500.*was removed/s);
  assert.equal(t.state.permissions[FILE].length, 0);
  const second = setup({ hook: ({ kind, n }) => { if (kind === 'perm-create' && n === 2) { second.signals.emit('SIGINT'); return json(409, {}); } } });
  await assert.rejects(() => run(second, 'grant'), interrupted);
  assert.equal(second.state.permissions[FILE].length, 0);
});

test('grant signals: a signal during the cleanup does not stop it, and a second one prints the manual steps', async () => {
  const one = setup({
    hook: ({ kind, n }) => {
      if (kind === 'perm-list' && n === 2) return json(500, {});
      if (kind === 'perm-delete') one.signals.emit('SIGINT');
    },
  });
  await assert.rejects(() => run(one, 'grant'), /was removed/);
  assert.equal(one.state.permissions[FILE].length, 0);
  assert.deepEqual(one.exits, []);

  const two = setup({
    hook: ({ kind, n }) => {
      if (kind === 'perm-list' && n === 2) return json(500, {});
      if (kind === 'perm-delete') {
        two.signals.emit('SIGINT');
        two.signals.emit('SIGINT');
      }
    },
  });
  await assert.rejects(() => run(two, 'grant'), /was removed/);
  assert.deepEqual(two.exits, [1]);
  assert.match(two.text(), /Restricted/);
});

test('grant signals: a real SIGINT to a child process waits for the request, then removes the permission', { timeout: 30_000 }, async () => {
  const child = spawn(process.execPath, [path.join(__dirname, 'sigint-child.fixture.js')], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  child.stdout.on('data', (d) => {
    stdout += d;
    if (/^READY$/m.test(stdout) && !child.killed) child.kill('SIGINT');
  });
  const [code, signal] = await new Promise((resolve) => child.on('close', (c, s) => resolve([c, s])));
  assert.equal(signal, null, 'the child handled the signal itself');
  assert.equal(code, 1);
  assert.match(stderr, /interrupted by signal; the public permission was removed/);
  assert.match(stdout, /^DELETED$/m);
  assert.match(stdout, /interrupted: waiting for the request in flight/);
});

// ---- revoke ----

test('revoke: removes the permission, repeats the delete and confirms with permissions.list', async () => {
  const t = setup({ permissions: { [FILE]: [anyone()] } });
  assert.equal(await run(t, 'revoke'), 0);
  assert.match(t.text(), /revoke 1: HTTP 204/);
  assert.match(t.text(), /revoke 2: HTTP 404 \(notFound\)/);
  assert.match(t.text(), /no anyone permission \(confirmed by permissions\.list\)/);
  assert.match(t.text(), /anonymous access \(reference only\): private/);
  const kinds = t.events.filter((e) => e.startsWith('perm-'));
  assert.deepEqual(kinds, ['perm-list:FILE', 'perm-delete:FILE:anyoneWithLink', 'perm-delete:FILE:anyoneWithLink', 'perm-list:FILE']);
});

test('revoke: succeeds when the second delete is 404 and the list is empty even if files.get fails', async () => {
  const t = setup({
    permissions: { [FILE]: [anyone()] },
    hook: ({ kind }) => (kind === 'file' ? json(403, {}) : undefined),
  });
  assert.equal(await run(t, 'revoke'), 0);
});

test('revoke: a files.get 404 (unreadable name) goes on and removes the permission', async () => {
  const t = setup({
    permissions: { [FILE]: [anyone()] },
    hook: ({ kind }) => (kind === 'file' ? json(404, { error: { errors: [{ reason: 'notFound' }] } }) : undefined),
  });
  assert.equal(await run(t, 'revoke'), 0);
  assert.equal(t.state.permissions[FILE].length, 0);
});

test('revoke: a files.get 5xx stops without any change and says to run it again', async () => {
  const t = setup({
    permissions: { [FILE]: [anyone()] },
    hook: ({ kind }) => (kind === 'file' ? json(503, {}) : undefined),
  });
  await assert.rejects(() => run(t, 'revoke'), (e) => /HTTP 503/.test(e.message) && /run revoke again/.test(e.message) && /nothing was changed/.test(e.message));
  assert.equal(count(t.events, 'perm-'), 0);
  assert.equal(t.state.permissions[FILE].length, 1);
});

test('revoke: a files.get network failure stops without any change', async () => {
  const t = setup({
    permissions: { [FILE]: [anyone()] },
    hook: ({ kind }) => {
      if (kind === 'file') throw new TypeError('fetch failed');
    },
  });
  await assert.rejects(() => run(t, 'revoke'), (e) => /HTTP 0/.test(e.message) && /run revoke again/.test(e.message));
  assert.equal(count(t.events, 'perm-'), 0);
});

test('revoke: a 404 on the second delete with a failing permissions.list is a failure, whatever files.get says', async () => {
  let lists = 0;
  const t = setup({
    permissions: { [FILE]: [anyone()] },
    hook: ({ kind }) => {
      if (kind === 'perm-list' && ++lists === 2) return json(404, { error: { errors: [{ reason: 'notFound' }] } });
    },
  });
  await assert.rejects(() => run(t, 'revoke'), /public access may remain/);
  assert.equal(count(t.events, 'file:'), 1, 'files.get is only the name check, never evidence');
});

test('revoke: also fails when the second list is 403', async () => {
  let lists = 0;
  const t = setup({
    permissions: { [FILE]: [anyone()] },
    hook: ({ kind }) => (kind === 'perm-list' && ++lists === 2 ? json(403, { error: { errors: [{ reason: 'forbidden' }] } }) : undefined),
  });
  await assert.rejects(() => run(t, 'revoke'), /public access may remain/);
});

test('revoke: fails when the permission is still there after the delete', async () => {
  const t = setup({
    permissions: { [FILE]: [anyone()] },
    hook: ({ kind }) => (kind === 'perm-delete' ? json(204) : undefined),
  });
  await assert.rejects(() => run(t, 'revoke'), /still present/);
});

test('revoke: already private succeeds without deleting', async () => {
  const t = setup();
  assert.equal(await run(t, 'revoke'), 0);
  assert.match(t.text(), /already private/);
  assert.equal(count(t.events, 'perm-delete'), 0);
});

test('revoke: fails when the first list cannot be read', async () => {
  const t = setup({ hook: ({ kind }) => (kind === 'perm-list' ? json(404, { error: { errors: [{ reason: 'notFound' }] } }) : undefined) });
  await assert.rejects(() => run(t, 'revoke'), /public access may remain/);
  assert.equal(count(t.events, 'perm-delete'), 0);
});

test('revoke: a failed first delete fails and prints the manual steps', async () => {
  const t = setup({
    permissions: { [FILE]: [anyone()] },
    hook: ({ kind }) => (kind === 'perm-delete' ? json(403, { error: { errors: [{ reason: 'forbidden' }] } }) : undefined),
  });
  await assert.rejects(() => run(t, 'revoke'), /could not remove/);
  assert.match(t.text(), /Restricted/);
});

// ---- lost-access ----

test('lost-access: stops without deleting while canShare is still true', async () => {
  const t = setup({ permissions: { [FILE]: [anyone()] } });
  await assert.rejects(() => run(t, 'lost-access', 'anyoneWithLink'), /not taken effect/);
  assert.equal(count(t.events, 'perm-delete'), 0);
});

test('lost-access: with canShare false it records files.get, permissions.list and permissions.delete', async () => {
  const t = setup({
    permissions: { [FILE]: [anyone()] },
    files: { [FILE]: { name: 'phase1-test.pdf', mimeType: 'application/pdf', parents: [FOLDER], capabilities: { canShare: false } } },
    hook: ({ kind }) => {
      if (kind === 'perm-list') return json(403, { error: { errors: [{ reason: 'insufficientFilePermissions' }] } });
      if (kind === 'perm-delete') return json(403, { error: { errors: [{ reason: 'insufficientFilePermissions' }] } });
    },
  });
  assert.equal(await run(t, 'lost-access', 'anyoneWithLink'), 0);
  assert.match(t.text(), /files\.get: HTTP 200 \(canShare=false\)/);
  assert.match(t.text(), /permissions\.list: HTTP 403 \(insufficientFilePermissions\)/);
  assert.match(t.text(), /permissions\.delete: HTTP 403 \(insufficientFilePermissions\)/);
  assert.equal(count(t.events, 'perm-delete'), 1);
});

test('lost-access: files.get 404 also lets the delete run', async () => {
  const t = setup({
    permissions: { [FILE]: [anyone()] },
    hook: ({ kind }) => (kind === 'file' ? json(404, { error: { errors: [{ reason: 'notFound' }] } }) : undefined),
  });
  assert.equal(await run(t, 'lost-access', 'anyoneWithLink'), 0);
  assert.match(t.text(), /files\.get: HTTP 404 \(notFound\)/);
  assert.match(t.text(), /permissions\.list: HTTP 200 \(anyone permissions: 1\)/);
  assert.match(t.text(), /permissions\.delete: HTTP 204/);
});

test('lost-access: any other files.get failure stops without deleting', async () => {
  const t = setup({ hook: ({ kind }) => (kind === 'file' ? json(503, {}) : undefined) });
  await assert.rejects(() => run(t, 'lost-access', 'anyoneWithLink'), /HTTP 503/);
  assert.equal(count(t.events, 'perm-delete'), 0);
});

test('revoke: stops without any change when the target name lacks the phase1- marker', async () => {
  const t = setup({
    permissions: { [FILE]: [anyone()] },
    files: { [FILE]: { name: 'invoice.pdf', mimeType: 'application/pdf', parents: [FOLDER] } },
  });
  await assert.rejects(() => run(t, 'revoke'), /lacks the phase1- marker; nothing was changed/);
  assert.equal(count(t.events, 'perm-'), 0);
});

test('revoke: a phase1- file that was moved out of the test folder can still be revoked', async () => {
  const t = setup({
    permissions: { [FILE]: [anyone()] },
    files: { [FILE]: { name: 'phase1-test.pdf', mimeType: 'application/pdf', parents: ['elsewhere'] } },
  });
  assert.equal(await run(t, 'revoke'), 0);
  assert.equal(t.state.permissions[FILE].length, 0);
});

test('lost-access: stops without any change when the target name lacks the phase1- marker', async () => {
  const t = setup({
    permissions: { [FILE]: [anyone()] },
    files: { [FILE]: { name: 'invoice.pdf', mimeType: 'application/pdf', parents: [FOLDER], capabilities: { canShare: false } } },
  });
  await assert.rejects(() => run(t, 'lost-access', 'anyoneWithLink'), /lacks the phase1- marker; nothing was changed/);
  assert.equal(count(t.events, 'perm-'), 0);
});

test('lost-access: an unreadable name (403) does not block the recording', async () => {
  const t = setup({
    permissions: { [FILE]: [anyone()] },
    hook: ({ kind }) => (kind === 'file' ? forbidden() : undefined),
  });
  assert.equal(await run(t, 'lost-access', 'anyoneWithLink'), 0);
  assert.match(t.text(), /files\.get: HTTP 403 \(forbidden\)/);
  assert.equal(count(t.events, 'perm-delete'), 1);
});

// ---- inherited ----

function inheritedSetup(hook) {
  return setup({ permissions: { [INHERITED]: [anyone()] }, hook });
}

test('inherited: a 403 on the delete is recorded and the run ends normally', async () => {
  const t = inheritedSetup(({ kind }) => (kind === 'perm-delete' ? json(403, { error: { errors: [{ reason: 'cannotDeleteInheritedPermission' }] } }) : undefined));
  assert.equal(await run(t, 'inherited'), 0);
  assert.match(t.text(), /permissions\.delete: HTTP 403 \(cannotDeleteInheritedPermission\)/);
  assert.match(t.text(), /anyone permission remains afterwards: yes/);
  assert.ok(!t.text().includes(INHERITED) && !t.text().includes(SUBFOLDER));
});

test('inherited: a delete that works is recorded as such', async () => {
  const t = inheritedSetup();
  assert.equal(await run(t, 'inherited'), 0);
  assert.match(t.text(), /permissions\.delete: HTTP 204/);
  assert.match(t.text(), /anyone permission remains afterwards: no/);
});

test('inherited: stops without deleting when the target is not one level below the test folder', async () => {
  const direct = setup({
    files: { [INHERITED]: { name: 'phase1-x.pdf', mimeType: 'application/pdf', parents: [FOLDER] } },
    permissions: { [INHERITED]: [anyone()] },
  });
  await assert.rejects(() => run(direct, 'inherited'), CheckError);
  assert.equal(count(direct.events, 'perm-delete'), 0);

  const badName = setup({
    files: { [SUBFOLDER]: { name: 'other', mimeType: 'application/vnd.google-apps.folder', parents: [FOLDER] } },
    permissions: { [INHERITED]: [anyone()] },
  });
  await assert.rejects(() => run(badName, 'inherited'), CheckError);
  assert.equal(count(badName.events, 'perm-delete'), 0);

  const badFileName = setup({
    files: { [INHERITED]: { name: 'invoice.pdf', mimeType: 'application/pdf', parents: [SUBFOLDER] } },
    permissions: { [INHERITED]: [anyone()] },
  });
  await assert.rejects(() => run(badFileName, 'inherited'), CheckError);
  assert.equal(count(badFileName.events, 'perm-delete'), 0);
});

test('inherited: stops when there is no anyone permission to test against', async () => {
  const t = setup();
  await assert.rejects(() => run(t, 'inherited'), /nothing to test/);
  assert.equal(count(t.events, 'perm-delete'), 0);
});
