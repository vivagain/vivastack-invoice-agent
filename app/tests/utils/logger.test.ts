import { describe, expect, test } from 'vitest';
import type { LogFields } from '../../src/utils/logger.ts';
import { MAX_MASKED_TEXT_LENGTH } from '../../src/utils/sanitize.ts';
import { createCapturingLogger } from '../helpers.ts';

const parse = (lines: string[]): Record<string, unknown>[] => lines.map(line => JSON.parse(line));

describe('createLogger', () => {
  test.each([
    ['info', 'INFO'],
    ['warn', 'WARNING'],
    ['error', 'ERROR'],
    ['fatal', 'CRITICAL']
  ] as const)('writes one JSON line with severity, message and time for %s', (level, severity) => {
    const { logger, lines } = createCapturingLogger();

    logger[level]('request.received', { requestId: 'req-1', customerId: 'cust-1', fileName: 'VS-0001.pdf' });

    expect(lines).toHaveLength(1);
    const [entry] = parse(lines);
    expect(entry).toMatchObject({
      severity,
      message: 'request.received',
      request_id: 'req-1',
      customer_id: 'cust-1',
      file_name: 'VS-0001.pdf'
    });
    expect(new Date(String(entry?.time)).toISOString()).toBe(entry?.time);
    expect(entry).not.toHaveProperty('level');
    expect(entry).not.toHaveProperty('pid');
    expect(entry).not.toHaveProperty('hostname');
  });

  test('writes the allowed non-text fields', () => {
    const { logger, lines } = createCapturingLogger();

    logger.info('server.started', {
      appEnv: 'dev',
      recipientPolicy: 'allowlist',
      allowedRecipientCount: 2,
      approverPolicy: 'users',
      port: 8080,
      status: 400,
      signal: 'SIGTERM',
      problems: ['PORT must be a port number']
    });

    expect(parse(lines)[0]).toMatchObject({
      app_env: 'dev',
      recipient_policy: 'allowlist',
      allowed_recipient_count: 2,
      approver_policy: 'users',
      port: 8080,
      status: 400,
      signal: 'SIGTERM',
      problems: ['PORT must be a port number']
    });
  });

  test('NFR-06: drops fields that are not on the allowed list, even when the types are bypassed', () => {
    const { logger, lines } = createCapturingLogger();
    const fields = { requestId: 'req-1', email: 'taro@example.com', text: 'invoice for Taro' } as LogFields;

    logger.info('request.received', fields);

    const [entry] = parse(lines);
    expect(entry).toMatchObject({ request_id: 'req-1' });
    expect(entry).not.toHaveProperty('email');
    expect(entry).not.toHaveProperty('text');
    expect(lines[0]).not.toMatch(/taro|Taro/);
  });

  test('NFR-06: replaces values of the wrong type with [invalid]', () => {
    const { logger, lines } = createCapturingLogger();
    const fields = {
      requestId: { value: 'taro@example.com' },
      customerId: new Error('taro@example.com'),
      fileName: 42,
      port: '8080',
      status: Number.POSITIVE_INFINITY,
      allowedRecipientCount: Number.NaN,
      problems: [{ text: 'taro@example.com' }, 'ok']
    } as unknown as LogFields;

    logger.info('request.received', fields);

    expect(parse(lines)[0]).toMatchObject({
      request_id: '[invalid]',
      customer_id: '[invalid]',
      file_name: '[invalid]',
      port: '[invalid]',
      status: '[invalid]',
      allowed_recipient_count: '[invalid]',
      problems: ['[invalid]', 'ok']
    });
    expect(lines[0]).not.toContain('taro');
  });

  test('NFR-06: replaces a problems value that is not a list', () => {
    const { logger, lines } = createCapturingLogger();

    logger.warn('config.invalid', { problems: 'taro@example.com' } as unknown as LogFields);

    expect(parse(lines)[0]).toMatchObject({ problems: '[invalid]' });
  });

  test('NFR-06: keeps field paths such as files.0.sha256 as they are, and replaces a name over the length limit', () => {
    const { logger, lines } = createCapturingLogger();

    logger.warn('decision.invalid_request', {
      problems: ['invalid', 'approveCodeHash', 'files.12.sha256', 'a'.repeat(MAX_MASKED_TEXT_LENGTH + 1)]
    });

    expect(parse(lines)[0]).toMatchObject({
      problems: ['invalid', 'approveCodeHash', 'files.12.sha256', '[invalid]']
    });
  });

  test('NFR-06: masks addresses, links and tokens inside text fields', () => {
    const { logger, lines } = createCapturingLogger();

    logger.info('request.received', {
      requestId: 'from taro@example.com',
      fileName: 'https://drive.google.com/file/d/1AbCdEf/view'
    });

    expect(parse(lines)[0]).toMatchObject({ request_id: 'from [masked]', file_name: '[masked]' });
  });

  test.each([
    ['one with an address', 'failed.taro@example.com'],
    ['one without a separator', 'failed'],
    ['one that is 80 characters long', `a.${'b'.repeat(78)}`],
    ['one with upper-case letters', 'Request.Failed'],
    ['one that is not a string', 42]
  ])('NFR-06: replaces %s as the event name and keeps the other fields', (_name, event) => {
    const { logger, lines } = createCapturingLogger();

    logger.info(event as never, { requestId: 'req-1' });

    expect(parse(lines)[0]).toMatchObject({ message: 'log.invalid_event', request_id: 'req-1' });
    expect(lines[0]).not.toContain('taro');
  });

  test('NFR-06: writes only the safe parts of an error', () => {
    const { logger, lines } = createCapturingLogger();
    const error = Object.assign(new Error('permission denied for taro@example.com'), {
      name: 'GaxiosError',
      status: 403,
      config: { url: 'https://example.com/secret' }
    });

    logger.error('http.unhandled_error', { error });

    const [entry] = parse(lines);
    expect(entry).toMatchObject({ error: { name: 'GaxiosError', status: 403 } });
    expect(lines[0]).not.toMatch(/taro|permission denied|secret/);
  });

  test('does not throw and writes a marker when the fields cannot be read', () => {
    const { logger, lines } = createCapturingLogger();

    expect(() => logger.info('request.received', null as unknown as LogFields)).not.toThrow();
    const hostile = {
      get requestId(): string {
        throw new Error('getter failed taro@example.com');
      }
    };
    expect(() => logger.info('request.received', hostile)).not.toThrow();

    expect(parse(lines)).toEqual([
      expect.objectContaining({ message: 'request.received', fields: '[invalid]' }),
      expect.objectContaining({ message: 'request.received', fields: '[invalid]' })
    ]);
    expect(lines.join('')).not.toContain('taro');
  });

  test('logs without fields', () => {
    const { logger, lines } = createCapturingLogger();

    logger.info('server.stopping');

    expect(parse(lines)[0]).toMatchObject({ severity: 'INFO', message: 'server.stopping' });
  });

  test('writes Phase 4 safe fields when valid', () => {
    const { logger, lines } = createCapturingLogger();

    logger.info('prepare.received', {
      eventId: 'Ev12345',
      targetMonth: '2026-10',
      outcome: 'stub',
      fileCount: 2,
      durationMs: 120,
      retryCount: 1,
      component: 'prepare'
    });

    expect(parse(lines)[0]).toMatchObject({
      event_id: 'Ev12345',
      target_month: '2026-10',
      outcome: 'stub',
      file_count: 2,
      duration_ms: 120,
      retry_count: 1,
      component: 'prepare'
    });
  });

  test('NFR-06: replaces invalid Phase 4 enum, month, eventId, and numeric values with [invalid]', () => {
    const { logger, lines } = createCapturingLogger();

    logger.warn('oidc.rejected', {
      eventId: 'ev taro@example.com',
      targetMonth: '2026-10-01',
      outcome: 'taro@example.com',
      fileCount: Number.NaN,
      durationMs: Number.POSITIVE_INFINITY,
      retryCount: '1',
      component: 'unknown-component'
    } as unknown as LogFields);

    expect(parse(lines)[0]).toMatchObject({
      event_id: '[invalid]',
      target_month: '[invalid]',
      outcome: '[invalid]',
      file_count: '[invalid]',
      duration_ms: '[invalid]',
      retry_count: '[invalid]',
      component: '[invalid]'
    });
    expect(lines[0]).not.toContain('taro');
  });

  test.each([
    ['Japanese text', '株式会社テスト'],
    ['empty string', ''],
    ['over 128 characters', 'a'.repeat(129)],
    ['non-string', 123]
  ])('NFR-06: replaces invalid eventId (%s) with [invalid]', (_label, value) => {
    const { logger, lines } = createCapturingLogger();

    logger.warn('prepare.invalid_payload', { eventId: value as string });

    expect(parse(lines)[0]).toMatchObject({ event_id: '[invalid]' });
    expect(lines[0]).not.toContain('株式会社');
  });
});
