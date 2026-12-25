/** Tests for SARIF 2.1.0 and Standalone Secure HTML Reporters (v4.0) */
'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { generateSarif, normalizeArtifactUri, SARIF_SCHEMA } = require('../lib/reporters/sarif');
const { generateHtmlReport, escHtml, safeUrl } = require('../lib/reporters/html');
const { runAdvisory } = require('../lib/advisor');
const { computeScore } = require('../lib/scoring');

function buildRichManifest() {
  const m = {
    scan_timestamp: '2026-06-15T10:00:00Z',
    scanner_version: '4.0.0',
    gemini_cli_installed: true,
    settings: {
      found: true,
      mcp_servers: { github: { command: 'npx' } },
      security_flags: { yolo_mode: true, auto_accept: false, has_mcp_allowlist: false },
    },
    mcp_inventory: [
      {
        name: 'github',
        tool: 'gemini',
        scope: 'global',
        transport: 'stdio',
        command: 'npx',
        pinned: false,
        unpinned_reason: 'npx -y without version',
        has_hardcoded_secret: true,
        secret_fields: [{ field: 'env.TOKEN', secret_type: 'github_pat' }],
        path_valid: true,
      },
    ],
    global_gemini_md: { found: true, word_count: 150, sections: ['Coding Style', 'Testing'] },
    instruction_files: [
      {
        kind: 'GEMINI.md',
        scope: 'global',
        tool: 'gemini',
        rel_path: '~/.gemini/GEMINI.md',
        word_count: 150,
        est_tokens: 200,
        broken_refs: ['docs/old.md'],
        secret_hits: [],
      },
    ],
    policies: { found: false },
    skills: [{ name: 'deploy', has_skill_md: true, description: 'Deploys service. Use when shipping.' }],
    suggested_skills: [{
      name: 'node-test-and-lint',
      source: 'deterministic',
      evidence_strength: 'deterministic',
      description: 'Runs Node.js tests cleanly. Use when editing JS/TS.',
      rationale: 'Detected node stack without a matching skill.',
      install_path: '~/.gemini/skills/node-test-and-lint/SKILL.md',
      skill_template: '---\nname: node-test-and-lint\n---\n# Steps\n1. Run tests',
    }],
    repos: [],
    diff: {
      baseline_timestamp: '2026-06-01T00:00:00Z',
      current_timestamp: '2026-06-15T10:00:00Z',
      score_before: 35,
      score_after: 42,
      score_delta: 7,
      tier_before: 'Getting Started',
      tier_after: 'Getting Started',
      findings_resolved: [{ rule_id: 'GCS-OPS-008' }],
      findings_new: [],
    },
  };
  m.advisory = runAdvisory(m);
  m.sophistication_score = computeScore(m, m.advisory);
  m.advisory.maturity = runAdvisory(m).maturity;
  return m;
}

// ─── SARIF 2.1.0 Reporter ────────────────────────────────────────────

describe('lib/reporters/sarif.js', () => {
  it('generates valid SARIF 2.1.0 schema with deduplicated rules and mapped levels', () => {
    const m = buildRichManifest();
    const sarif = generateSarif(m);
    assert.equal(sarif.$schema, SARIF_SCHEMA);
    assert.equal(sarif.version, '2.1.0');
    assert.equal(sarif.runs.length, 1);

    const run = sarif.runs[0];
    assert.equal(run.tool.driver.name, 'gemini-cli-scanner');
    assert.equal(run.tool.driver.version, '4.0.0');
    assert.ok(Array.isArray(run.tool.driver.rules) && run.tool.driver.rules.length > 0);
    assert.ok(Array.isArray(run.results) && run.results.length > 0);

    // Every result ruleId must exist in driver.rules
    const ruleIds = new Set(run.tool.driver.rules.map(r => r.id));
    for (const res of run.results) {
      assert.ok(ruleIds.has(res.ruleId), `Unknown ruleId in results: ${res.ruleId}`);
      assert.ok(['error', 'warning', 'note'].includes(res.level));
      assert.ok(res.locations[0].physicalLocation.artifactLocation.uri);
    }

    // Critical finding maps to 'error'
    assert.ok(run.results.some(r => r.ruleId === 'GCS-SEC-001' && r.level === 'error'));
    assert.ok(run.results.some(r => r.ruleId === 'GCS-POL-002' && r.level === 'error'));
    assert.ok(run.results.some(r => r.ruleId === 'GCS-MEM-006' && r.level === 'warning'));
  });

  it('normalizes artifact URIs and message text to avoid leaking local home usernames (incl. /usr/local/google/home and custom home_dir)', () => {
    assert.equal(normalizeArtifactUri('/Users/alice/.gemini/settings.json'), '.gemini/settings.json');
    assert.equal(normalizeArtifactUri('/home/bob/.gemini/GEMINI.md'), '.gemini/GEMINI.md');
    assert.equal(normalizeArtifactUri('/usr/local/google/home/carol/.gemini/settings.json'), '.gemini/settings.json');
    assert.equal(normalizeArtifactUri('C:\\Users\\dave\\.gemini\\settings.json'), '.gemini/settings.json');
    assert.equal(normalizeArtifactUri('/tmp/custom-home/.gemini/settings.json', '/tmp/custom-home'), '.gemini/settings.json');
    assert.equal(normalizeArtifactUri('~/.gemini/policies/safety.toml'), '.gemini/policies/safety.toml');

    const m = buildRichManifest();
    m.home_dir = '/tmp/gcs-custom-user';
    m.security_findings = [
      { rule_id: 'GCS-SEC-001', severity: 'critical', server: 'github', detail: 'Dup raw finding for /tmp/gcs-custom-user/.gemini/settings.json' },
    ];
    m.advisory.recommendations.push({
      rule_id: 'GCS-SEC-006',
      category: 'security_hygiene',
      severity: 'warning',
      title: 'Path leak check',
      detail: 'Found issue in /usr/local/google/home/secretuser/.gemini/config.json and /tmp/gcs-custom-user/repo/GEMINI.md',
      target_path: '/tmp/gcs-custom-user/.gemini/config.json',
      remediation: 'Fix /usr/local/google/home/secretuser/.gemini/config.json',
    });
    const sarif = generateSarif(m);
    const serialized = JSON.stringify(sarif);
    assert.ok(!serialized.includes('secretuser'), 'SARIF must not leak /usr/local/google/home username');
    assert.ok(!serialized.includes('/tmp/gcs-custom-user'), 'SARIF must not leak custom home_dir');
    // Must NOT duplicate GCS-SEC-001 when advisory is already present
    assert.equal(sarif.runs[0].results.filter(r => r.ruleId === 'GCS-SEC-001').length, 1);
  });

  it('handles empty manifest cleanly', () => {
    const sarif = generateSarif({});
    assert.equal(sarif.version, '2.1.0');
    assert.deepEqual(sarif.runs[0].results, []);
    assert.deepEqual(sarif.runs[0].tool.driver.rules, []);
  });
});

// ─── Standalone Secure HTML Reporter ─────────────────────────────────

describe('lib/reporters/html.js', () => {
  it('generates self-contained strict-CSP HTML with inline SVG gauge & bars and zero external CDNs', () => {
    const m = buildRichManifest();
    const html = generateHtmlReport(m);

    assert.ok(html.startsWith('<!DOCTYPE html>'));
    assert.ok(html.includes('http-equiv="Content-Security-Policy"'));
    // Strict CSP: nonce-based, zero unsafe-inline / unsafe-eval / CDNs
    assert.ok(!html.includes("'unsafe-inline'"), 'CSP must NOT allow unsafe-inline');
    assert.ok(!html.includes("'unsafe-eval'"), 'CSP must NOT allow unsafe-eval');
    assert.ok(!html.includes('fonts.googleapis.com'), 'Must NOT load external fonts');
    assert.ok(!html.includes('cdn.'), 'Must NOT reference external CDNs');
    // Zero unsafe DOM sinks or inline handlers/styles
    assert.ok(!/\bonclick\s*=/i.test(html), 'Must NOT contain inline onclick handlers');
    assert.ok(!/\sstyle="/i.test(html), 'Must NOT contain inline style attributes under strict CSP');
    assert.ok(!html.includes('innerHTML'), 'Must NOT use innerHTML');
    assert.ok(!html.includes('outerHTML'), 'Must NOT use outerHTML');
    assert.ok(!html.includes('document.write'), 'Must NOT use document.write');
    assert.ok(!html.includes('insertAdjacentHTML'), 'Must NOT use insertAdjacentHTML');

    // Visual components
    assert.ok(html.includes('<svg class="gauge-svg"'));
    assert.ok(html.includes('<svg class="bars-svg"'));
    assert.ok(html.includes('Scan Diff (vs Baseline)'));
    assert.ok(html.includes('Suggested Skills (1)'));
    assert.ok(html.includes('Offline deterministic'));
    assert.ok(html.includes('node-test-and-lint'));
    assert.ok(html.includes('id="theme-toggle"'));
    assert.ok(html.includes('id="finding-search"'));
  });

  it('escapes all adversarial XSS payloads across findings, MCP names, instruction files, and URLs', () => {
    const xssPayload = '"><script>alert(1)</script><img src=x onerror=alert(2)>';
    const m = {
      scan_timestamp: xssPayload,
      scanner_version: xssPayload,
      mcp_inventory: [{ name: xssPayload, tool: xssPayload, scope: 'global', command: xssPayload, pinned: false, has_hardcoded_secret: false }],
      instruction_files: [{ kind: xssPayload, scope: 'repo', tool: 'gemini', rel_path: xssPayload, word_count: 10, est_tokens: 15, broken_refs: [xssPayload] }],
      suggested_skills: [{
        name: xssPayload,
        source: 'deterministic',
        evidence_strength: 'deterministic',
        description: xssPayload,
        rationale: xssPayload,
        install_path: xssPayload,
        skill_template: xssPayload,
      }],
      advisory: {
        maturity: { label: xssPayload, capped: true, cap_reason: xssPayload },
        summary: { critical: 1, warnings: 0, info: 0, total: 1 },
        recommendations: [{
          rule_id: xssPayload,
          category: 'security_hygiene',
          severity: 'critical',
          title: xssPayload,
          detail: xssPayload,
          target_path: xssPayload,
          remediation: xssPayload,
          doc_url: 'javascript:alert(3)',
          impact_points: 5,
        }],
      },
      sophistication_score: {
        score: 50,
        max: 100,
        breakdown: { sec: { earned: 10, max: 25, label: xssPayload } },
        top_lift_actions: [{ title: xssPayload, rule_id: xssPayload, potential_points: 5 }],
      },
    };

    const html = generateHtmlReport(m);
    assert.ok(!html.includes('<script>alert(1)</script>'), 'Raw <script> tag must be escaped');
    assert.ok(!html.includes('<img src=x'), 'Raw <img> tag must be escaped');
    assert.ok(!/<img\b[^>]*onerror=/i.test(html), 'Raw event handler attribute must be escaped');
    assert.ok(!html.includes('href="javascript:'), 'javascript: URLs must be rejected');
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(html.includes('&lt;img src=x onerror=alert(2)&gt;'));
  });

  it('escHtml and safeUrl helpers behave strictly', () => {
    assert.equal(escHtml(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
    assert.equal(safeUrl('https://github.com/google-gemini/gemini-cli'), 'https://github.com/google-gemini/gemini-cli');
    assert.equal(safeUrl('javascript:alert(1)'), null);
    assert.equal(safeUrl('data:text/html,<script>'), null);
  });
});
