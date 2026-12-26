import type { AddressInfo } from 'node:net';
import express, { type Express } from 'express';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { generateApprovalCode } from '../../src/domain/approval-code.ts';
import { parseBlockActionsPayload } from '../../src/domain/slack-interaction.ts';
import {
  createDecisionTaskPayloadSchema,
  createInternalDecisionHandler
} from '../../src/handlers/internal-decision.ts';
import type { DecisionService } from '../../src/services/decision-service.ts';
import { createCapturingLogger } from '../helpers.ts';

const ALLOWED_CHANNEL = 'C0000001';
const CODE = generateApprovalCode();
const servers: ReturnType<Express['listen']>[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      server =>
        new Promise<void>(resolve => {
          server.close(() => resolve());
          server.closeAllConnections();
        })
    )
  );
});

const VALID_PAYLOAD = {
  requestId: 'Ev12345_abc-1',
  code: CODE,
  action: 'approve',
  userId: 'U0000001',
  channelId: ALLOWED_CHANNEL,
  messageTs: '1700000001.000100'
};

async function serveDecision(handleImpl?: DecisionService['handleDecision']) {
  const { logger, lines } = createCapturingLogger();
  const handleDecision = vi.fn(handleImpl ?? (async () => 'invalid' as const));
  const app = express();
  app.use('/internal', express.json({ limit: '8kb' }));
  app.post(
    '/internal/tasks/decision',
    createInternalDecisionHandler({ allowedChannelId: ALLOWED_CHANNEL, decisionService: { handleDecision }, logger })
  );
  const server = await new Promise<ReturnType<Express['listen']>>(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (body: unknown) =>
    fetch(`${base}/internal/tasks/decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify(body)
    });
  const logged = () => lines.map(line => JSON.parse(line) as Record<string, unknown>);
  return { post, lines, logged, handleDecision };
}

describe('createInternalDecisionHandler', () => {
  test('hands a valid payload to the service and answers with its status', async () => {
    const { post, handleDecision } = await serveDecision();

    const response = await post(VALID_PAYLOAD);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'invalid' });
    expect(handleDecision).toHaveBeenCalledExactlyOnceWith(VALID_PAYLOAD);
  });

  test.each(['reject_confirmed', 'approve_confirmed', 'rejected', 'invalid', 'expired', 'locked'] as const)(
    'answers 200 for the outcome %s',
    async outcome => {
      const { post } = await serveDecision(async () => outcome);

      const response = await post(VALID_PAYLOAD);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: outcome });
    }
  );

  test('answers 503 when the rejection is saved but the display or the notice is not, so that Cloud Tasks retries', async () => {
    const { post } = await serveDecision(async () => 'retryable_error');

    const response = await post({ ...VALID_PAYLOAD, action: 'reject' });

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: 'retryable_error' });
  });

  test('accepts the old button without a code', async () => {
    const { post, handleDecision } = await serveDecision();

    expect((await post({ ...VALID_PAYLOAD, code: null })).status).toBe(200);
    expect(handleDecision).toHaveBeenCalledWith({ ...VALID_PAYLOAD, code: null });
  });

  test('lets the error of the service out, so that Cloud Tasks retries (Express answers 500)', async () => {
    const { post, lines } = await serveDecision(async () => Promise.reject(new Error(`down ${CODE}`)));

    const response = await post(VALID_PAYLOAD);

    expect(response.status).toBe(500);
    expect(lines.join('')).not.toContain(CODE);
  });

  test.each([
    ['missing fields', {}],
    ['an unknown extra field', { ...VALID_PAYLOAD, response_url: 'https://hooks.slack.com/x' }],
    ['another channel', { ...VALID_PAYLOAD, channelId: 'C9999999' }],
    ['a reserved request id', { ...VALID_PAYLOAD, requestId: '__x__' }],
    ['a request id with a slash', { ...VALID_PAYLOAD, requestId: 'a/b' }],
    ['a too long request id', { ...VALID_PAYLOAD, requestId: 'a'.repeat(129) }],
    ['a code that is too short', { ...VALID_PAYLOAD, code: 'abc' }],
    ['a code that is too long', { ...VALID_PAYLOAD, code: `${CODE}a` }],
    ['a code with forbidden characters', { ...VALID_PAYLOAD, code: `${'+'.repeat(43)}` }],
    ['a missing code', { ...VALID_PAYLOAD, code: undefined }],
    ['an unknown action', { ...VALID_PAYLOAD, action: 'cancel' }],
    ['a bad user id', { ...VALID_PAYLOAD, userId: 'taro' }],
    ['a bad message ts', { ...VALID_PAYLOAD, messageTs: 'x' }]
  ])('answers 200 with a fixed body and logs an ERROR, without calling the service, for %s', async (_name, payload) => {
    const { post, logged, lines, handleDecision } = await serveDecision();

    const response = await post(payload);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'invalid_payload' });
    expect(handleDecision).not.toHaveBeenCalled();
    expect(logged()).toEqual([
      expect.objectContaining({ severity: 'ERROR', message: 'decision.invalid_payload', component: 'decision' })
    ]);
    expect(lines.join('')).not.toContain(CODE);
  });
});

// 受け口の検査（parseBlockActionsPayload）と、本体の検査（zod）は、同じ値の一覧に同じ答えを出す（R1-1）
describe('the receiver and the task payload accept the same values', () => {
  const rawPress = (fields: { requestId: string; code: string | null; userId: string; messageTs: string }) => ({
    type: 'block_actions',
    user: { id: fields.userId },
    channel: { id: ALLOWED_CHANNEL },
    container: { message_ts: fields.messageTs },
    actions: [
      {
        action_id: 'approve_invoice',
        value: fields.code === null ? fields.requestId : `${fields.requestId}.${fields.code}`
      }
    ]
  });

  const requestIds = [
    'Ev0001',
    'A',
    'a'.repeat(128),
    'a'.repeat(129),
    '',
    '__x__',
    '__',
    '_a_',
    'a/b',
    'a b',
    'a.b',
    'é',
    'Ev-1_x'
  ];
  const userIds = [
    'U0000001',
    'W0000001',
    'U',
    'u0000001',
    'U00000010000000100000001000000010',
    `U${'0'.repeat(33)}`,
    '',
    'U 1',
    'taro'
  ];
  const timestamps = [
    '1700000001.000100',
    '1.1',
    '1234567890123456.1234567890',
    '12345678901234567.1',
    '1.12345678901',
    '1700000001',
    '.1',
    '1.',
    'x',
    ''
  ];
  const codes: (string | null)[] = [
    CODE,
    null,
    'abc',
    `${CODE}a`,
    '+'.repeat(43),
    'a'.repeat(43),
    '-'.repeat(43),
    '',
    'a.b'
  ];

  const cases = [
    ...requestIds.map(requestId => ({ requestId, code: CODE, userId: 'U0000001', messageTs: '1700000001.000100' })),
    ...userIds.map(userId => ({ requestId: 'Ev0001', code: CODE, userId, messageTs: '1700000001.000100' })),
    ...timestamps.map(messageTs => ({ requestId: 'Ev0001', code: CODE, userId: 'U0000001', messageTs })),
    ...codes.map(code => ({ requestId: 'Ev0001', code, userId: 'U0000001', messageTs: '1700000001.000100' }))
  ];

  test.each(cases)('gives the same answer for %j', fields => {
    const schema = createDecisionTaskPayloadSchema(ALLOWED_CHANNEL);

    const receiver = parseBlockActionsPayload(rawPress(fields), ALLOWED_CHANNEL);
    const task = schema.safeParse({ ...fields, action: 'approve', channelId: ALLOWED_CHANNEL });

    expect(receiver.kind === 'ok').toBe(task.success);
    if (receiver.kind === 'ok') expect(task.data).toEqual(receiver.decision);
  });
});
