import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { validEnv } from '../helpers.ts';

const entryPoint = fileURLToPath(new URL('../../src/receiver.ts', import.meta.url));
const COMMIT_SHA = '0123456789abcdef0123456789abcdef01234567';
const TIMEOUT_MS = 20_000;
/** 今は約 135。大きく増えたら、停止した状態からの応答を `dev` で測り直してから上げる */
const MAX_LOADED_FILES = 160;

const receiverEnv = {
  APP_ENV: validEnv.APP_ENV,
  GCP_PROJECT_ID: validEnv.GCP_PROJECT_ID,
  GCP_REGION: validEnv.GCP_REGION,
  CLOUD_TASKS_QUEUE: validEnv.CLOUD_TASKS_QUEUE,
  TASKS_INVOKER_SA_EMAIL: 'vivastack-invoice-dev-intake@vivastack-invoice-dev-000001.iam.gserviceaccount.com',
  SERVICE_URL: validEnv.SERVICE_URL,
  ALLOWED_CHANNEL_ID: validEnv.ALLOWED_CHANNEL_ID,
  SLACK_SIGNING_SECRET: validEnv.SLACK_SIGNING_SECRET,
  PORT: '0'
};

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

describe('receiver startup', { timeout: TIMEOUT_MS }, () => {
  test('starts without the secrets of the app, serves /health and stops on SIGTERM', async () => {
    const { child, exited, output } = start({ ...receiverEnv, APP_VERSION: COMMIT_SHA });
    await expect.poll(output, { timeout: TIMEOUT_MS }).toContain('server.started');
    const started = output()
      .split('\n')
      .find(line => line.includes('server.started'));
    const { port } = JSON.parse(started ?? '');
    const response = await fetch(`http://127.0.0.1:${port}/health`, { headers: { connection: 'close' } });
    expect(await response.json()).toEqual({ status: 'ok', version: COMMIT_SHA });

    child.kill('SIGTERM');
    const [code] = await exited;
    expect(code).toBe(0);
    expect(output()).toContain('server.stopping');
  });

  test.each([
    ['SLACK_SIGNING_SECRET', 'short'],
    ['SERVICE_URL', 'http://invoice-dev.example.com'],
    ['TASKS_INVOKER_SA_EMAIL', 'someone@example.com'],
    ['TASKS_INVOKER_SA_EMAIL', validEnv.TASKS_INVOKER_SA_EMAIL],
    ['GCP_PROJECT_ID', 'vivastack-invoice-prod-000001'],
    ['APP_ENV', '']
  ])('exits with a failure when %s is %j, without printing the value', async (name, value) => {
    const { exited, output } = start({ ...receiverEnv, [name]: value });
    const [code] = await exited;
    expect(code).toBe(1);
    expect(output()).toContain('config.invalid');
    expect(output()).toContain(name);
    expect(output()).not.toMatch(/gserviceaccount|test-secret-0000/);
    if (value !== '') expect(output()).not.toContain(value);
  });

  test('loads few files and none of the heavy libraries', async () => {
    const hook = `import { registerHooks } from 'node:module';
      const urls = [];
      registerHooks({ load(url, context, next) { if (url.startsWith('file:')) urls.push(url); return next(url, context); } });
      process.once('SIGTERM', () => console.log('LOADED ' + JSON.stringify(urls)));`;
    const { child, exited, output } = start(receiverEnv, [
      '--import',
      `data:text/javascript,${encodeURIComponent(hook)}`
    ]);
    await expect.poll(output, { timeout: TIMEOUT_MS }).toContain('server.started');
    child.kill('SIGTERM');
    await exited;
    const urls: string[] = JSON.parse(/LOADED (.*)/.exec(output())?.[1] ?? '[]');
    expect(urls.length).toBeGreaterThan(10);
    expect(urls.length).toBeLessThanOrEqual(MAX_LOADED_FILES);
    expect(urls.filter(url => /@slack|@google|googleapis|google-auth|\/express@/.test(url))).toEqual([]);
  });
});
