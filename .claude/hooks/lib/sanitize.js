'use strict';

// 量指定子に上限を付け、長い入力で遅くならないようにする（Stop のフックは 1 ターンごとに動く）
const KEY_NAME = '[\\w-]{0,40}(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)[\\w-]{0,40}';

const PATTERNS = [
  [/\b(AKIA|ASIA|AROA|AIDA)[A-Z0-9]{16}\b/g, '[REDACTED]'],
  [/\bgh[pousr]_[A-Za-z0-9]{36,255}/g, '[REDACTED]'],
  [/github_pat_[A-Za-z0-9_]{82}/g, '[REDACTED]'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,255}/g, '[REDACTED]'],
  [/\bsk-(?:ant-)?[A-Za-z0-9_-]{20,255}/g, '[REDACTED]'],
  [/eyJ[A-Za-z0-9_-]{1,4096}\.eyJ[A-Za-z0-9_-]{1,8192}\.[A-Za-z0-9_-]{1,4096}/g, '[REDACTED]'],
  [/-----BEGIN [A-Z ]{1,64}-----[\s\S]{0,16384}?-----END [A-Z ]{1,64}-----/g, '[REDACTED]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,4096}/gi, '$1 [REDACTED]'],
  // scheme://user:password@host
  [/\b([a-z][a-z0-9+.-]{0,20}:\/\/)[^\s:@/]{1,256}:[^\s@/]{1,256}@/gi, '$1[REDACTED]@'],
  // password=x、AWS_SECRET_ACCESS_KEY=x、"token": "x"、api-key: x
  [new RegExp(`(${KEY_NAME})(["']?\\s*[=:]\\s*)("[^"\\n]{0,4096}"|'[^'\\n]{0,4096}'|\\S{1,4096})`, 'gi'),
    (m, key, sep) => `${key}${sep}[REDACTED]`],
];

function sanitize(str) {
  if (typeof str !== 'string') return str;
  return PATTERNS.reduce((s, [re, rep]) => s.replace(re, rep), str);
}

module.exports = { sanitize };
