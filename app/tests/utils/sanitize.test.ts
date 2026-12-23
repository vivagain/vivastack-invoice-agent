import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { INVALID, MAX_MASKED_TEXT_LENGTH, maskText, toSafeError } from '../../src/utils/sanitize.ts';

/** アプリのディレクトリ（末尾に `/` を含む）。呼び出し位置は、この下と `node:` だけが残る */
const APP_DIR = fileURLToPath(new URL('../../', import.meta.url));
const SLOW_CI_LIMIT_MS = 1000;

// トークンの形の文字列は、そのまま書くと秘密の値の検査に掛かるので、組み立てて作る
const TOKEN_SHAPES: ReadonlyArray<readonly [string, string]> = [
  ['JWT', ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0In0', 'c2lnbmF0dXJl'].join('.')],
  ['Bearer', `Bearer ${['abc123', 'def456'].join('')}`],
  ['Slack bot token', ['xoxb', '123456789012', 'abcdefABCDEF'].join('-')],
  ['Slack app token', ['xapp', '1', 'A0123456789', 'abcdef'].join('-')],
  ['Google access token', ['ya29', 'a0AbCdEfGh_ijkl-mnop'].join('.')],
  ['Google API key', ['AIza', 'SyA1234567890abcdefghijklmnopqrstu'].join('')],
  ['Google client secret', ['GOCSPX', 'abcDEF123_-xyz'].join('-')],
  ['Google refresh token', ['1', '', '0AbCdEf_ghIJ-klmn'].join('/')]
];

describe('maskText', () => {
  test('NFR-06: masks email addresses', () => {
    expect(maskText('send to taro.yamada@example.com now')).toBe('send to [masked] now');
  });

  test('NFR-06: masks share links and other URLs', () => {
    expect(maskText('see https://drive.google.com/file/d/1AbCdEf/view?usp=sharing please')).toBe('see [masked] please');
    expect(maskText('http://example.com/a?b=c')).toBe('[masked]');
  });

  test.each(TOKEN_SHAPES)('NFR-06: masks a %s', (_name, token) => {
    const masked = maskText(`value ${token} end`);
    expect(masked).toContain('[masked]');
    expect(masked).not.toContain(token.split(/\s/).pop() ?? token);
  });

  test('leaves ordinary text unchanged', () => {
    expect(maskText('server.started on port 8080')).toBe('server.started on port 8080');
  });

  test('handles text of exactly the limit and replaces text one character over it', () => {
    const atLimit = 'a'.repeat(MAX_MASKED_TEXT_LENGTH);

    expect(maskText(atLimit)).toBe(atLimit);
    expect(maskText(`${atLimit}a`)).toBe(INVALID);
  });

  test('still masks an address inside text of exactly the limit', () => {
    const address = 'taro@example.com';
    const text = `${'a '.repeat((MAX_MASKED_TEXT_LENGTH - address.length) / 2)}${address}`;

    expect(text).toHaveLength(MAX_MASKED_TEXT_LENGTH);
    expect(maskText(text)).not.toContain('taro');
  });

  test('finishes quickly for a very long string without whitespace', () => {
    const startedAt = performance.now();

    const result = maskText('a'.repeat(100_000));

    expect(result).toBe(INVALID);
    expect(performance.now() - startedAt).toBeLessThan(SLOW_CI_LIMIT_MS);
  });
});

describe('toSafeError', () => {
  const locationPattern = /^(?:(?:file:\/\/)?\/[\w@.+/-]+\.[cm]?[jt]s:\d+:\d+|node:[\w/]+:\d+:\d+)$/;

  test('NFR-06: keeps only the name, code, status and call locations of an external API error', () => {
    const fileId = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
    const error = Object.assign(
      new Error(`The caller does not have permission for file ${fileId} (taro@example.com)`),
      {
        name: 'GaxiosError',
        code: 'insufficientFilePermissions',
        status: 403,
        config: {
          url: `https://www.googleapis.com/drive/v3/files/${fileId}`,
          headers: { authorization: 'Bearer xyz' }
        },
        response: { data: { error: { message: `no access to ${fileId}` } } }
      }
    );

    const safe = toSafeError(error);

    expect(safe).toMatchObject({ name: 'GaxiosError', code: 'insufficientFilePermissions', status: 403 });
    expect(Object.keys(safe).sort()).toEqual(['code', 'name', 'stack', 'status']);
    const json = JSON.stringify(safe);
    expect(json).not.toContain(fileId);
    expect(json).not.toContain('taro@example.com');
    expect(json).not.toContain('googleapis');
    expect(json).not.toContain('xyz');
    expect(safe.stack.length).toBeGreaterThan(0);
    for (const location of safe.stack) expect(location).toMatch(locationPattern);
  });

  test('drops function names from the call locations', () => {
    const error = new Error('x');
    error.stack = `Error: x\n    at handleTaroRequest (${APP_DIR}src/a.ts:10:5)\n    at ${APP_DIR}src/b.ts:3:4\n    at node:internal/main:1:2`;
    expect(toSafeError(error).stack).toEqual([
      `${APP_DIR}src/a.ts:10:5`,
      `${APP_DIR}src/b.ts:3:4`,
      'node:internal/main:1:2'
    ]);
  });

  test('keeps the locations in the app code, in dependencies under node_modules/.pnpm and in node:, including the file:// form', () => {
    const express = `${APP_DIR}node_modules/.pnpm/express@5.1.0/node_modules/express/lib/router/index.js:1:2`;
    const error = new Error('x');
    error.stack = [
      'Error: x',
      `    at ${APP_DIR}src/a.ts:1:1`,
      `    at Layer.handle (file://${APP_DIR}src/b.ts:2:2)`,
      `    at ${express}`,
      '    at node:internal/main:3:3'
    ].join('\n');

    expect(toSafeError(error).stack).toEqual([
      `${APP_DIR}src/a.ts:1:1`,
      `file://${APP_DIR}src/b.ts:2:2`,
      express,
      'node:internal/main:3:3'
    ]);
  });

  test('NFR-06: drops a fake call line from the message, which is outside the app directory', () => {
    const fileId = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
    const error = new Error(
      `failed\n    at /victim@example.com.js:1:1\n    at file:///${fileId}/x.ts:2:3\n    at /${fileId}/x.ts:2:3\n    at ${APP_DIR}../victim@example.com.js:4:5`
    );

    const safe = toSafeError(error);

    expect(safe.stack.length).toBeGreaterThan(0);
    const json = JSON.stringify(safe);
    expect(json).not.toContain('victim');
    expect(json).not.toContain(fileId);
    for (const location of safe.stack)
      expect(location.startsWith('node:') || location.replace('file://', '').startsWith(APP_DIR)).toBe(true);
  });

  test('keeps the location of an async line, with and without parentheses', () => {
    const error = new Error('x');
    error.stack = [
      'Error: x',
      `    at async file://${APP_DIR}src/index.ts:5:3`,
      `    at async Layer.handle (file://${APP_DIR}src/b.ts:2:2)`
    ].join('\n');

    expect(toSafeError(error).stack).toEqual([`file://${APP_DIR}src/index.ts:5:3`, `file://${APP_DIR}src/b.ts:2:2`]);
  });

  describe('NFR-06: drops the lines of the message that look like a call location', () => {
    const fileId = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
    const fakeUnderApp = `    at ${APP_DIR}src/victim@example.com.ts:1:1`;
    const fakeNode = `    at node:${fileId}:1:1`;
    const thisFile = 'tests/utils/sanitize.test.ts';

    test.each([
      ['as the last line', `failed\n${fakeUnderApp}\n${fakeNode}`],
      ['in the middle', `failed\n${fakeUnderApp}\nnext\n${fakeNode}\nlast`],
      ['with surrounding spaces', `failed\n   ${fakeUnderApp.trim()}   \n\t${fakeNode.trim()}`]
    ])('%s', (_name, message) => {
      const safe = toSafeError(new Error(message));
      const json = JSON.stringify(safe);

      expect(json).not.toContain('victim');
      expect(json).not.toContain(fileId);
      expect(safe.stack.some(location => location.includes(thisFile))).toBe(true);
    });

    test('also in the message of a cause, while keeping the real location of the cause', () => {
      const cause = new Error(`inner\n${fakeUnderApp}\n${fakeNode}`);
      const safe = toSafeError(new Error('outer', { cause }));
      const json = JSON.stringify(safe);

      expect(json).not.toContain('victim');
      expect(json).not.toContain(fileId);
      expect(safe.cause?.stack.some(location => location.includes(thisFile))).toBe(true);
    });

    test('keeps the real locations of an error whose message was rewritten after creation, without throwing', () => {
      const error = new Error(`failed\n${fakeUnderApp}`);
      error.message = 'changed';

      let safe: ReturnType<typeof toSafeError> | undefined;
      expect(() => {
        safe = toSafeError(error);
      }).not.toThrow();
      expect(safe?.stack.some(location => location.includes(thisFile))).toBe(true);
    });

    test.each([
      ['a number', 42],
      ['undefined', undefined]
    ])('does not throw when the message is %s', (_name, message) => {
      const error = new Error('x');
      Object.defineProperty(error, 'message', { value: message });
      expect(toSafeError(error).stack.some(location => location.includes(thisFile))).toBe(true);
    });

    test('does not throw when the message getter throws', () => {
      const error = new Error('x');
      Object.defineProperty(error, 'message', {
        get() {
          throw new Error('getter failed');
        }
      });
      expect(() => toSafeError(error)).not.toThrow();
    });
  });

  test('keeps a cause as a safe error, up to a limited depth', () => {
    const root = new Error('root taro@example.com');
    const middle = new Error('middle', { cause: root });
    const top = new Error('top', { cause: middle });

    const safe = toSafeError(top);

    expect(safe.cause?.cause?.name).toBe('Error');
    expect(JSON.stringify(safe)).not.toContain('taro@example.com');

    let chain: Error = new Error('root');
    for (let i = 0; i < 10; i++) chain = new Error('next', { cause: chain });
    let causeCount = 0;
    for (let node = toSafeError(chain).cause; node; node = node.cause) causeCount++;
    expect(causeCount).toBe(3);
  });

  test('stops at an error whose cause points to itself', () => {
    const error = new Error('self');
    Object.defineProperty(error, 'cause', { value: error });
    expect(() => toSafeError(error)).not.toThrow();
  });

  test.each([
    ['a Google file ID', '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'],
    ['an API key', ['AIza', 'SyA1234567890abcdefghijklmnopqrstu'].join('')],
    ['a hexadecimal run', '0123456789abcdef0123456789abcdef'],
    ['a lower-case hexadecimal run', 'abcdef0123456789abcdef0123456789'],
    ['an address', 'taro@example.com'],
    ['a URL', 'https://example.com/x']
  ])('NFR-06: replaces a code that looks like %s', (_name, code) => {
    const safe = toSafeError(Object.assign(new Error('x'), { code }));
    expect(safe.code).toBe(INVALID);
    expect(JSON.stringify(safe)).not.toContain(code);
  });

  test('NFR-06: replaces a name that is not an identifier', () => {
    const error = new Error('x');
    error.name = 'taro@example.com';
    expect(toSafeError(error).name).toBe(INVALID);
  });

  test.each([403, 'ECONNRESET', 'ERR_HTTP2_ERROR', 'not_found', 'notFound', 'Http2Error'])(
    'passes the identifier-shaped code %j',
    code => {
      expect(toSafeError(Object.assign(new Error('x'), { code })).code).toBe(String(code));
    }
  );

  test('NFR-06: never outputs the message, even a multi-line one with fake call lines that is rewritten later', () => {
    const error = new Error(
      'Request for taro@example.com failed\n    at https://example.com/x/abc:1:2\n    at Object.<anonymous> (secret value:3:4)'
    );
    error.message = 'changed';

    const json = JSON.stringify(toSafeError(error));

    expect(json).not.toMatch(/taro|example\.com|secret|failed|changed/);
  });

  test('does not throw and shows nothing for a malformed error', () => {
    const brokenStack = Object.assign(new Error('x'), { stack: 12345 });
    expect(toSafeError(brokenStack).stack).toEqual([]);

    const throwing = new Error('x');
    for (const key of ['name', 'code', 'status', 'stack', 'cause']) {
      Object.defineProperty(throwing, key, {
        get() {
          throw new Error('getter failed taro@example.com');
        }
      });
    }
    const safe = toSafeError(throwing);
    expect(JSON.stringify(safe)).not.toContain('taro');
    expect(safe.name).toBe(INVALID);
  });

  test.each([
    ['a string', 'taro@example.com'],
    ['null', null],
    ['undefined', undefined],
    ['a plain object', { message: 'taro@example.com', code: 'X' }]
  ])('shows nothing from %s, which is not an Error', (_name, value) => {
    expect(toSafeError(value)).toEqual({ name: 'NonError', stack: [] });
  });
});
