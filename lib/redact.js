/** Credential redaction & secret detection helpers — zero external deps */
'use strict';

/**
 * Ordered from most specific to most general so detectSecrets() assigns
 * precise secret types without overlapping duplicate matches.
 */
const REDACT_PATTERNS = [
  { type: 'pem_private_key',         pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g },
  { type: 'pem_private_key',         pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g },
  { type: 'google_api_key',          pattern: /AIza[0-9A-Za-z\-_]{35,}/g },
  { type: 'google_aq_token',         pattern: /AQ\.[A-Za-z0-9_\-]{20,}/g },
  { type: 'google_oauth_token',      pattern: /ya29\.[0-9A-Za-z\-_]+/g },
  { type: 'anthropic_api_key',       pattern: /sk-ant-(?:api\d{2}-)?[A-Za-z0-9\-_]{20,}/g },
  { type: 'openai_project_key',      pattern: /sk-(?:proj|svcacct|admin|live|test)-[A-Za-z0-9\-_]{20,}/g },
  { type: 'openai_api_key',          pattern: /sk-[A-Za-z0-9\-_]{20,}/g },
  { type: 'github_fine_grained_pat', pattern: /github_pat_[A-Za-z0-9_]{22,}/g },
  { type: 'github_token',            pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g },
  { type: 'aws_access_key',          pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { type: 'slack_token',             pattern: /\bxox[baprs]-[A-Za-z0-9\-]{10,}\b/g },
  { type: 'huggingface_token',       pattern: /\bhf_[A-Za-z0-9]{20,}\b/g },
  { type: 'gitlab_pat',              pattern: /\bglpat-[A-Za-z0-9\-_]{20,}\b/g },
  { type: 'npm_token',               pattern: /\bnpm_[A-Za-z0-9]{20,}\b/g },
  { type: 'pypi_token',              pattern: /\bpypi-[A-Za-z0-9\-_]{20,}\b/g },
  { type: 'notion_token',            pattern: /\bntn_[A-Za-z0-9]{20,}\b/g },
  { type: 'linear_api_key',          pattern: /\blin_api_[A-Za-z0-9]{20,}\b/g },
  { type: 'tavily_api_key',          pattern: /\btvly-[A-Za-z0-9\-_]{20,}\b/g },
  { type: 'perplexity_api_key',      pattern: /\bpplx-[A-Za-z0-9]{20,}\b/g },
  { type: 'url_credentials',         pattern: /\b(?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp|ftp):\/\/[^:\s/@"'`]+:[^@\s/"'`]+@[^\s"'`]+/gi },
  { type: 'bearer_auth',             pattern: /\bBearer\s+[A-Za-z0-9\-._~+/]{16,}=*/gi },
  { type: 'basic_auth',              pattern: /\bBasic\s+[A-Za-z0-9+/]{12,}={0,2}/gi },
  { type: 'jwt_token',               pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
];

const SENSITIVE_KEYS = new Set([
  'api_key', 'apikey', 'token', 'secret', 'password', 'passwd', 'pwd',
  'credential', 'credentials', 'authorization', 'x-goog-api-key', 'x-api-key',
  'private_key', 'client_secret', 'access_token', 'refresh_token',
  'database_url', 'connection_string', 'dsn', 'auth_header', 'cookie',
]);

/**
 * Keys that contain words like "token", "auth", "key", or "secret"
 * in metadata/configuration contexts that are NOT actual credentials.
 */
const SAFE_KEY_EXACT = new Set([
  'auth_type', 'authtype', 'selectedtype', 'auth_method', 'auth_mode', 'auth_provider',
  'tokens', 'total_tokens', 'max_tokens', 'max_output_tokens', 'est_tokens',
  'input_tokens', 'output_tokens', 'cached_tokens', 'thought_tokens', 'token_count',
  'token_limit', 'key_tools', 'hotkey', 'shortcut_key', 'keybinding', 'keybindings',
  'primary_key', 'sort_key', 'public_key', 'publickey', 'ssh_public_key',
  'secret_hits', 'secret_fields', 'secret_type', 'has_hardcoded_secret', 'secret_count',
  'password_policy', 'require_password', 'tokenizer',
]);

const SAFE_KEY_SUFFIX_RE = /(?:_count|_limit|_length|_hits|_fields|_type|_mode|_method|_tokens|_policy)$/i;

const SENSITIVE_KEY_SUBSTRING_RE =
  /(?:api[_-]?key|apikey|token|secret|password|passwd|credential|authorization|auth[_-]?header|private[_-]?key|access[_-]?key|client[_-]?secret|session[_-]?id|database[_-]?url|connection[_-]?string|(?:^|[_-])(?:pwd|dsn|cookie|bearer)(?:$|[_-]))/i;

function isSensitiveKey(key) {
  if (typeof key !== 'string' || !key) return false;
  const lower = key.toLowerCase().trim();
  if (SENSITIVE_KEYS.has(lower)) return true;
  if (SAFE_KEY_EXACT.has(lower)) return false;
  if (SAFE_KEY_SUFFIX_RE.test(lower)) return false;
  if (/^public[_-]?key$/i.test(lower)) return false;
  return SENSITIVE_KEY_SUBSTRING_RE.test(lower);
}

/**
 * Returns true if a string value is an environment variable indirection
 * (e.g., "${OPENAI_API_KEY}", "$GITHUB_TOKEN", "env:MY_KEY", "{{API_KEY}}")
 * rather than a literal hardcoded credential.
 */
function isEnvVarRef(val) {
  if (typeof val !== 'string') return false;
  const s = val.trim();
  if (!s) return false;
  return (
    /^\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}$/.test(s) ||
    /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(s) ||
    /^env:[A-Za-z_][A-Za-z0-9_]*$/i.test(s) ||
    /^\{\{\s*(?:env\.)?[A-Za-z_][A-Za-z0-9_]*\s*\}\}$/.test(s) ||
    /^process\.env\.[A-Za-z_][A-Za-z0-9_]*$/.test(s)
  );
}

/**
 * Returns true for obvious placeholder/example values that are not real secrets.
 */
function looksLikePlaceholder(val) {
  if (typeof val !== 'string') return false;
  const s = val.trim();
  if (!s) return true;
  return (
    /^<[^>]+>$/.test(s) ||
    /^(?:your[_-].+|replace[_-].+|example|changeme|placeholder|todo|none|null|redacted|\[redacted[^\]]*\]|xxx+|\*{3,})$/i.test(s)
  );
}

/**
 * Find non-overlapping secret matches in `text` with offsets and 1-indexed lines.
 * Internal helper — never exposes matched secret values outside this module.
 */
function findSecretMatches(text) {
  if (typeof text !== 'string' || !text) return [];
  const spans = [];

  for (const { type, pattern } of REDACT_PATTERNS) {
    const rx = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g');
    let m;
    while ((m = rx.exec(text)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (end <= start) { rx.lastIndex++; continue; }
      const overlaps = spans.some(s => start < s.end && end > s.start);
      if (!overlaps) {
        spans.push({ type, start, end, length: m[0].length });
      }
    }
  }

  spans.sort((a, b) => a.start - b.start);

  // Compute 1-indexed line number for each span
  let line = 1;
  let cursor = 0;
  for (const s of spans) {
    for (let i = cursor; i < s.start; i++) {
      if (text.charCodeAt(i) === 10) line++;
    }
    cursor = s.start;
    s.line = line;
  }
  return spans;
}

/**
 * Detect secrets in arbitrary text.
 * Returns [{ type, line }] — NEVER includes secret values.
 */
function detectSecrets(text) {
  return findSecretMatches(text).map(({ type, line }) => ({ type, line }));
}

/**
 * Redact all inline secrets in an arbitrary string.
 * Replaces matched secret spans with [REDACTED-Nchars] (or [REDACTED-PEM-PRIVATE-KEY]).
 */
function redact(text) {
  if (typeof text !== 'string' || !text) return text;
  const spans = findSecretMatches(text);
  if (!spans.length) return text;

  let out = '';
  let last = 0;
  for (const s of spans) {
    out += text.slice(last, s.start);
    out += s.type === 'pem_private_key'
      ? '[REDACTED-PEM-PRIVATE-KEY]'
      : `[REDACTED-${s.length}chars]`;
    last = s.end;
  }
  out += text.slice(last);
  return out;
}

function redactValue(key, val) {
  if (typeof val !== 'string') return val;
  if (isEnvVarRef(val)) return val;
  if (isSensitiveKey(key)) return `[REDACTED-${val.length}chars]`;
  return redact(val);
}

function redactDict(obj, seen) {
  if (obj === null || typeof obj !== 'object') return obj;
  const visited = seen || new WeakSet();
  if (visited.has(obj)) return '[Circular]';
  visited.add(obj);

  if (Array.isArray(obj)) {
    return obj.map((item, i) =>
      typeof item === 'object' && item !== null
        ? redactDict(item, visited)
        : redactValue(String(i), item)
    );
  }
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== null && typeof v === 'object') out[k] = redactDict(v, visited);
    else out[k] = redactValue(k, v);
  }
  return out;
}

module.exports = {
  redact,
  redactDict,
  redactValue,
  REDACT_PATTERNS,
  SENSITIVE_KEYS,
  detectSecrets,
  isSensitiveKey,
  isEnvVarRef,
  looksLikePlaceholder,
};
