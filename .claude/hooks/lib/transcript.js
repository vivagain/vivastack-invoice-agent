'use strict';

// transcript の role "user" には、人の入力のほかに、ハーネスが差し込んだもの
// （サブエージェントの完了通知、使用量の制限の通知、skill の本文、system-reminder など）が入る。
// 人の入力だけを取り出す。

// origin がない古い transcript で、ハーネスが差し込んだものと見分ける先頭のタグ
const INJECTED_PREFIX = /^<(task-notification|system-reminder|local-command-stdout|local-command-caveat)\b/i;
// slash command の項目は、先頭が <command-message> か <command-name> である。本文の途中で引用したタグは command と見なさない
const COMMAND_NAME = /^(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/i;
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/i;

function entryText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  // tool_result だけの項目は空になる。ブロックごとに、差し込まれた system-reminder などを除く
  return content
    .filter(b => b && b.type === 'text' && typeof b.text === 'string' && !INJECTED_PREFIX.test(b.text.trim()))
    .map(b => b.text)
    .join(' ');
}

/**
 * 人の入力なら { text, command } を返す。それ以外は null。
 * command は slash command の名前（`/` なし）。そのとき text は `/name args` の形にする。
 */
function humanPrompt(entry) {
  if (!entry || entry.type !== 'user' || entry.message?.role !== 'user') return null;
  if (entry.isMeta || entry.isSidechain || entry.isCompactSummary) return null;
  // origin がある transcript では、kind が human のものだけが人の入力（task-notification・auto-continuation などを除く）
  if (entry.origin && entry.origin.kind !== 'human') return null;

  const raw = entryText(entry.message.content).trim();
  if (!raw || INJECTED_PREFIX.test(raw)) return null;

  const name = raw.match(COMMAND_NAME);
  if (name) {
    const args = (raw.match(COMMAND_ARGS)?.[1] || '').trim();
    return { text: args ? `/${name[1]} ${args}` : `/${name[1]}`, command: name[1] };
  }
  if (/^<command-(message|args)>/i.test(raw)) return null;
  return { text: raw, command: null };
}

/** 最後の assistant の応答の本文（ツールの呼び出しを除く）。なければ ''。 */
function lastAssistantText(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type !== 'assistant' || entry.isSidechain || !Array.isArray(entry.message?.content)) continue;
    // API のエラーや使用量の制限の通知は、ハーネスが作った応答で、引き継ぎにならない
    if (entry.isApiErrorMessage || entry.message.model === '<synthetic>') continue;
    const text = entryText(entry.message.content).trim();
    if (text) return text;
  }
  return '';
}

function parseLines(lines) {
  const entries = [];
  for (const line of lines) {
    try { entries.push(JSON.parse(line)); } catch { /* malformed line */ }
  }
  return entries;
}

module.exports = { humanPrompt, lastAssistantText, parseLines };
