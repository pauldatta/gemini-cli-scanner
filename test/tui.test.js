'use strict';
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const origEnv = { ...process.env };
const TUI_PATH = path.join(__dirname, '..', 'tui.js');

const {
  getAuthStatus,
  getAuthTag,
  hasAICredentials,
  C,
  DEFAULT_OUT,
  PKG_VERSION,
  promptRepos,
  promptChatDays,
  parseRepoPaths,
  resolveCliRoute,
  parseDashboardArgs,
  wrapAnsiLines,
  stripAnsi,
  buildScoreLines,
} = require('../tui');

function mockRL(answer) {
  return {
    question: (_prompt, cb) => { cb(answer); },
  };
}

describe('hasAICredentials', () => {
  beforeEach(() => {
    delete process.env.GOOGLE_CLOUD_PROJECT;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
  });
  afterEach(() => {
    delete process.env.GOOGLE_CLOUD_PROJECT;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    if (origEnv.GOOGLE_CLOUD_PROJECT) process.env.GOOGLE_CLOUD_PROJECT = origEnv.GOOGLE_CLOUD_PROJECT;
    if (origEnv.GOOGLE_API_KEY) process.env.GOOGLE_API_KEY = origEnv.GOOGLE_API_KEY;
    if (origEnv.GEMINI_API_KEY) process.env.GEMINI_API_KEY = origEnv.GEMINI_API_KEY;
  });

  it('returns false when no env vars set', () => {
    assert.equal(hasAICredentials(), false);
  });

  it('returns true when GOOGLE_API_KEY is set', () => {
    process.env.GOOGLE_API_KEY = 'AIzaSyTest1234567890123456789012345678';
    assert.equal(hasAICredentials(), true);
  });

  it('returns true when GEMINI_API_KEY is set', () => {
    process.env.GEMINI_API_KEY = 'AIzaSyGeminiKey12345678901234567890';
    assert.equal(hasAICredentials(), true);
  });

  it('returns true when GOOGLE_CLOUD_PROJECT is set', () => {
    process.env.GOOGLE_CLOUD_PROJECT = 'my-test-project';
    assert.equal(hasAICredentials(), true);
  });

  it('returns true when both are set', () => {
    process.env.GOOGLE_API_KEY = 'AIzaSyTest1234567890123456789012345678';
    process.env.GOOGLE_CLOUD_PROJECT = 'my-test-project';
    assert.equal(hasAICredentials(), true);
  });
});

describe('getAuthStatus & getAuthTag', () => {
  beforeEach(() => {
    delete process.env.GOOGLE_CLOUD_PROJECT;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
  });
  afterEach(() => {
    delete process.env.GOOGLE_CLOUD_PROJECT;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    if (origEnv.GOOGLE_CLOUD_PROJECT) process.env.GOOGLE_CLOUD_PROJECT = origEnv.GOOGLE_CLOUD_PROJECT;
    if (origEnv.GOOGLE_API_KEY) process.env.GOOGLE_API_KEY = origEnv.GOOGLE_API_KEY;
    if (origEnv.GEMINI_API_KEY) process.env.GEMINI_API_KEY = origEnv.GEMINI_API_KEY;
  });

  it('shows warning when no credentials', () => {
    const status = getAuthStatus();
    assert.ok(status.includes('No AI credentials'));
    assert.ok(stripAnsi(getAuthTag()).includes('[none]'));
  });

  it('shows Vertex AI status with project name', () => {
    process.env.GOOGLE_CLOUD_PROJECT = 'gpu-launchpad-playground';
    const status = getAuthStatus();
    assert.ok(status.includes('Vertex AI'));
    assert.ok(status.includes('gpu-launchpad-playground'));
  });

  it('shows API Key status when GOOGLE_API_KEY is set', () => {
    process.env.GOOGLE_API_KEY = 'AIzaSyTest1234567890123456789012345678';
    const status = getAuthStatus();
    assert.ok(status.includes('API Key'));
    assert.ok(status.includes('configured'));
  });

  it('shows API Key status when only GEMINI_API_KEY is set', () => {
    process.env.GEMINI_API_KEY = 'AIzaSyGeminiKey12345678901234567890';
    const status = getAuthStatus();
    assert.ok(status.includes('API Key'));
    assert.ok(status.includes('GEMINI_API_KEY'));
    assert.ok(stripAnsi(getAuthTag()).includes('[API Key]'));
  });

  it('prefers Vertex AI over API Key when both set', () => {
    process.env.GOOGLE_CLOUD_PROJECT = 'my-project';
    process.env.GOOGLE_API_KEY = 'AIzaSyTest1234567890123456789012345678';
    const status = getAuthStatus();
    assert.ok(status.includes('Vertex AI'));
    assert.ok(stripAnsi(getAuthTag()).includes('[Vertex AI + API Key]'));
  });
});

describe('TUI constants', () => {
  it('DEFAULT_OUT is scan-results', () => {
    assert.equal(DEFAULT_OUT, './scan-results');
  });

  it('PKG_VERSION matches package.json', () => {
    const pkg = require('../package.json');
    assert.equal(PKG_VERSION, pkg.version);
  });

  it('color codes are ANSI escape sequences', () => {
    assert.ok(C.reset.startsWith('\x1b['));
    assert.ok(C.cyan.startsWith('\x1b['));
    assert.ok(C.green.startsWith('\x1b['));
    assert.ok(C.bold.startsWith('\x1b['));
  });

  it('exports all required color codes', () => {
    const required = ['reset', 'bold', 'dim', 'cyan', 'green', 'yellow', 'magenta', 'red', 'white'];
    for (const key of required) {
      assert.ok(C[key], `color ${key} should be defined`);
    }
  });
});

describe('CLI routing (resolveCliRoute & parseDashboardArgs)', () => {
  it('routes interactive TTY with no args to tui', () => {
    const r = resolveCliRoute([], true);
    assert.equal(r.mode, 'tui');
  });

  it('routes non-TTY with no args directly to scanner', () => {
    const r = resolveCliRoute([], false);
    assert.equal(r.mode, 'scanner');
    assert.deepEqual(r.args, []);
  });

  it('routes --version and -v to version mode', () => {
    assert.equal(resolveCliRoute(['--version'], true).mode, 'version');
    assert.equal(resolveCliRoute(['-v'], false).mode, 'version');
  });

  it('routes --help and -h to help mode', () => {
    assert.equal(resolveCliRoute(['--help'], true).mode, 'help');
    assert.equal(resolveCliRoute(['-h'], false).mode, 'help');
  });

  it('routes headless flags directly to scanner even on TTY', () => {
    const r = resolveCliRoute(['--skip-suggestions', '--repos', '~/Code'], true);
    assert.equal(r.mode, 'scanner');
    assert.deepEqual(r.args, ['--skip-suggestions', '--repos', '~/Code']);
  });

  it('routes scan, doctor, and diff subcommands to scanner', () => {
    const rScan = resolveCliRoute(['scan', '--json-only'], true);
    assert.equal(rScan.mode, 'scanner');
    assert.deepEqual(rScan.args, ['--json-only']);

    const rDoc = resolveCliRoute(['doctor', '--apply'], true);
    assert.equal(rDoc.mode, 'scanner');
    assert.deepEqual(rDoc.args, ['doctor', '--apply']);

    const rDiff = resolveCliRoute(['diff', 'a.json', 'b.json'], true);
    assert.equal(rDiff.mode, 'scanner');
    assert.deepEqual(rDiff.args, ['diff', 'a.json', 'b.json']);
  });

  it('routes dashboard subcommand and parses --source, --port, --host, --no-open', () => {
    const r = resolveCliRoute(
      ['dashboard', '--source', './reports', '--port', '4000', '--host', '127.0.0.1', '--no-open'],
      true
    );
    assert.equal(r.mode, 'dashboard');
    assert.equal(r.sourceDir, './reports');
    assert.equal(r.port, 4000);
    assert.equal(r.host, '127.0.0.1');
    assert.equal(r.noOpen, true);
  });

  it('parses equals-style dashboard flags and rejects invalid port', () => {
    const ok = parseDashboardArgs(['--source=/tmp/r', '--port=0', '--host=localhost']);
    assert.equal(ok.sourceDir, '/tmp/r');
    assert.equal(ok.port, 0);
    assert.equal(ok.host, 'localhost');

    const bad = parseDashboardArgs(['--port', 'not-a-number']);
    assert.ok(Number.isNaN(bad.port));
  });

  it('subprocess `node tui.js --version` exits 0 with package version', () => {
    const out = execFileSync(process.execPath, [TUI_PATH, '--version'], { encoding: 'utf8' });
    assert.ok(out.includes(`gemini-cli-scanner v${PKG_VERSION}`));
  });

  it('subprocess `node tui.js --help` exits 0 with usage', () => {
    const out = execFileSync(process.execPath, [TUI_PATH, '--help'], { encoding: 'utf8' });
    assert.ok(out.includes('Usage:'));
    assert.ok(out.includes('dashboard'));
    assert.ok(out.includes('--no-open'));
  });
});

describe('wrapAnsiLines', () => {
  it('wraps long ANSI-colored lines within max columns while preserving codes', () => {
    const line = `${C.cyan}${'a'.repeat(50)}${C.reset}`;
    const wrapped = wrapAnsiLines([line], 25);
    assert.ok(wrapped.length >= 2);
    for (const row of wrapped) {
      assert.ok(stripAnsi(row).length <= 25, `row exceeded 25 cols: ${stripAnsi(row).length}`);
    }
    assert.ok(wrapped[1].includes(C.cyan), 'wrapped continuation should preserve active ANSI color');
  });

  it('leaves short lines untouched', () => {
    const wrapped = wrapAnsiLines(['hello world'], 80);
    assert.deepEqual(wrapped, ['hello world']);
  });
});

describe('buildScoreLines (v4 0-100 & v3 0-67 + severity filter)', () => {
  it('renders v4 6-dimension rubric, top lift actions, security panel, and filters by severity', () => {
    const v4Manifest = {
      sophistication_score: {
        score: 82,
        max: 100,
        percentage: 82,
        version: '4.0',
        breakdown: {
          security_policy: { earned: 20, max: 25, label: 'Security & Policy', detail: 'ok' },
          mcp_governance: { earned: 12, max: 15, label: 'MCP Governance', detail: 'ok' },
        },
        top_lift_actions: [
          { title: 'Pin npx MCP packages', rule_id: 'GCS-MCP-002', potential_points: 5, category: 'mcp_governance' },
        ],
      },
      mcp_inventory: [
        { name: 'github', pinned: false, has_hardcoded_secret: true, path_valid: true },
      ],
      settings: {
        security_flags: { sandbox_enabled: true },
        hooks_summary: { hook_count: 2 },
      },
      advisory: {
        maturity: { label: 'Advanced', emoji: '🔵' },
        summary: { critical: 1, warnings: 1, info: 1, total: 3 },
        recommendations: [
          { rule_id: 'GCS-SEC-001', category: 'security_hygiene', severity: 'critical', title: 'Hardcoded secret', remediation: 'Use ${TOKEN}' },
          { rule_id: 'GCS-MEM-001', category: 'memory_architecture', severity: 'warning', title: 'Memory bloat' },
          { rule_id: 'GCS-OPS-001', category: 'ops_readiness', severity: 'info', title: 'Minor tip' },
        ],
      },
    };

    const allOut = stripAnsi(buildScoreLines(v4Manifest, 'all').join('\n'));
    assert.ok(allOut.includes('82/100'));
    assert.ok(allOut.includes('Security & Policy'));
    assert.ok(allOut.includes('Pin npx MCP packages'));
    assert.ok(allOut.includes('1 detected'));
    assert.ok(allOut.includes('Hardcoded secret'));
    assert.ok(allOut.includes('Memory bloat'));
    assert.ok(allOut.includes('Minor tip'));

    const critOnly = stripAnsi(buildScoreLines(v4Manifest, 'critical').join('\n'));
    assert.ok(critOnly.includes('Hardcoded secret'));
    assert.ok(!critOnly.includes('Memory bloat'));
    assert.ok(!critOnly.includes('Minor tip'));

    const warnPlus = stripAnsi(buildScoreLines(v4Manifest, 'warning').join('\n'));
    assert.ok(warnPlus.includes('Hardcoded secret'));
    assert.ok(warnPlus.includes('Memory bloat'));
    assert.ok(!warnPlus.includes('Minor tip'));
  });

  it('deduplicates MCP secrets across mcp_inventory and security_findings, and shows disabled hooks', () => {
    const m = {
      sophistication_score: { score: 50, max: 100, percentage: 50, version: '4.0', breakdown: {} },
      mcp_inventory: [
        { name: 'github', pinned: true, has_hardcoded_secret: true, path_valid: true },
      ],
      security_findings: [
        { rule_id: 'GCS-SEC-001', severity: 'critical', category: 'security_hygiene', secret_type: 'github_pat' },
      ],
      settings: {
        security_flags: { sandbox_enabled: false },
        hooks_summary: { hook_count: 3, disabled: true, enabled: false },
      },
      advisory: { maturity: { label: 'Intermediate', emoji: '🟡' }, recommendations: [] },
    };
    const out = stripAnsi(buildScoreLines(m, 'all').join('\n'));
    assert.ok(out.includes('1 detected'), `should deduplicate to 1 secret, got:\n${out}`);
    assert.ok(!out.includes('2 detected'), 'must not double-count MCP secret');
    assert.ok(out.includes('disabled (3)'), `should show disabled hooks status, got:\n${out}`);
  });

  it('gracefully renders legacy v3 0-67 manifest and zero score.max guard', () => {
    const v3 = {
      sophistication_score: { total: 45, max: 67, breakdown: { mcp_servers: 15, skills: 9 } },
      advisory: { maturity: { label: 'Intermediate', emoji: '🟡' }, recommendations: [] },
    };
    const out = stripAnsi(buildScoreLines(v3, 'all').join('\n'));
    assert.ok(out.includes('45/67'));
    assert.ok(out.includes('Legacy v3 breakdown'));
    assert.ok(!out.includes('NaN'));

    const zeroMax = { sophistication_score: { total: 0, max: 0, breakdown: {} }, advisory: {} };
    const zeroOut = stripAnsi(buildScoreLines(zeroMax, 'all').join('\n'));
    assert.ok(!zeroOut.includes('NaN'));
  });
});

describe('promptRepos & parseRepoPaths', () => {
  it('returns BACK when user types "b"', async () => {
    assert.equal(await promptRepos(mockRL('b')), 'BACK');
  });

  it('returns BACK when user types "back"', async () => {
    assert.equal(await promptRepos(mockRL('back')), 'BACK');
  });

  it('returns BACK case-insensitively', async () => {
    assert.equal(await promptRepos(mockRL('BACK')), 'BACK');
  });

  it('returns empty array when user types "n"', async () => {
    assert.deepEqual(await promptRepos(mockRL('n')), []);
  });

  it('returns empty array when user types "no"', async () => {
    assert.deepEqual(await promptRepos(mockRL('no')), []);
  });

  it('returns empty array on empty input', async () => {
    assert.deepEqual(await promptRepos(mockRL('')), []);
  });

  it('returns single path', async () => {
    assert.deepEqual(await promptRepos(mockRL('~/Code')), ['~/Code']);
  });

  it('splits space-separated paths', async () => {
    assert.deepEqual(await promptRepos(mockRL('~/proj-a ~/proj-b')), ['~/proj-a', '~/proj-b']);
  });

  it('splits comma-separated paths', async () => {
    assert.deepEqual(await promptRepos(mockRL('~/proj-a,~/proj-b')), ['~/proj-a', '~/proj-b']);
  });

  it('splits mixed comma+space paths', async () => {
    assert.deepEqual(await promptRepos(mockRL('~/a, ~/b ~/c')), ['~/a', '~/b', '~/c']);
  });

  it('trims leading/trailing whitespace', async () => {
    assert.deepEqual(await promptRepos(mockRL('  ~/Code  ')), ['~/Code']);
  });

  it('filters out empty segments from multiple commas', async () => {
    assert.deepEqual(await promptRepos(mockRL('~/a,,~/b')), ['~/a', '~/b']);
  });

  it('preserves spaces inside quoted repo paths', () => {
    assert.deepEqual(
      parseRepoPaths('"/Users/me/My Projects" \'~/Work Repo\', ~/plain'),
      ['/Users/me/My Projects', '~/Work Repo', '~/plain']
    );
  });
});

describe('promptChatDays', () => {
  it('returns BACK when user types "b"', async () => {
    assert.equal(await promptChatDays(mockRL('b')), 'BACK');
  });

  it('returns BACK when user types "back"', async () => {
    assert.equal(await promptChatDays(mockRL('back')), 'BACK');
  });

  it('returns null on empty input (all history)', async () => {
    assert.equal(await promptChatDays(mockRL('')), null);
  });

  it('returns parsed integer for valid number', async () => {
    assert.equal(await promptChatDays(mockRL('30')), 30);
  });

  it('returns parsed integer for single digit', async () => {
    assert.equal(await promptChatDays(mockRL('7')), 7);
  });

  it('returns null for non-numeric or non-positive input', async () => {
    assert.equal(await promptChatDays(mockRL('abc')), null);
    assert.equal(await promptChatDays(mockRL('-5')), null);
    assert.equal(await promptChatDays(mockRL('0')), null);
  });
});
