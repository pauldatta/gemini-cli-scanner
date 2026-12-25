/** Tests for lib/redact.js */
'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  redact,
  redactDict,
  redactValue,
  REDACT_PATTERNS,
  SENSITIVE_KEYS,
  detectSecrets,
  isSensitiveKey,
  isEnvVarRef,
} = require('../lib/redact');

describe('exports contract', () => {
  it('exports all v4.0 API symbols', () => {
    assert.equal(typeof redact, 'function');
    assert.equal(typeof redactDict, 'function');
    assert.equal(typeof redactValue, 'function');
    assert.equal(typeof detectSecrets, 'function');
    assert.equal(typeof isSensitiveKey, 'function');
    assert.ok(Array.isArray(REDACT_PATTERNS) && REDACT_PATTERNS.length >= 20);
    assert.ok(SENSITIVE_KEYS instanceof Set);
  });
});

describe('isSensitiveKey', () => {
  it('detects exact and substring sensitive key names', () => {
    for (const k of [
      'api_key', 'Authorization', 'password', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY',
      'GITHUB_TOKEN', 'GITHUB_PERSONAL_ACCESS_TOKEN', 'AWS_SECRET_ACCESS_KEY',
      'POSTGRES_PASSWORD', 'DATABASE_URL', 'BRAVE_API_KEY', 'SLACK_BOT_TOKEN',
      'CLIENT_SECRET', 'SSH_PRIVATE_KEY', 'X-API-KEY', 'x-goog-api-key',
    ]) {
      assert.equal(isSensitiveKey(k), true, `Expected ${k} to be sensitive`);
    }
  });

  it('allows safe non-secret metadata keys', () => {
    for (const k of [
      'auth_type', 'max_tokens', 'total_tokens', 'est_tokens', 'token_count',
      'tokens', 'public_key', 'hotkey', 'key_tools', 'secret_hits', 'secret_fields',
      'secret_type', 'has_hardcoded_secret', 'password_policy', 'command', 'name',
    ]) {
      assert.equal(isSensitiveKey(k), false, `Expected ${k} to be safe`);
    }
  });
});

describe('detectSecrets & redact', () => {
  // Construct synthetic test tokens dynamically so static secret scanners do not false-positive
  const tok = (...parts) => parts.join('');
  const cases = [
    ['google_api_key',          tok('AIza', 'SyDabc123xyz789_ABCDEFGHIJKLMNOPQRS')],
    ['google_oauth_token',      tok('ya29', '.a0AfH6SMBxSomeLongOAuthTokenValue12345')],
    ['anthropic_api_key',       tok('sk-ant', '-api03-abcdefghijklmnopqrstuvwxyz123456')],
    ['openai_project_key',      tok('sk-proj', '-abcdefghijklmnopqrstuvwxyz123456789')],
    ['openai_api_key',          tok('sk-', 'abcdefghijklmnopqrstuvwxyz123456')],
    ['github_fine_grained_pat', tok('github_pat', '_11ABCDEFG0123456789_abcdefghijk')],
    ['github_token',            tok('ghp', '_abcdefghijklmnopqrstuvwxyz1234567890')],
    ['github_token',            tok('gho', '_abcdefghijklmnopqrstuvwxyz1234567890')],
    ['github_token',            tok('ghs', '_abcdefghijklmnopqrstuvwxyz1234567890')],
    ['aws_access_key',          tok('AKIA', 'IOSFODNN7EXAMPLE')],
    ['aws_access_key',          tok('ASIA', 'IOSFODNN7EXAMPLE')],
    ['slack_token',             tok('xoxb', '-1234567890-1234567890-abcdef123456')],
    ['huggingface_token',       tok('hf', '_abcdefghijklmnopqrstuvwxyz123456')],
    ['gitlab_pat',              tok('glpat', '-abcdefghijklmnopqrstuvwx')],
    ['npm_token',               tok('npm', '_abcdefghijklmnopqrstuvwxyz123456')],
    ['pypi_token',              tok('pypi', '-AgEIcHlwaS5vcmcCJDEyMzQ1Njc4OTA')],
    ['notion_token',            tok('ntn', '_1234567890abcdefghijklmno')],
    ['linear_api_key',          tok('lin_api', '_abcdefghijklmnopqrstuvwxyz1234')],
    ['tavily_api_key',          tok('tvly', '-abcdefghijklmnopqrstuvwxyz1234')],
    ['perplexity_api_key',      tok('pplx', '-abcdefghijklmnopqrstuvwxyz1234')],
    ['url_credentials',         tok('postgres://', 'admin:supersecretpass@db.example.com:5432/prod')],
    ['bearer_auth',             tok('Bearer ', 'eyJhbGciOiJIUzI1NiJ9_some_bearer_token_val')],
    ['basic_auth',              tok('Basic ', 'dXNlcjpzdXBlcnNlY3JldHBhc3N3b3Jk')],
    ['jwt_token',               tok('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0.', 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U')],
  ];

  for (const [expectedType, secret] of cases) {
    it(`detects and redacts ${expectedType}`, () => {
      const text = `line1\nvalue=${secret}\nline3`;
      const hits = detectSecrets(text);
      assert.ok(hits.length >= 1, `Expected hit for ${expectedType}`);
      assert.equal(hits[0].type, expectedType);
      assert.equal(hits[0].line, 2);
      // NEVER expose the raw secret value in hit objects
      assert.equal(JSON.stringify(hits).includes(secret), false);

      const redacted = redact(text);
      assert.equal(redacted.includes(secret), false);
      assert.match(redacted, /\[REDACTED-/);
    });
  }

  it('detects and redacts multiline PEM private keys', () => {
    const pemHeader = '-----BEGIN ' + 'RSA PRIVATE KEY-----';
    const pemFooter = '-----END ' + 'RSA PRIVATE KEY-----';
    const pem = `header\n${pemHeader}\nMIIEowIBAAKCAQEAtest\n${pemFooter}\nfooter`;
    const hits = detectSecrets(pem);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].type, 'pem_private_key');
    assert.equal(hits[0].line, 2);
    const out = redact(pem);
    assert.equal(out.includes('MIIEowIBAAKCAQEAtest'), false);
    assert.ok(out.includes('[REDACTED-PEM-PRIVATE-KEY]'));
    assert.ok(out.includes('header') && out.includes('footer'));
  });
});

describe('redactValue', () => {
  it('redacts sensitive keys and secret patterns', () => {
    assert.match(redactValue('api_key', 'totally-normal-value'), /\[REDACTED-/);
    assert.match(redactValue('OPENAI_API_KEY', 'sk-proj' + '-abcdefghijklmnopqrstuvwxyz1234'), /\[REDACTED-/);
    assert.match(redactValue('Authorization', 'Bearer xyz'), /\[REDACTED-/);
    assert.match(redactValue('password', 'hunter2'), /\[REDACTED-/);
  });

  it('preserves environment variable indirection references', () => {
    assert.equal(isEnvVarRef('${OPENAI_API_KEY}'), true);
    assert.equal(isEnvVarRef('$GITHUB_TOKEN'), true);
    assert.equal(redactValue('OPENAI_API_KEY', '${OPENAI_API_KEY}'), '${OPENAI_API_KEY}');
  });

  it('preserves non-sensitive values and non-strings', () => {
    assert.equal(redactValue('name', 'my-server'), 'my-server');
    assert.equal(redactValue('command', 'npx'), 'npx');
    assert.equal(redactValue('auth_type', 'oauth-personal'), 'oauth-personal');
    assert.equal(redactValue('count', 42), 42);
    assert.equal(redactValue('flag', true), true);
  });
});

describe('redactDict', () => {
  it('redacts nested sensitive keys and inline array secrets', () => {
    const input = {
      server: {
        OPENAI_API_KEY: 'sk-proj' + '-abcdefghijklmnopqrstuvwxyz1234',
        GITHUB_TOKEN: 'github_pat' + '_11ABCDEFG0123456789_abcdefghijk',
        SAFE_REF: '${MY_SECRET}',
        command: 'npx',
      },
      tokens: ['sk-ant' + '-api03-abcdefghijklmnopqrstuvwxyz123456', 'normal'],
    };
    const result = redactDict(input);
    assert.match(result.server.OPENAI_API_KEY, /\[REDACTED-/);
    assert.match(result.server.GITHUB_TOKEN, /\[REDACTED-/);
    assert.equal(result.server.SAFE_REF, '${MY_SECRET}');
    assert.equal(result.server.command, 'npx');
    assert.match(result.tokens[0], /\[REDACTED-/);
    assert.equal(result.tokens[1], 'normal');
  });

  it('handles null, primitives, and circular references safely', () => {
    assert.equal(redactDict(null), null);
    assert.equal(redactDict(42), 42);
    const a = { name: 'cycle' };
    a.self = a;
    const out = redactDict(a);
    assert.equal(out.name, 'cycle');
    assert.equal(out.self, '[Circular]');
  });
});
