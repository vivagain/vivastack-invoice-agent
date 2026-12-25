import { type ChildProcess, spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { type AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { validEnv as validEnvWithReceiverSecrets } from './helpers.ts';

/** 本体に渡す設定。署名の鍵と、依頼を投入するキューは受け口だけのもの（Phase 8）なので、渡さない */
const { SLACK_SIGNING_SECRET: _signingSecret, CLOUD_TASKS_QUEUE: _queue, ...validEnv } = validEnvWithReceiverSecrets;

const entryPoint = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const COMMIT_SHA = '0123456789abcdef0123456789abcdef01234567';
const TEST_TIMEOUT_MS = 30_000;
const START_TIMEOUT_MS = 20_000;

const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
});

function start(env: Record<string, string>, nodeArgs: string[] = []) {
  const child = spawn(process.execPath, [...nodeArgs, entryPoint], { env: { PATH: process.env.PATH ?? '', ...env } });
  children.push(child);
  let output = '';
  const append = (chunk: Buffer) => {
    output += chunk.toString();
  };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  return { child, exited: once(child, 'close'), output: () => output };
}

/** 空いているポートを 1 つ選んで塞ぐ。閉じる関数も返す */
async function occupyPort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  const release = () => new Promise<void>(resolve => server.close(() => resolve()));
  return { port, release };
}

describe('startup', { timeout: TEST_TIMEOUT_MS }, () => {
  test.each([
    ['TC-FR-05-10', 'INVOICE_FILE_PREFIXES', ''],
    ['TC-FR-07-05', 'APPROVER_USER_IDS', ''],
    ['TC-NFR-02-03', 'ALLOWED_RECIPIENT_EMAILS', ''],
    ['TC-NFR-02-03', 'APP_ENV', ''],
    ['NFR-06', 'ALLOWED_RECIPIENT_EMAILS', 'allowed@example.com,wrong-person'],
    ['Phase 4', 'SERVICE_URL', 'http://invoice-dev.example.com'],
    ['Phase 8', 'TASKS_INTAKE_SA_EMAIL', ''],
    [
      'Phase 8',
      'TASKS_INTAKE_SA_EMAIL',
      'vivastack-invoice-dev-tasks@vivastack-invoice-dev-000001.iam.gserviceaccount.com'
    ],
    ['Phase 4', 'GEMINI_API_KEY', 'short']
  ])('%s: exits with a failure when %s is %j', async (_id, name, value) => {
    const { exited, output } = start({ ...validEnv, [name]: value });
    const [code] = await exited;
    expect(code).toBe(1);
    expect(output()).toContain('config.invalid');
    expect(output()).toContain(name);
    expect(output()).not.toMatch(/allowed@example\.com|wrong-person|xoxb-dummy|dummy-gemini-key-0001/);
  });

  test('exits with a failure when ALLOWED_RECIPIENT_EMAILS is set but empty in prod', async () => {
    const { exited, output } = start({
      ...validEnv,
      APP_ENV: 'prod',
      GCP_PROJECT_ID: 'vivastack-invoice-prod-000001',
      TASKS_INVOKER_SA_EMAIL: 'vivastack-invoice-prod-tasks@vivastack-invoice-prod-000001.iam.gserviceaccount.com',
      TASKS_INTAKE_SA_EMAIL: 'vivastack-invoice-prod-intake@vivastack-invoice-prod-000001.iam.gserviceaccount.com',
      ALLOWED_RECIPIENT_EMAILS: ' , '
    });
    const [code] = await exited;
    expect(code).toBe(1);
    expect(output()).toContain('config.invalid');
    expect(output()).toContain('ALLOWED_RECIPIENT_EMAILS');
  });

  // prod は、変数を未設定にしたときだけ制限なしで起動する
  const { ALLOWED_RECIPIENT_EMAILS: _unset, ...withoutRecipients } = validEnv;
  const validProdWithoutRecipients = {
    ...withoutRecipients,
    GCP_PROJECT_ID: 'vivastack-invoice-prod-000001',
    TASKS_INVOKER_SA_EMAIL: 'vivastack-invoice-prod-tasks@vivastack-invoice-prod-000001.iam.gserviceaccount.com',
    TASKS_INTAKE_SA_EMAIL: 'vivastack-invoice-prod-intake@vivastack-invoice-prod-000001.iam.gserviceaccount.com'
  };
  test.each([
    ['dev', validEnv, { recipient_policy: 'allowlist', allowed_recipient_count: 1 }],
    ['prod', validProdWithoutRecipients, { recipient_policy: 'unrestricted' }]
  ])('logs the policies in %s, serves /health and stops on SIGTERM', async (appEnv, baseEnv, policy) => {
    // 0 番を渡すと、空いているポートを OS が選ぶ。実際の番号はログから読む
    const { child, exited, output } = start({
      ...baseEnv,
      APP_ENV: appEnv,
      APP_VERSION: COMMIT_SHA,
      PORT: '0'
    });
    await expect.poll(output, { timeout: START_TIMEOUT_MS }).toContain('server.started');
    const started = JSON.parse(output().split('\n')[0] ?? '');
    expect(started).toMatchObject({ severity: 'INFO', app_env: appEnv, approver_policy: 'users', ...policy });
    expect(output()).not.toContain('allowed@example.com');

    const response = await fetch(`http://127.0.0.1:${started.port}/health`, { headers: { connection: 'close' } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok', version: COMMIT_SHA });

    child.kill('SIGTERM');
    const [code] = await exited;
    expect(code).toBe(0);
    expect(output()).toContain('server.stopping');
    expect(output()).not.toContain('server.close_failed');
  });

  test('Phase 8: no longer receives Slack events (POST /slack/events is 404, even when it is signed)', async () => {
    const { child, exited, output } = start({ ...validEnv, PORT: '0' });
    await expect.poll(output, { timeout: START_TIMEOUT_MS }).toContain('server.started');
    const { port } = JSON.parse(output().split('\n')[0] ?? '');

    const body = JSON.stringify({ type: 'url_verification', challenge: 'abc-challenge' });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = `v0=${createHmac('sha256', validEnvWithReceiverSecrets.SLACK_SIGNING_SECRET).update(`v0:${timestamp}:${body}`).digest('hex')}`;
    const response = await fetch(`http://127.0.0.1:${port}/slack/events`, {
      method: 'POST',
      headers: {
        connection: 'close',
        'content-type': 'application/json',
        'x-slack-request-timestamp': String(timestamp),
        'x-slack-signature': signature
      },
      body
    });
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain('abc-challenge');

    child.kill('SIGTERM');
    await exited;
  });

  test('Phase 8: loads neither Bolt nor the Cloud Tasks library', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loaded-files-'));
    try {
      const listFile = join(dir, 'urls.json');
      // 一覧は約 15 万字ある。アプリのログと同じ出力に書くと、CI で途中が壊れたことがあるので、ファイルで受け渡す
      const hook = `import { registerHooks } from 'node:module';
        import { writeFileSync } from 'node:fs';
        const urls = [];
        registerHooks({ load(url, context, next) { if (url.startsWith('file:')) urls.push(url); return next(url, context); } });
        process.once('SIGTERM', () => writeFileSync(process.env.LOADED_FILES_LIST, JSON.stringify(urls)));`;
      const { child, exited, output } = start({ ...validEnv, PORT: '0', LOADED_FILES_LIST: listFile }, [
        '--import',
        `data:text/javascript,${encodeURIComponent(hook)}`
      ]);
      await expect.poll(output, { timeout: START_TIMEOUT_MS }).toContain('server.started');
      child.kill('SIGTERM');
      await exited;
      const urls: string[] = JSON.parse(await readFile(listFile, 'utf8'));
      // 読み込みの記録そのものが働いていることを、本体のコードで確かめる
      expect(urls.some(url => url.endsWith('/src/handlers/internal-prepare.ts'))).toBe(true);
      expect(urls.filter(url => /@slack[/+](bolt|oauth|socket-mode)|@google-cloud[/+]tasks/.test(url))).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('exits with a failure and logs process.crashed when the port is already in use', async () => {
    const occupied = await occupyPort();
    try {
      const { exited, output } = start({ ...validEnv, PORT: String(occupied.port) });
      const [code] = await exited;
      expect(code).toBe(1);
      expect(output()).toContain('process.crashed');
      expect(output()).toContain('EADDRINUSE');
    } finally {
      await occupied.release();
    }
  });

  test('exits with a failure and logs process.crashed when K_SERVICE is set without reachable metadata server', async () => {
    const { exited, output } = start({
      ...validEnv,
      PORT: '0',
      K_SERVICE: 'vivastack-invoice-dev-app'
    });
    const [code] = await exited;
    expect(code).toBe(1);
    expect(output()).toContain('process.crashed');
  });
});
