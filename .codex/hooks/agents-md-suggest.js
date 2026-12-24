/**
 * @module .codex/hooks/agents-md-suggest
 * Scans Codex session transcripts for persistent rules or user corrections and saves
 * draft `AGENTS.md` update suggestions under the hook state directory.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { statePath, atomicWrite } = require('./state');
const { sanitize } = require('../../.claude/hooks/lib/sanitize');
const {
  PERSISTENT_RULE_PATTERNS, CORRECTION_PATTERNS,
} = require('../../.claude/hooks/scripts/claude-md-suggest');

const GENERATED_TEXT = /^(?:# AGENTS\.md instructions\b|<(?:skill|environment_context|user_shell_command|user_instructions|system-reminder)\b)/i;

function userText(entry) {
  const payload = entry?.payload;
  // A model-facing response_item with role=user can also carry injected context.
  if (entry?.type !== 'event_msg' || entry.isMeta || payload?.isMeta) return '';
  if (payload?.type === 'user_message' && typeof payload.message === 'string') {
    return GENERATED_TEXT.test(payload.message.trimStart()) ? '' : payload.message;
  }
  const item = payload?.item;
  if (payload?.type !== 'item_completed' || item?.type !== 'UserMessage' || item.isMeta ||
      !Array.isArray(item.content)) return '';
  return item.content
    .filter(block => block?.type === 'text' && typeof block.text === 'string' &&
      !GENERATED_TEXT.test(block.text.trimStart()))
    .map(block => block.text)
    .join(' ');
}

/**
 * Scans a JSONL session transcript and writes sanitized `AGENTS.md` update suggestions if any match.
 *
 * @param {string} transcriptPath - Path to the Codex session JSONL transcript file.
 * @param {string} session - Hashed session identifier used for the output filename.
 * @returns {Promise<void>}
 */
async function saveSuggestions(transcriptPath, session) {
  if (typeof transcriptPath !== 'string' || !fs.statSync(transcriptPath, { throwIfNoEntry: false })?.isFile()) return;
  const rules = new Set();
  const corrections = new Set();
  const stream = fs.createReadStream(transcriptPath, { encoding: 'utf8' });
  try {
    const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of lines) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const message = userText(entry).trim();
      const rule = PERSISTENT_RULE_PATTERNS.some(pattern => pattern.test(message));
      if (!rule && !CORRECTION_PATTERNS.some(pattern => pattern.test(message))) continue;
      const normalized = sanitize(message).replace(/\s+/g, ' ');
      const excerpt = normalized.length > 240 ? normalized.slice(0, 239) + '…' : normalized;
      (rule ? rules : corrections).add(excerpt);
    }
  } finally {
    stream.destroy();
  }
  if (rules.size === 0 && corrections.size === 0) return;

  const draft = [
    '# AGENTS.md update suggestions',
    '',
    '> Review these session excerpts before incorporating them into AGENTS.md.',
    '',
  ];
  for (const [heading, excerpts] of [['Persistent rules', rules], ['Corrections', corrections]]) {
    if (excerpts.size > 0) draft.push(`## ${heading}`, '', ...[...excerpts].map(text => `- ${text}`), '');
  }
  atomicWrite(statePath('sessions', `${session}-agents-md-suggest.md`), draft.join('\n'));
}

/**
 * Lists up to the 3 most recently modified `AGENTS.md` suggestion draft files in `sessionsDir`.
 *
 * @param {string} sessionsDir - Directory containing session suggestion markdown files.
 * @returns {string[]} Up to 3 file paths ordered from newest to oldest.
 */
function recentSuggestions(sessionsDir) {
  return fs.readdirSync(sessionsDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && /^[a-f0-9]{24}-agents-md-suggest\.md$/.test(entry.name))
    .map(entry => {
      const file = path.join(sessionsDir, entry.name);
      return { file, updated: fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs };
    })
    .filter(entry => entry.updated !== undefined)
    .sort((a, b) => b.updated - a.updated)
    .slice(0, 3)
    .map(entry => entry.file);
}

module.exports = { saveSuggestions, recentSuggestions };
