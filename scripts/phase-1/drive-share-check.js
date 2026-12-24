/**
 * @module scripts/phase-1/drive-share-check
 * Throwaway Phase 1 check: verifies whether a service account can add and remove an
 * "anyone with the link" permission on a Drive PDF (`phase1-` test files only).
 * Nothing here prints file IDs, folder IDs, file names, URLs or owners.
 */
'use strict';

const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { ApiError, CheckError, requestJson, requireEnv, safeMessage, runCli } = require('./common');

const NAME = 'drive-share-check';
const DRIVE_BASE = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
const TEST_NAME_PREFIX = 'phase1-';
const PDF_MIME = 'application/pdf';
const COMMANDS = ['status', 'grant', 'revoke', 'lost-access', 'inherited'];
const USAGE = `usage: ${NAME}.js status | grant | revoke | lost-access <permission-id> | inherited`;
const PERMISSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const EMAIL_PATTERN = /^[^@\s/]+@[^@\s/]+$/;
const GRANT_BODY = { type: 'anyone', role: 'reader', allowFileDiscovery: false };
const POLL_INTERVAL_MS = 5000;
const POLL_RETRIES = 12;
const RECHECK_DELAY_MS = 5000;
const CLEANUP_ROUNDS = 2;
const SIGNAL_NAMES = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const LIST_FIELDS = 'nextPageToken,permissions(id,type,role,allowFileDiscovery)';
const MANUAL_STEPS =
  'Remove the public link by hand: open the test PDF in Drive, choose Share, and set General access to "Restricted".';

/**
 * Parses CLI arguments for `drive-share-check`.
 *
 * @param {string[]} argv - Command-line arguments (excluding `node` and script path).
 * @returns {{ cmd: string, permissionId: string | undefined }} Parsed subcommand and optional permission ID.
 * @throws {CheckError} If the subcommand or arguments are invalid.
 */
function parseArgv(argv) {
  const [cmd, ...rest] = argv;
  if (!COMMANDS.includes(cmd)) throw new CheckError(USAGE);
  if (cmd === 'lost-access') {
    if (rest.length !== 1 || !PERMISSION_ID_PATTERN.test(rest[0])) throw new CheckError(USAGE);
    return { cmd, permissionId: rest[0] };
  }
  if (rest.length > 0) throw new CheckError(USAGE);
  return { cmd, permissionId: undefined };
}

// ---- Drive access ----

/**
 * Obtains a short-lived Drive-scoped OAuth access token for the verification service account via IAM Credentials API.
 *
 * @param {NodeJS.ProcessEnv} env - Environment containing `GCP_PROJECT_ID` and `VERIFY_SA_EMAIL`.
 * @param {{ fetchImpl: typeof fetch, execFileSyncImpl: typeof execFileSync }} deps - Network and CLI dependencies.
 * @returns {Promise<string>} Impersonated service account access token.
 * @throws {CheckError|ApiError} If configuration is invalid, `gcloud` fails, or token generation fails.
 */
async function getSaToken(env, { fetchImpl, execFileSyncImpl }) {
  const project = requireEnv('GCP_PROJECT_ID', env);
  const sa = requireEnv('VERIFY_SA_EMAIL', env);
  if (!EMAIL_PATTERN.test(sa)) throw new CheckError('VERIFY_SA_EMAIL is not a valid service account address');
  let userToken;
  try {
    userToken = execFileSyncImpl('gcloud', ['auth', 'print-access-token'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 30_000,
    }).trim();
  } catch {
    throw new CheckError('could not get an access token from gcloud');
  }
  const { data } = await requestJson(
    'iamcredentials.generateAccessToken',
    `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${sa}:generateAccessToken`,
    {
      method: 'POST',
      token: userToken,
      headers: { 'x-goog-user-project': project },
      body: { scope: [DRIVE_SCOPE], lifetime: '600s' },
      fetchImpl,
    },
  );
  if (!data || !data.accessToken) throw new CheckError('generateAccessToken returned no token');
  return data.accessToken;
}

function createDrive(token, fetchImpl) {
  const enc = encodeURIComponent;
  const call = (operation, path, options = {}) =>
    requestJson(operation, `${DRIVE_BASE}/${path}`, { token, fetchImpl, ...options });
  const permissions = (fileId) => `${enc(fileId)}/permissions`;
  return {
    getFile: (fileId, fields) => call('drive.files.get', `${enc(fileId)}?fields=${enc(fields)}`),
    listPermissions: (fileId) =>
      call('drive.permissions.list', `${permissions(fileId)}?fields=${enc(LIST_FIELDS)}`),
    createPermission: (fileId) =>
      call('drive.permissions.create', `${permissions(fileId)}?fields=id`, { method: 'POST', body: GRANT_BODY }),
    deletePermission: (fileId, permissionId) =>
      call('drive.permissions.delete', `${permissions(fileId)}/${enc(permissionId)}`, { method: 'DELETE' }),
  };
}

// Returns the anyone permissions. Throws ApiError when the list cannot be read or is not complete.
async function listAnyone(drive, fileId) {
  const { status, data } = await drive.listPermissions(fileId);
  if (!data || !Array.isArray(data.permissions) || data.nextPageToken) {
    throw new ApiError('drive.permissions.list', status, 'incomplete_list');
  }
  return data.permissions.filter((p) => p.type === 'anyone');
}

// "Private" is only ever concluded from a successful, empty list. A failure means "cannot tell".
async function requireAnyoneList(drive, fileId) {
  try {
    return await listAnyone(drive, fileId);
  } catch (e) {
    if (e instanceof ApiError) {
      throw new CheckError(`could not read permissions (HTTP ${e.status}): public access may remain`);
    }
    throw e;
  }
}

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
const discoveryValues = (list) => (list.length ? list.map((p) => `allowFileDiscovery=${p.allowFileDiscovery}`).join(',') : 'none');

/**
 * Performs a reference-only anonymous download check against Google Drive's `uc` URL.
 *
 * @param {string} fileId - Drive file ID to probe.
 * @param {typeof fetch} fetchImpl - Fetch implementation.
 * @param {AbortSignal} [abortSignal] - Optional external abort signal.
 * @returns {Promise<'public' | 'private' | 'unknown'>} Observed anonymous access status.
 */
async function checkAnonymous(fileId, fetchImpl, abortSignal) {
  const signals = [AbortSignal.timeout(30_000), ...(abortSignal ? [abortSignal] : [])];
  try {
    const res = await fetchImpl(`https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`, {
      signal: AbortSignal.any(signals),
    });
    let head = '';
    if (res.body) {
      const reader = res.body.getReader();
      const { value } = await reader.read();
      await reader.cancel();
      head = value ? Buffer.from(value).subarray(0, 5).toString('latin1') : '';
    }
    if (head === '%PDF-') return 'public';
    let host = '';
    try {
      host = new URL(res.url).hostname;
    } catch {
      host = '';
    }
    return host === 'accounts.google.com' || res.status === 401 || res.status === 403 ? 'private' : 'unknown';
  } catch {
    return 'unknown';
  }
}

// ---- guards ----

/**
 * Ensures the target Drive file is a `phase1-` PDF directly inside the designated test folder.
 *
 * @param {{ mimeType?: string, name?: string, parents?: string[] }} file - Drive file metadata.
 * @param {string} folderId - Expected parent test folder ID.
 * @throws {CheckError} If any safety guard fails.
 */
function assertTestTarget(file, folderId) {
  if (file.mimeType !== PDF_MIME) throw new CheckError('target is not a PDF; nothing was changed');
  if (!String(file.name).startsWith(TEST_NAME_PREFIX)) throw new CheckError('target name lacks the phase1- marker; nothing was changed');
  if (!(file.parents || []).includes(folderId)) throw new CheckError('target is not in the test folder; nothing was changed');
}

// revoke and lost-access: a wrong ID must not touch another file. An unreadable name (403, 404) goes on,
// because recovery and the lost-access recording must work when access is gone. Any other failure
// (5xx, network) says nothing about the name, so those stop. The parent is not checked:
// the file may have been moved.
function assertMarkedName(file) {
  if (!String(file.name).startsWith(TEST_NAME_PREFIX)) throw new CheckError('target name lacks the phase1- marker; nothing was changed');
}

async function assertInheritedTarget(drive, ids) {
  const file = (await drive.getFile(ids.inheritedId, 'name,mimeType,parents')).data;
  const stop = (why) => new CheckError(`inherited target ${why}; nothing was changed`);
  if (file.mimeType !== PDF_MIME) throw stop('is not a PDF');
  if (!String(file.name).startsWith(TEST_NAME_PREFIX)) throw stop('lacks the phase1- marker');
  if (!file.parents || file.parents.length !== 1) throw stop('has no single parent');
  const parent = (await drive.getFile(file.parents[0], 'name,parents')).data;
  if (!String(parent.name).startsWith(TEST_NAME_PREFIX)) throw stop('has a parent folder without the phase1- marker');
  if (!(parent.parents || []).includes(ids.folderId)) throw stop('is not exactly one level below the test folder');
}

// ---- subcommands ----

async function status({ drive, ids, log, anonymous }) {
  const file = (await drive.getFile(ids.fileId, 'mimeType,writersCanShare,capabilities(canShare),owners(permissionId)')).data;
  const folder = (await drive.getFile(ids.folderId, 'owners(permissionId)')).data;
  const list = await requireAnyoneList(drive, ids.fileId);
  const fileOwner = file.owners && file.owners[0] && file.owners[0].permissionId;
  const folderOwner = folder.owners && folder.owners[0] && folder.owners[0].permissionId;
  const owners = fileOwner && folderOwner ? (fileOwner === folderOwner ? 'same' : 'different') : 'unknown';
  log(`canShare=${file.capabilities && file.capabilities.canShare} writersCanShare=${file.writersCanShare}`);
  log(`anyone permissions: ${list.length} (${discoveryValues(list)})`);
  log(`owner of the PDF and of the test folder: ${owners}`);
  log(`anonymous access (reference only): ${await anonymous(ids.fileId)}`);
  return 0;
}

function installInterrupt({ signals, state, log, exit }) {
  const handler = () => {
    state.signals += 1;
    if (state.signals === 1) {
      state.interrupted = true;
      state.abort.abort();
      log('interrupted: waiting for the request in flight, then removing the public permission');
      return;
    }
    log(MANUAL_STEPS);
    exit(1);
  };
  SIGNAL_NAMES.forEach((name) => signals.on(name, handler));
  return () => SIGNAL_NAMES.forEach((name) => signals.off(name, handler));
}

// Tries every delete, logs each result and decides only from the final list.
// A permission seen only in a later list (the first list failed, or it appeared late) gets one more round.
async function cleanupPublic({ drive, ids, state, log }) {
  await state.pending;
  const safely = async (label, fn) => {
    try {
      return await fn();
    } catch (e) {
      log(`cleanup ${label}: ${safeMessage(e)}`);
      return undefined;
    }
  };
  let deleted = 0;
  let found = (await safely('list', () => listAnyone(drive, ids.fileId))) || [];
  let after;
  for (let round = 1; round <= CLEANUP_ROUNDS; round += 1) {
    for (const p of found) {
      const result = await safely('delete', () => attempt(() => drive.deletePermission(ids.fileId, p.id)));
      if (!result) continue;
      log(`cleanup delete: ${describe(result)}`);
      if (result.ok) deleted += 1;
    }
    after = await safely('confirm', () => listAnyone(drive, ids.fileId));
    if (!Array.isArray(after) || after.length === 0) break;
    found = after;
  }
  return { removed: Array.isArray(after) && after.length === 0, deleted };
}

function throwIfInterrupted(state) {
  if (state.interrupted) throw new CheckError('interrupted by signal');
}

async function grantSteps(ctx, state) {
  const { drive, ids, log, sleep, anonymous } = ctx;
  // Permission changes on one file must be awaited one after another. They are never aborted.
  const step = async (fn) => {
    const request = fn();
    state.pending = Promise.resolve(request).catch(() => {});
    const result = await request;
    throwIfInterrupted(state);
    return result;
  };
  const create = async () => {
    try {
      return await drive.createPermission(ids.fileId);
    } catch (e) {
      if (e instanceof ApiError && e.status === 0) state.grantUnknown = true;
      throw e;
    }
  };
  const first = await step(create);
  log(`grant 1: ${describe({ ok: true, status: first.status })} (permission ID ${first.data && first.data.id})`);
  const second = await step(() => attempt(create));
  const same = second.ok && second.data && second.data.id === first.data?.id ? 'yes' : 'no';
  log(`grant 2: ${describe(second)}${second.ok ? ` (same permission ID: ${same})` : ''}`);
  const list = await step(() => listAnyone(drive, ids.fileId));
  log(`anyone permissions: ${list.length} (${discoveryValues(list)})`);
  let seen = 'unknown';
  for (let i = 0; i <= POLL_RETRIES; i += 1) {
    throwIfInterrupted(state);
    seen = await anonymous(ids.fileId, state.abort.signal);
    if (seen === 'public' || i === POLL_RETRIES) break;
    try {
      await sleep(POLL_INTERVAL_MS, state.abort.signal);
    } catch (e) {
      if (!state.interrupted) throw e;
    }
  }
  throwIfInterrupted(state);
  log(seen === 'public' ? 'anonymous check: public' : `anonymous check: ${seen} after 60 s (reference only)`);
}

// After a grant whose result is unknown (HTTP 0), the permission may still appear late: look again.
async function cleanupAfterGrant(ctx, state) {
  let result = await cleanupPublic({ ...ctx, state });
  if (state.grantUnknown) {
    await ctx.sleep(RECHECK_DELAY_MS);
    const again = await cleanupPublic({ ...ctx, state });
    result = { removed: again.removed, deleted: result.deleted + again.deleted };
  }
  return result;
}

function cleanupSummary({ removed, deleted }, grantUnknown) {
  if (!removed) return 'COULD NOT confirm removal of the public permission';
  const text = deleted > 0 ? 'the public permission was removed' : 'no public permission was left';
  return grantUnknown ? `${text}; run status again to check` : text;
}

async function grant(ctx) {
  const { drive, ids, log, signals, exit } = ctx;
  assertTestTarget((await drive.getFile(ids.fileId, 'name,mimeType,parents')).data, ids.folderId);
  if ((await requireAnyoneList(drive, ids.fileId)).length > 0) {
    throw new CheckError('an anyone permission already exists; nothing was changed');
  }
  const state = { pending: Promise.resolve(), interrupted: false, signals: 0, abort: new AbortController(), grantUnknown: false };
  const uninstall = installInterrupt({ signals, state, log, exit });
  try {
    await grantSteps(ctx, state);
  } catch (e) {
    const result = await cleanupAfterGrant(ctx, state);
    if (!result.removed) log(MANUAL_STEPS);
    throw new CheckError(`${safeMessage(e)}; ${cleanupSummary(result, state.grantUnknown)}`);
  } finally {
    uninstall();
  }
  log('left public on purpose so a person can check it in a private window. Run revoke afterwards.');
  return 0;
}

async function revoke({ drive, ids, log, anonymous }) {
  const named = await attempt(() => drive.getFile(ids.fileId, 'name'));
  if (named.ok) assertMarkedName(named.data);
  else if (named.status !== 403 && named.status !== 404) {
    throw new CheckError(`files.get failed (HTTP ${named.status}); nothing was changed: run revoke again`);
  }
  const found = await requireAnyoneList(drive, ids.fileId);
  if (found.length === 0) {
    log('already private');
    log(`anonymous access (reference only): ${await anonymous(ids.fileId)}`);
    return 0;
  }
  for (const [i, permission] of found.entries()) {
    const result = await attempt(() => drive.deletePermission(ids.fileId, permission.id));
    log(`revoke 1: ${describe(result)}`);
    if (!result.ok) {
      log(MANUAL_STEPS);
      throw new CheckError('could not remove the anyone permission');
    }
    if (i === 0) log(`revoke 2: ${describe(await attempt(() => drive.deletePermission(ids.fileId, permission.id)))}`);
  }
  const after = await requireAnyoneList(drive, ids.fileId);
  if (after.length > 0) throw new CheckError('the anyone permission is still present after the delete');
  log('no anyone permission (confirmed by permissions.list)');
  log(`anonymous access (reference only): ${await anonymous(ids.fileId)}`);
  return 0;
}

async function lostAccess({ drive, ids, permissionId, log }) {
  const file = await attempt(() => drive.getFile(ids.fileId, 'name,capabilities(canShare)'));
  if (file.ok) assertMarkedName(file.data);
  const canShare = file.ok ? file.data && file.data.capabilities && file.data.capabilities.canShare : undefined;
  if (file.ok && canShare !== false) {
    throw new CheckError('canShare is still true: the share removal has not taken effect yet; nothing was deleted');
  }
  if (!file.ok && file.status !== 403 && file.status !== 404) {
    throw new CheckError(`files.get failed (HTTP ${file.status}); nothing was deleted`);
  }
  log(`files.get: ${describe(file)}${file.ok ? ` (canShare=${canShare})` : ''}`);
  const list = await attempt(() => listAnyone(drive, ids.fileId).then((l) => ({ status: 200, data: l })));
  log(`permissions.list: ${describe(list)}${list.ok ? ` (anyone permissions: ${list.data.length})` : ''}`);
  log(`permissions.delete: ${describe(await attempt(() => drive.deletePermission(ids.fileId, permissionId)))}`);
  return 0;
}

async function inherited({ drive, ids, log }) {
  await assertInheritedTarget(drive, ids);
  const before = await requireAnyoneList(drive, ids.inheritedId);
  if (before.length === 0) throw new CheckError('no anyone permission on the target; nothing to test (share the subfolder first)');
  const result = await attempt(() => drive.deletePermission(ids.inheritedId, before[0].id));
  log(`permissions.delete: ${describe(result)}`);
  const after = await attempt(() => listAnyone(drive, ids.inheritedId).then((l) => ({ status: 200, data: l })));
  log(`anyone permission remains afterwards: ${after.ok ? (after.data.length > 0 ? 'yes' : 'no') : 'unknown'}`);
  if (result.ok) log('the inherited permission could be removed from the file side; record this, the design does not change');
  return 0;
}

const HANDLERS = { status, grant, revoke, 'lost-access': lostAccess, inherited };

/**
 * Runs the `drive-share-check` CLI subcommand (`status`, `grant`, `revoke`, `lost-access`, or `inherited`).
 *
 * @param {string[]} argv - Command-line arguments.
 * @param {Record<string, unknown>} [overrides={}] - Optional dependency overrides for testing.
 * @returns {Promise<number>} Process exit code (`0` on success).
 * @throws {CheckError|ApiError} On validation, permission, or API failures.
 */
async function main(argv, overrides = {}) {
  const deps = {
    env: process.env,
    fetchImpl: fetch,
    execFileSyncImpl: execFileSync,
    sleep: (ms, signal) => delay(ms, undefined, { signal }),
    log: (message) => process.stdout.write(`[${NAME}] ${message}\n`),
    signals: process,
    exit: (code) => process.exit(code),
    getToken: undefined,
    ...overrides,
  };
  const { cmd, permissionId } = parseArgv(argv);
  const ids = {
    folderId: requireEnv('DRIVE_TEST_FOLDER_ID', deps.env),
    fileId: requireEnv('DRIVE_TEST_FILE_ID', deps.env),
    inheritedId: cmd === 'inherited' ? requireEnv('DRIVE_TEST_INHERITED_FILE_ID', deps.env) : undefined,
  };
  const token = deps.getToken ? await deps.getToken() : await getSaToken(deps.env, deps);
  return HANDLERS[cmd]({
    drive: createDrive(token, deps.fetchImpl),
    ids,
    permissionId,
    log: deps.log,
    sleep: deps.sleep,
    signals: deps.signals,
    exit: deps.exit,
    anonymous: (fileId, signal) => checkAnonymous(fileId, deps.fetchImpl, signal),
  });
}

if (require.main === module) {
  runCli(NAME, main);
}

module.exports = { parseArgv, assertTestTarget, checkAnonymous, getSaToken, main };
