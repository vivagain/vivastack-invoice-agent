import { describe, expect, test } from 'vitest';
import { parseAppMentionEvent } from '../../src/domain/slack-mention.ts';

const ALLOWED_CHANNEL = 'C0000001';

const event = (overrides: Record<string, unknown> = {}) => ({
  type: 'app_mention',
  user: 'U0000001',
  text: '<@U9999999> send invoice to taro@example.com',
  ts: '1700000000.000100',
  channel: ALLOWED_CHANNEL,
  ...overrides
});

const parse = (overrides: Record<string, unknown> = {}, eventId: unknown = 'Ev0001') =>
  parseAppMentionEvent(eventId, event(overrides), ALLOWED_CHANNEL);

describe('parseAppMentionEvent', () => {
  test('TC-FR-01-04: takes the fields of the task and uses ts as the thread of a top-level message', () => {
    expect(parse()).toEqual({
      kind: 'ok',
      eventId: 'Ev0001',
      channelId: ALLOWED_CHANNEL,
      threadTs: '1700000000.000100',
      messageTs: '1700000000.000100',
      userId: 'U0000001',
      text: '<@U9999999> send invoice to taro@example.com'
    });
  });

  test('uses thread_ts as the thread when the message is a reply', () => {
    expect(parse({ thread_ts: '1699999999.000050' })).toMatchObject({
      kind: 'ok',
      threadTs: '1699999999.000050',
      messageTs: '1700000000.000100'
    });
  });

  test('accepts a text of exactly 4000 characters and a user of a workspace guest (W)', () => {
    expect(parse({ text: 'a'.repeat(4000), user: 'W0000001' }).kind).toBe('ok');
  });

  test('TC-FR-01-01: ignores another channel, keeping the event id for the log', () => {
    expect(parse({ channel: 'C9999999' })).toEqual({
      kind: 'ignored',
      outcome: 'disallowed_channel',
      eventId: 'Ev0001'
    });
  });

  test.each([
    ['a missing channel', { channel: undefined }],
    ['a channel that is not a string', { channel: 5 }]
  ])('ignores %s as a disallowed channel', (_name, overrides) => {
    expect(parse(overrides)).toMatchObject({ kind: 'ignored', outcome: 'disallowed_channel' });
  });

  test.each([
    ['bot_id present', { bot_id: 'B0000001' }],
    ['empty bot_id', { bot_id: '' }],
    ['subtype present', { subtype: 'message_changed' }],
    ['empty subtype', { subtype: '' }],
    ['a user that is not a user id', { user: 'B0000001' }],
    ['a lower-case user', { user: 'u0000001' }],
    ['a missing user', { user: undefined }],
    ['a missing ts', { ts: undefined }],
    ['a ts without a fraction', { ts: '1700000000' }],
    ['a ts that is not a string', { ts: 1700000000.0001 }],
    ['a non-string thread_ts', { thread_ts: 12345 }],
    ['an invalid thread_ts format', { thread_ts: 'invalid' }],
    ['a missing text', { text: undefined }],
    ['a text that is not a string', { text: 5 }],
    ['a blank text', { text: '   ' }],
    ['a text over 4000 characters', { text: 'a'.repeat(4001) }]
  ])('ignores an event with %s, keeping the event id for the log', (_name, overrides) => {
    expect(parse(overrides)).toEqual({ kind: 'ignored', outcome: 'ignored_event', eventId: 'Ev0001' });
  });

  test.each([
    ['an event id with a slash', 'bad/id'],
    ['a reserved event id', '__reserved__'],
    ['an event id over 128 characters', 'x'.repeat(129)],
    ['an empty event id', ''],
    ['a missing event id', null],
    ['an event id that is not a string', 12345]
  ])('ignores %s and does not echo it', (_name, eventId) => {
    expect(parse({}, eventId)).toEqual({ kind: 'ignored', outcome: 'ignored_event' });
  });

  test.each([
    ['null', null],
    ['a string', 'text'],
    ['undefined', undefined]
  ])('ignores an event that is %s', (_name, rawEvent) => {
    expect(parseAppMentionEvent('Ev0001', rawEvent, ALLOWED_CHANNEL)).toEqual({
      kind: 'ignored',
      outcome: 'ignored_event',
      eventId: 'Ev0001'
    });
  });
});
