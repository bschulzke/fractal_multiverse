// The publishing gate's rules (docs/verification.md, section 4). Pure
// functions; gate.mjs feeds them text from files and from OCR.
//
// `ocr: true` rules also run on text read out of screenshots and video frames.
// They're written to survive OCR's mistakes (stray spaces, odd dashes). A rule
// with an `ocrRe` uses that pattern on OCR text instead of `re`. The others
// need exact text, so they only run on files: run on OCR, they'd fail on noise
// (an email misread as outside example.test) and block publishing for nothing.

export const RULES = [
  {
    id: 'anthropic-key',
    what: 'an Anthropic API key (fixture keys and redacted ones are allowed)',
    ocr: true,
    // The separators after "ant" are consumed in full before the check, so the
    // lookahead always sees the first real character of the key. Single spaces
    // inside the key are allowed: OCR splits long strings into chunks.
    re: /sk[\s\-–—_]*ant[\s\-–—_]+(?!FIXTURE|\[REDACTED\])[A-Za-z0-9](?: ?[A-Za-z0-9_\-–—]){7,}/gi,
    // On OCR text, any visible character after the first counts: OCR misreads a
    // few characters of a long key as symbols (¥ for Y, £ for E, # for f, é for 6).
    // With `re`, one of those in the first 8 characters ends the match too soon,
    // and a real key starts "api03-", so only 2 random characters were spare.
    // The first character can't be a quote, bracket or punctuation mark, so
    // prose such as `contains "sk-ant-"` and hints such as "sk-ant…AA" don't match.
    // The "s" may be misread (5, $, §) or lost to the word before it ("Leaked
    // key: sk-" read as "Leaked ke’" then "k-"); a lone "k" must start a word.
    ocrRe: /(?:[s5$§]|(?<![A-Za-z0-9]))k[\s\-–—_]*ant[\s\-–—_]+(?!FIXTURE|\[REDACTED\])[^\s\-–—_"'`“”‘’….,:;()[\]<>](?: ?\S){7,}/gi,
  },
  { id: 'private-key', what: 'a PEM private key', ocr: true, re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { id: 'aws-key', what: 'an AWS access key ID', ocr: true, re: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: 'jwt', what: 'a JSON Web Token (session or ID token)', ocr: false, re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { id: 'github-token', what: 'a GitHub token', ocr: false, re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g },
  {
    id: 'connection-string',
    what: 'a database connection string with a password',
    ocr: false,
    re: /\b(?:Host|Server)=[^;\s]+;[^\n]*?\bPassword=[^;\s"']+|\bpostgres(?:ql)?:\/\/[^\s:/]+:[^\s@/]+@/gi,
  },
  {
    id: 'email',
    what: 'an email address outside example.test (only synthetic users may appear)',
    ocr: false,
    re: /\b[A-Za-z0-9._%+-]+@(?!example\.test\b)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g,
  },
];

/** Shows enough of a match to find it, without republishing it in the log. */
export function hint(match) {
  const s = match.replace(/\s+/g, ' ');
  return s.length <= 10 ? `${s.slice(0, 3)}…` : `${s.slice(0, 6)}…${s.slice(-2)} (${s.length} chars)`;
}

/**
 * Findings in one piece of text.
 * - source: where the text came from (file, or file + frame), for the report
 * - ocr: the text was read out of an image, so only OCR-safe rules apply
 * - knownSecrets: this run's real secret values (e.g. the database password); any exact occurrence is a finding
 */
export function scanText(text, { source, ocr = false, knownSecrets = [] }) {
  const findings = [];
  for (const rule of RULES) {
    if (ocr && !rule.ocr) continue;
    for (const m of text.matchAll((ocr && rule.ocrRe) || rule.re)) findings.push({ source, rule: rule.id, what: rule.what, hint: hint(m[0]) });
  }
  for (const secret of knownSecrets) {
    if (secret.length >= 8 && text.includes(secret)) {
      findings.push({ source, rule: 'known-secret', what: "one of this run's real secrets", hint: hint(secret) });
    }
  }
  return findings;
}

/** Secret values from a .env file: variables named like secrets (PASSWORD, SECRET, TOKEN, KEY), not settings such as SITE_ADDRESS. */
export function secretsFromEnvFile(text) {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && l.includes('='))
    .filter((l) => /(PASSWORD|SECRET|TOKEN|KEY)/i.test(l.slice(0, l.indexOf('='))))
    .map((l) => l.slice(l.indexOf('=') + 1).trim().replace(/^["']|["']$/g, ''))
    .filter((v) => v.length >= 8);
}
