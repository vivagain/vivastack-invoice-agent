import { describe, expect, test } from 'vitest';
import { assertValidEventId, isValidEventId } from '../../src/domain/event-id.ts';

describe('isValidEventId', () => {
  test.each(['Ev0001', 'a', 'Ev-1_x', 'x'.repeat(128), '_x', 'x_'])('accepts %j', eventId => {
    expect(isValidEventId(eventId)).toBe(true);
  });

  test.each(['', 'bad/id', 'with space', '..', 'x'.repeat(129), '__reserved__', '____', 'イベント'])(
    'rejects %j, which cannot be a Firestore document id or a Cloud Tasks task name',
    eventId => {
      expect(isValidEventId(eventId)).toBe(false);
    }
  );
});

describe('assertValidEventId', () => {
  test('returns for a valid id and throws for an invalid one', () => {
    expect(() => assertValidEventId('Ev0001')).not.toThrow();
    expect(() => assertValidEventId('bad/id')).toThrow('Invalid eventId');
  });
});
