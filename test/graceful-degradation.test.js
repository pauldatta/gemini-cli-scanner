/** Tests for graceful degradation when ~/.gemini is missing, and dashboard CLI detection */
'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { computeScore, generateReport } = require('../lib/report');
const { runAdvisory } = require('../lib/advisor');
const {
  extractSummary,
  crossRefToolEcosystem,
  aggregateTeam,
  createEmptyState,
  syncFromSource,
} = require('../lib/dashboard/aggregator');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// ─── Manifest Fixtures ──────────────────────────────────────────────

const MISSING_GEMINI_MANIFEST = {
  scan_timestamp: '2026-05-08T03:00:00Z',
  gemini_dir: '/home/user/.gemini',
  scanner_version: '4.0.0',
  gemini_cli_installed: false,
  settings: { found: false },
  global_gemini_md: { found: false },
  skills: [],
  agents: [],
  extensions: { found: false, extensions: [] },
  policies: { found: false },
  claude: { found: true, skills: [{ name: 'review', source: 'claude', description: 'Reviews code changes. Use when reviewing PRs.' }] },
  conversations: { found: false },
  project_gemini_mds: [],
  antigravity: { found: false },
  continue_dev: { found: false },
  windsurf: { found: false },
  jetbrains: { found: false },
  opencode: { found: false },
  memory_tiers: null,
  skill_extraction: null,
  admin_policies: { found: false },
  repos: [],
  suggested_skills: [],
};

const INSTALLED_GEMINI_MANIFEST = {
  scan_timestamp: '2026-05-08T04:00:00Z',
  gemini_dir: '/home/user/.gemini',
  scanner_version: '4.0.0',
  gemini_cli_installed: true,
  settings: { found: true, mcp_servers: { github: {} } },
  global_gemini_md: { found: true, word_count: 200, sections: ['Rules'] },
  skills: [{ name: 'deploy', source: 'gemini', description: 'Deploys app safely. Use when shipping.' }],
  agents: [],
  extensions: { found: true, extensions: ['scanner'] },
  policies: { found: true, parsed_rules: [{ decision: 'deny', commandPrefix: 'rm -rf', modes: ['yolo'] }] },
  claude: { found: true, skills: [{ name: 'review', source: 'claude', description: 'Reviews PRs. Use when reviewing.' }] },
  conversations: { found: true, total_sessions: 10, tool_usage_top_20: { read_file: 50 } },
  project_gemini_mds: [],
  antigravity: { found: true, skills: [{ name: 'stop-slop', source: 'antigravity' }] },
  continue_dev: { found: false },
  windsurf: { found: true, skills: [] },
  jetbrains: { found: false },
  opencode: { found: false },
  memory_tiers: { summary: { tiers_in_use: 2 } },
  skill_extraction: null,
  admin_policies: { found: false },
  repos: [],
  suggested_skills: [],
};

// ─── computeScore & runAdvisory with missing Gemini CLI ──────────────

describe('computeScore & runAdvisory with missing Gemini CLI', () => {
  it('returns valid 0-100 score for missing-gemini manifest', () => {
    const score = computeScore(MISSING_GEMINI_MANIFEST);
    assert.equal(typeof score.score, 'number');
    assert.equal(score.total, score.score);
    assert.equal(score.max, 100);
    assert.ok(score.score >= 0);
  });

  it('still awards skill_workflow credit for Claude Code skills when Gemini CLI missing', () => {
    const score = computeScore(MISSING_GEMINI_MANIFEST);
    assert.ok(score.breakdown.skill_workflow.earned > 0);
  });

  it('does not spam Gemini-CLI-only advisory findings when Gemini CLI is not installed', () => {
    const adv = runAdvisory(MISSING_GEMINI_MANIFEST);
    assert.ok(!adv.recommendations.some(r => r.rule_id === 'GCS-POL-001'));
    assert.ok(!adv.recommendations.some(r => r.rule_id === 'GCS-MEM-001'));
    assert.ok(!adv.recommendations.some(r => r.rule_id === 'GCS-OPS-004'));
  });
});

// ─── generateReport with missing Gemini CLI ──────────────────────────

describe('generateReport with missing Gemini CLI', () => {
  it('includes warning banner when gemini_cli_installed is false', () => {
    const m = { ...MISSING_GEMINI_MANIFEST, sophistication_score: computeScore(MISSING_GEMINI_MANIFEST) };
    const report = generateReport(m);
    assert.ok(report.includes('Gemini CLI is not installed'));
    assert.ok(report.includes('google-gemini/gemini-cli'));
    assert.ok(report.includes('partial results'));
  });

  it('does not include banner when gemini_cli_installed is true', () => {
    const m = { ...INSTALLED_GEMINI_MANIFEST, sophistication_score: computeScore(INSTALLED_GEMINI_MANIFEST) };
    const report = generateReport(m);
    assert.ok(!report.includes('Gemini CLI is not installed'));
  });

  it('shows ❌ in ecosystem table when Gemini CLI missing and ✅ when installed', () => {
    const reportMissing = generateReport({ ...MISSING_GEMINI_MANIFEST, sophistication_score: computeScore(MISSING_GEMINI_MANIFEST) });
    assert.ok(reportMissing.includes('❌ Not installed'));

    const reportInstalled = generateReport({ ...INSTALLED_GEMINI_MANIFEST, sophistication_score: computeScore(INSTALLED_GEMINI_MANIFEST) });
    assert.ok(reportInstalled.includes('✅ Installed'));
    assert.ok(!reportInstalled.includes('❌ Not installed'));
  });
});

// ─── extractSummary & crossRefToolEcosystem ──────────────────────────

describe('extractSummary & crossRefToolEcosystem', () => {
  it('detects installed tools and excludes Gemini CLI when missing', () => {
    const sInstalled = extractSummary(INSTALLED_GEMINI_MANIFEST, 'alice-2026-05-08.json');
    assert.equal(sInstalled.gemini_cli_installed, true);
    assert.ok(sInstalled.detected_tools.includes('Gemini CLI'));
    assert.ok(sInstalled.detected_tools.includes('Antigravity Desktop'));
    assert.ok(sInstalled.detected_tools.includes('Windsurf'));

    const sMissing = extractSummary(MISSING_GEMINI_MANIFEST, 'bob-2026-05-08.json');
    assert.equal(sMissing.gemini_cli_installed, false);
    assert.ok(!sMissing.detected_tools.includes('Gemini CLI'));
    assert.ok(sMissing.detected_tools.includes('Claude Code'));
  });

  it('aggregates tools across reporters and team manifests', () => {
    const scans = [
      { label: 'alice', scan: { detected_tools: ['Gemini CLI', 'Claude Code', 'Windsurf'] } },
      { label: 'bob', scan: { detected_tools: ['Gemini CLI', 'Claude Code'] } },
      { label: 'carol', scan: { detected_tools: ['Claude Code', 'OpenCode'] } },
    ];
    const result = crossRefToolEcosystem(scans);
    assert.equal(result.find(t => t.name === 'Claude Code').count, 3);
    assert.equal(result.find(t => t.name === 'Gemini CLI').count, 2);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'graceful-test-'));
    try {
      const m1 = { ...INSTALLED_GEMINI_MANIFEST, sophistication_score: computeScore(INSTALLED_GEMINI_MANIFEST) };
      const m2 = { ...MISSING_GEMINI_MANIFEST, sophistication_score: computeScore(MISSING_GEMINI_MANIFEST) };
      fs.writeFileSync(path.join(tmpDir, 'alice.json'), JSON.stringify(m1));
      fs.writeFileSync(path.join(tmpDir, 'bob.json'), JSON.stringify(m2));
      const state = syncFromSource(tmpDir, createEmptyState(tmpDir));
      const dashboard = aggregateTeam(state);
      const claude = dashboard.tool_ecosystem.find(t => t.name === 'Claude Code');
      assert.ok(claude);
      assert.equal(claude.count, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
