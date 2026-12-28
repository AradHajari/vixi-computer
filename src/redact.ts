// Secret redaction for screen text, window titles, driver errors, and clipboard reads.
// Deliberately leaves element tokens (e.g. s00000001:42) and normal UI coordinates untouched.

const MASK = "[REDACTED]";

const PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // Private keys (PEM & PGP, complete or truncated on screen)
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g,
    "[REDACTED PRIVATE KEY]",
  ],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]{16,}/g, "[REDACTED PRIVATE KEY]"],
  // Bearer / Token / ApiKey auth headers
  [/\b(Bearer|Token|ApiKey)\s+[A-Za-z0-9._~+/-]{12,}=*/gi, `$1 ${MASK}`],
  // Basic auth credentials (including short base64 pairs like "dXNlcjpwYXNz")
  [/\b(Basic)\s+[A-Za-z0-9+/]{8,}={0,2}\b/gi, `$1 ${MASK}`],
  // Cookie and X-Api-Key headers
  [/\b(X-Api-Key|Cookie)\s*:\s*[^\r\n]+/gi, `$1: ${MASK}`],
  // URL userinfo credentials (e.g. postgres://user:pass@host)
  [
    /\b((?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp|ftp|ssh):\/\/[^/\s:@]+:)[^/\s@]+@/gi,
    `$1${MASK}@`,
  ],
  // JWTs (three base64url segments starting with eyJ)
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, MASK],
  // Well-known API key prefixes (OpenAI, Anthropic, GitHub, GitLab, Google, AWS, Slack, Stripe, npm, HuggingFace, SendGrid)
  [
    /\b(?:sk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{10,}|(?:rk|sk)_(?:live|test)_[A-Za-z0-9]{16,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{20,})\b/g,
    MASK,
  ],
  // Secret-named URL query/fragment parameters (excludes ordinary `code=200` status codes)
  [
    /([?&#](?:access_token|id_token|refresh_token|auth_token|token|api_?key|key|auth|client_secret|secret|password|passwd|session|session_?id|oauth_?code|auth_?code|sig|signature|samlresponse)=)[^&#\s"'<>]+/gi,
    `$1${MASK}`,
  ],
];

export function redactSecrets(text: string): string {
  if (!text) return text;
  let out = text;
  for (const [pattern, replacement] of PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}
