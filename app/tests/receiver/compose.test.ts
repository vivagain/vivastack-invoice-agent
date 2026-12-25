import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect, test, vi } from 'vitest';
import { createDecisionTaskPayloadSchema } from '../../src/handlers/internal-decision.ts';
import { createPrepareTaskPayloadSchema } from '../../src/handlers/internal-prepare.ts';
import { composeReceiver } from '../../src/receiver/compose.ts';
import { createCapturingLogger } from '../helpers.ts';

/** どの値を入れ違えても失敗するように、すべて違う値にする */
const config = {
  appEnv: 'dev',
  port: 0,
  version: 'unknown',
  gcpProjectId: 'the-project',
  gcpRegion: 'the-region',
  cloudTasksQueue: 'the-queue',
  tasksInvokerSaEmail: 'the-caller@example.com',
  serviceUrl: 'https://the-app.example.com',
  allowedChannelId: 'C0000001',
  slackSigningSecret: 'test-secret-0000'
} as const;

test('a signed mention becomes a task that the app accepts, built from the settings', async () => {
  const fetchImpl = vi.fn(async (url: string | URL | Request, _init?: RequestInit) =>
    String(url).startsWith('http://metadata.google.internal/')
      ? Response.json({ access_token: 'tok', expires_in: 3600 })
      : Response.json({})
  );
  const { server, prefetchToken } = composeReceiver(config, createCapturingLogger().logger, fetchImpl);
  prefetchToken();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const body = JSON.stringify({
      type: 'event_callback',
      event_id: 'Ev0001',
      event: {
        type: 'app_mention',
        user: 'U0000001',
        text: '12月の請求書',
        ts: '1700000000.000100',
        channel: 'C0000001'
      }
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const digest = createHmac('sha256', config.slackSigningSecret).update(`v0:${timestamp}:${body}`).digest('hex');
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/slack/events`, {
      method: 'POST',
      headers: { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': `v0=${digest}`, connection: 'close' },
      body
    });
    expect(response.status).toBe(200);
  } finally {
    server.close();
  }

  const [url, init] = fetchImpl.mock.calls.find(([target]) => String(target).includes('cloudtasks')) ?? [];
  const queue = 'projects/the-project/locations/the-region/queues/the-queue';
  expect(String(url)).toBe(`https://cloudtasks.googleapis.com/v2/${queue}/tasks`);
  const { task } = JSON.parse(String(init?.body));
  expect(task.name).toBe(`${queue}/tasks/prepare-Ev0001`);
  expect(task.httpRequest.url).toBe('https://the-app.example.com/internal/tasks/prepare');
  expect(task.httpRequest.oidcToken).toEqual({
    serviceAccountEmail: 'the-caller@example.com',
    audience: 'https://the-app.example.com'
  });
  // 本体の検査をそのまま通す。受け口だけが形を変えると、本体は依頼を捨てる
  const payload = JSON.parse(Buffer.from(task.httpRequest.body, 'base64').toString('utf8'));
  expect(createPrepareTaskPayloadSchema('C0000001').parse(payload)).toMatchObject({
    eventId: 'Ev0001',
    requestedBy: 'U0000001',
    text: '12月の請求書'
  });
});

test('a signed button press becomes a decision task on the same queue, built from the settings', async () => {
  const fetchImpl = vi.fn(async (url: string | URL | Request, _init?: RequestInit) =>
    String(url).startsWith('http://metadata.google.internal/')
      ? Response.json({ access_token: 'tok', expires_in: 3600 })
      : Response.json({})
  );
  const { server } = composeReceiver(config, createCapturingLogger().logger, fetchImpl);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const code = 'c'.repeat(43);
  try {
    const body = new URLSearchParams({
      payload: JSON.stringify({
        type: 'block_actions',
        user: { id: 'U0000001' },
        channel: { id: 'C0000001' },
        container: { message_ts: '1700000001.000100' },
        actions: [{ type: 'button', action_id: 'reject_invoice', value: `Ev0001.${code}` }]
      })
    }).toString();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const digest = createHmac('sha256', config.slackSigningSecret).update(`v0:${timestamp}:${body}`).digest('hex');
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/slack/interactions`, {
      method: 'POST',
      headers: { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': `v0=${digest}`, connection: 'close' },
      body
    });
    expect(response.status).toBe(200);
  } finally {
    server.close();
  }

  const [url, init] = fetchImpl.mock.calls.find(([target]) => String(target).includes('cloudtasks')) ?? [];
  const queue = 'projects/the-project/locations/the-region/queues/the-queue';
  expect(String(url)).toBe(`https://cloudtasks.googleapis.com/v2/${queue}/tasks`);
  const { task } = JSON.parse(String(init?.body));
  expect(task).not.toHaveProperty('name');
  expect(task.httpRequest.url).toBe('https://the-app.example.com/internal/tasks/decision');
  expect(task.httpRequest.oidcToken).toEqual({
    serviceAccountEmail: 'the-caller@example.com',
    audience: 'https://the-app.example.com'
  });
  const payload = JSON.parse(Buffer.from(task.httpRequest.body, 'base64').toString('utf8'));
  expect(createDecisionTaskPayloadSchema('C0000001').parse(payload)).toEqual({
    requestId: 'Ev0001',
    code,
    action: 'reject',
    userId: 'U0000001',
    channelId: 'C0000001',
    messageTs: '1700000001.000100'
  });
});
