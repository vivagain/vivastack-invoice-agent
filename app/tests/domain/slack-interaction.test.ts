import { describe, expect, test } from 'vitest';
import { generateApprovalCode } from '../../src/domain/approval-code.ts';
import { formatButtonValue, parseBlockActionsPayload } from '../../src/domain/slack-interaction.ts';

const CHANNEL = 'C0000001';
const CODE = generateApprovalCode();

const payload = (overrides: Record<string, unknown> = {}, value: unknown = `Ev0001.${CODE}`) => ({
  type: 'block_actions',
  user: { id: 'U0000001', name: 'someone' },
  channel: { id: CHANNEL },
  container: { type: 'message', message_ts: '1700000001.000100', channel_id: CHANNEL },
  message: { ts: '1700000001.000100', blocks: [{ type: 'actions', elements: [{ value: 'Ev9999.other' }] }] },
  response_url: 'https://hooks.slack.com/actions/T000/B000/secret',
  trigger_id: '123.456.abc',
  actions: [{ type: 'button', action_id: 'approve_invoice', value }],
  ...overrides
});

describe('formatButtonValue', () => {
  test('joins the request id and the code with a dot, within the 2,000-character limit of a button value', () => {
    const value = formatButtonValue('Ev0001', CODE);

    expect(value).toBe(`Ev0001.${CODE}`);
    expect(value.length).toBeLessThanOrEqual(2000);
  });
});

describe('parseBlockActionsPayload', () => {
  test('takes only the fields of the decision, from the value of the first action (TC-FR-07-01)', () => {
    const parsed = parseBlockActionsPayload(payload(), CHANNEL);

    expect(parsed).toEqual({
      kind: 'ok',
      decision: {
        requestId: 'Ev0001',
        code: CODE,
        action: 'approve',
        userId: 'U0000001',
        channelId: CHANNEL,
        messageTs: '1700000001.000100'
      }
    });
    expect(JSON.stringify(parsed)).not.toMatch(/response_url|hooks\.slack|trigger_id|Ev9999|blocks/);
  });

  test('maps reject_invoice to reject (TC-FR-07-02)', () => {
    const raw = payload({ actions: [{ type: 'button', action_id: 'reject_invoice', value: `Ev0001.${CODE}` }] });

    expect(parseBlockActionsPayload(raw, CHANNEL)).toMatchObject({ kind: 'ok', decision: { action: 'reject' } });
  });

  test('ignores every action after the first', () => {
    const raw = payload({
      actions: [
        { type: 'button', action_id: 'reject_invoice', value: `Ev0001.${CODE}` },
        { type: 'button', action_id: 'approve_invoice', value: `Ev0002.${CODE}` }
      ]
    });

    expect(parseBlockActionsPayload(raw, CHANNEL)).toMatchObject({
      kind: 'ok',
      decision: { action: 'reject', requestId: 'Ev0001' }
    });
  });

  test('keeps an old button value, which has no code, as code null (P-11)', () => {
    expect(parseBlockActionsPayload(payload({}, 'Ev0001'), CHANNEL)).toMatchObject({
      kind: 'ok',
      decision: { requestId: 'Ev0001', code: null }
    });
  });

  test('falls back to message.ts when the container has no message_ts', () => {
    const raw = payload({ container: { type: 'message' } });

    expect(parseBlockActionsPayload(raw, CHANNEL)).toMatchObject({
      kind: 'ok',
      decision: { messageTs: '1700000001.000100' }
    });
  });

  test('ignores another channel without reading the rest', () => {
    const raw = payload({ channel: { id: 'C9999999' } });

    expect(parseBlockActionsPayload(raw, CHANNEL)).toEqual({ kind: 'ignored', outcome: 'disallowed_channel' });
  });

  test.each<[string, unknown]>([
    ['not an object', 'text'],
    ['null', null],
    ['another type', payload({ type: 'view_submission' })],
    ['an unknown action_id', payload({ actions: [{ type: 'button', action_id: 'other', value: `Ev0001.${CODE}` }] })],
    ['an unknown action_id with a value that is not usable', payload({ actions: [{ action_id: 'other', value: 1 }] })],
    ['another payload type without a channel', { type: 'view_submission' }]
  ])('ignores %s', (_name, raw) => {
    expect(parseBlockActionsPayload(raw, CHANNEL)).toMatchObject({ kind: 'ignored', outcome: 'ignored_event' });
  });

  test('ignores a payload of another channel even when its action cannot be read', () => {
    const raw = payload({ channel: { id: 'C9999999' }, actions: [] });

    expect(parseBlockActionsPayload(raw, CHANNEL)).toEqual({ kind: 'ignored', outcome: 'disallowed_channel' });
  });

  // 承認・拒否のボタンなのに項目の形が想定と違うものは、無視でなく別の結果にする（R1-3）。どの項目かは固定の名前だけ。
  test.each<[string, unknown, string[]]>([
    ['no channel', payload({ channel: undefined }), ['channel_id']],
    ['a channel id that is not a string', payload({ channel: { id: 7 } }), ['channel_id']],
    ['no actions', payload({ actions: [] }), ['action_id']],
    ['actions that are not a list', payload({ actions: { action_id: 'approve_invoice' } }), ['action_id']],
    [
      'an action_id that is not a string',
      payload({ actions: [{ action_id: 5, value: `Ev0001.${CODE}` }] }),
      ['action_id']
    ],
    ['no value', payload({ actions: [{ type: 'button', action_id: 'approve_invoice' }] }), ['button_value']],
    ['a value that is not a string', payload({}, 42), ['button_value']],
    ['a code of the wrong length', payload({}, 'Ev0001.short'), ['button_value']],
    ['a code with forbidden characters', payload({}, `Ev0001.${'+'.repeat(43)}`), ['button_value']],
    ['a value with 3 parts', payload({}, `Ev0001.${CODE}.extra`), ['button_value']],
    ['a request id that is not usable', payload({}, `__x__.${CODE}`), ['button_value']],
    ['a request id with a slash', payload({}, `a/b.${CODE}`), ['button_value']],
    ['an empty value', payload({}, ''), ['button_value']],
    ['a bad user id', payload({ user: { id: 'u-1' } }), ['user_id']],
    ['no user', payload({ user: undefined }), ['user_id']],
    ['a bad message ts', payload({ container: { message_ts: 'abc' }, message: { ts: 'abc' } }), ['message_ts']],
    ['no message ts', payload({ container: undefined, message: undefined }), ['message_ts']],
    [
      'everything wrong',
      payload({ user: {}, container: {}, message: {} }, 1),
      ['user_id', 'message_ts', 'button_value']
    ]
  ])('reports %s as malformed, naming only the fields', (_name, raw, problems) => {
    expect(parseBlockActionsPayload(raw, CHANNEL)).toEqual({ kind: 'malformed', problems });
  });

  test('never puts a value or a code in the problems', () => {
    const raw = payload({ user: { id: 'secret-user' } }, `Ev0001.${'+'.repeat(43)}`);

    const parsed = parseBlockActionsPayload(raw, CHANNEL);

    expect(parsed).toEqual({ kind: 'malformed', problems: ['user_id', 'button_value'] });
    expect(JSON.stringify(parsed)).not.toMatch(/secret-user|\+\+\+|Ev0001/);
  });
});
