'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('sanitize: redacts AWS access key', () => {
  const { sanitize } = require('../lib/sanitize');
  const result = sanitize('key=AKIAIOSFODNN7EXAMPLE');
  assert.ok(!result.includes('AKIAIOSFODNN7EXAMPLE'));
  assert.ok(result.includes('[REDACTED]'));
});

test('sanitize: redacts GitHub token', () => {
  const { sanitize } = require('../lib/sanitize');
  const result = sanitize('token ghp_' + 'A'.repeat(36));
  assert.ok(result.includes('[REDACTED]'));
});

test('sanitize: redacts password= pattern', () => {
  const { sanitize } = require('../lib/sanitize');
  const result = sanitize('mysql -u root --password=secret123');
  assert.ok(!result.includes('secret123'));
});

test('sanitize: leaves plain text untouched', () => {
  const { sanitize } = require('../lib/sanitize');
  const result = sanitize('git status --short');
  assert.equal(result, 'git status --short');
});

const SLACK_TOKEN = ['xoxb', '1234567890', 'abcdefghij'].join('-');

test('sanitize: redacts common secret shapes', () => {
  const { sanitize } = require('../lib/sanitize');
  const secrets = {
    'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY': 'wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY',
    'Authorization: Bearer abcdefgh12345678': 'abcdefgh12345678',
    'Authorization: Basic dXNlcjpwYXNzd29yZA==': 'dXNlcjpwYXNzd29yZA==',
    '{"token": "json-secret-value"}': 'json-secret-value',
    'api-key: dashed-secret': 'dashed-secret',
    'password = "two words"': 'two words',
    // gitleaks が本物のトークンと見なさないよう、実行時に組み立てる
    [`SLACK_BOT_TOKEN is ${SLACK_TOKEN}`]: SLACK_TOKEN,
    'key sk-ant-api03-abcdefghijklmnopqrstuvwxyz': 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz',
    'postgres://admin:pw-in-url@db.example.com/app': 'pw-in-url',
    ['gho_' + 'B'.repeat(36)]: 'gho_' + 'B'.repeat(36),
  };
  for (const [input, secret] of Object.entries(secrets)) {
    assert.ok(!sanitize(input).includes(secret), input);
  }
  assert.equal(sanitize('{"token": "x"}'), '{"token": [REDACTED]}');
});

test('sanitize: stays fast on long adversarial input', () => {
  const { sanitize } = require('../lib/sanitize');
  const inputs = ['eyJ'.repeat(30000), '-----BEGIN X-----'.repeat(5000), 'a'.repeat(100000), 'x-'.repeat(50000)];
  const start = Date.now();
  for (const input of inputs) sanitize(input);
  const elapsed = Date.now() - start;
  // 手元では約 0.4 秒、CI のランナーでは 1 秒を超えることがある。上限のない正規表現なら、これより桁違いに遅くなる
  assert.ok(elapsed < 5000, `took ${elapsed} ms`);
});
