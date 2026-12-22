'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { humanPrompt, lastAssistantText, parseLines } = require('../lib/transcript');

const user = (content, extra = {}) => ({ type: 'user', message: { role: 'user', content }, ...extra });
const human = { origin: { kind: 'human' } };

test('transcript: human prompt is returned as text', () => {
  assert.deepEqual(humanPrompt(user('フックを直しましょう', human)), { text: 'フックを直しましょう', command: null });
});

test('transcript: entry without origin (older transcript) is treated as human', () => {
  assert.deepEqual(humanPrompt(user('fix it')), { text: 'fix it', command: null });
});

test('transcript: harness-injected entries are excluded', () => {
  const injected = [
    user('<task-notification>\n<task-id>a1</task-id>', { origin: { kind: 'task-notification' } }),
    user('Your claude.ai usage limit has reset. Continue the task', { isMeta: true, origin: { kind: 'auto-continuation' } }),
    user('[Usage limit reached; a short grace allowance remains]', { isMeta: true }),
    user([{ type: 'text', text: 'Base directory for this skill: /x' }], { isMeta: true }),
    // origin がない古い transcript でも、先頭のタグで見分ける
    user('<task-notification><task-id>a1</task-id>'),
    user('<system-reminder>x</system-reminder>'),
    user('<local-command-stdout>done</local-command-stdout>'),
    user('<local-command-caveat>The command below</local-command-caveat>'),
    user('summary', { isCompactSummary: true }),
    user('from a subagent', { isSidechain: true }),
    user([{ type: 'tool_result', tool_use_id: 't', content: 'ok' }]),
    user('   '),
    { type: 'assistant', message: { role: 'assistant', content: 'x' } },
    null,
  ];
  for (const entry of injected) assert.equal(humanPrompt(entry), null, JSON.stringify(entry));
});

test('transcript: slash command becomes /name args', () => {
  const text = '<command-message>dev-workflow</command-message>\n<command-name>/dev-workflow</command-name>\n<command-args>phase 3</command-args>';
  assert.deepEqual(humanPrompt(user(text, human)), { text: '/dev-workflow phase 3', command: 'dev-workflow' });
  assert.deepEqual(humanPrompt(user('<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>')),
    { text: '/clear', command: 'clear' });
  assert.equal(humanPrompt(user('<command-message>x</command-message>')), null);
});

test('transcript: text blocks in array content are joined', () => {
  assert.deepEqual(humanPrompt(user([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }], human)),
    { text: 'a b', command: null });
});

test('transcript: lastAssistantText returns the latest text, skipping tool calls and sidechains', () => {
  const entries = [
    { type: 'assistant', message: { content: [{ type: 'text', text: 'first' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'final answer' }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: {} }] } },
    { type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'sub' }] } },
    user('next', human),
  ];
  assert.equal(lastAssistantText(entries), 'final answer');
  assert.equal(lastAssistantText([]), '');
});

test('transcript: parseLines skips malformed lines', () => {
  assert.deepEqual(parseLines(['{"a":1}', 'not json', '{"b":2}']), [{ a: 1 }, { b: 2 }]);
});

test('transcript: a prompt that quotes a command tag is not a slash command', () => {
  const text = '`<command-name>/clear</command-name>` がタスクとして記録されている';
  assert.deepEqual(humanPrompt(user(text, human)), { text, command: null });
});

test('transcript: injected blocks in array content are dropped, real text is kept', () => {
  const content = [
    { type: 'text', text: '<system-reminder>ctx</system-reminder>' },
    { type: 'text', text: 'always run tests' },
  ];
  assert.deepEqual(humanPrompt(user(content, human)), { text: 'always run tests', command: null });
});

test('transcript: lastAssistantText skips API errors and synthetic replies', () => {
  const entries = [
    { type: 'assistant', message: { model: 'claude-opus-5-6', content: [{ type: 'text', text: 'handoff' }] } },
    { type: 'assistant', isApiErrorMessage: true, message: { content: [{ type: 'text', text: 'API Error' }] } },
    { type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'limit reached' }] } },
  ];
  assert.equal(lastAssistantText(entries), 'handoff');
});
