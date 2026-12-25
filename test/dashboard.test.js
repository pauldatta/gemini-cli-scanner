'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const {
  extractSummary,
  parseReporterLabel,
  syncFromSource,
  createEmptyState,
  validateState,
  normalizeScore,
  aggregateTeam,
  crossRefSkills,
  crossRefMcpServers,
  crossRefToolEcosystem,
  aggregatePolicyCompliance,
  aggregateToolChains,
  proposeStandardization,
  buildScorecards,
  computeTeamTrends,
  buildAdoptionMatrix,
  aggregateTopFindings,
  aggregateSecurityHygiene,
  assembleToolkit,
} = require('../lib/dashboard/aggregator');

// ─── Test Fixtures ───────────────────────────────────────────────────

function makeMockManifest(overrides = {}) {
  return {
    scanner_version: '4.0.0',
    scan_timestamp: '2026-05-04T03:17:56Z',
    sophistication_score: { score: 82, max: 100, percentage: 82, version: '4.0' },
    advisory: {
      maturity: { label: 'Advanced', emoji: '🔵', score: 82, max: 100 },
      summary: { critical: 0, warnings: 2, info: 10, total: 12 },
      recommendations: [
        { rule_id: 'GCS-MCP-001', category: 'mcp_governance', severity: 'warning', title: 'No MCP allowlist configured' },
      ],
    },
    settings: {
      found: true,
      mcp_servers: { github: {}, 'brave-search': {} },
      security_flags: { yolo_mode: false, sandbox_enabled: true, has_mcp_allowlist: true },
      hooks_summary: { total_events: 1, events: ['BeforeTool'], hook_count: 1 },
      mcp_governance: { allowed: ['github'], excluded: [], has_allowlist: true },
    },
    skills: [
      { name: 'deploy-workflow', source: 'global', origin: 'auto-extracted' },
      { name: 'code-review', source: 'global', origin: 'user-created' },
    ],
    policies: {
      parsed_rules: [
        { decision: 'deny', commandPrefix: 'rm -rf', modes: ['yolo'] },
      ],
    },
    conversations: {
      tool_chains: [
        { chain: ['read_file', 'edit_file', 'run_shell'] },
        { chain: ['run_shell', 'read_file', 'run_shell'] },
      ],
    },
    repos: [{ path: '/a' }, { path: '/b' }],
    memory_tiers: { summary: { tiers_in_use: 2 } },
    ...overrides,
  };
}

function makeLegacyV3Manifest(overrides = {}) {
  return {
    scanner_version: '3.5.0',
    scan_timestamp: '2026-05-04T03:17:56Z',
    sophistication_score: { total: 52, max: 67 },
    advisory: {
      maturity: { label: 'Advanced', emoji: '🔵', score: 52, max: 67 },
      summary: { critical: 0, warning: 2, info: 10, total: 12 },
    },
    settings: { found: true, mcp_servers: { github: {}, 'brave-search': {} } },
    _raw_settings: { security: { disableYoloMode: true } },
    skills: [
      { name: 'deploy-workflow', source: 'global', origin: 'auto-extracted' },
      { name: 'code-review', source: 'global', origin: 'user-created' },
    ],
    policies: {
      parsed_rules: [
        { decision: 'deny', commandPrefix: 'rm -rf', modes: ['yolo'] },
      ],
    },
    conversations: {
      tool_chains: [
        { chain: ['read_file', 'edit_file', 'run_shell'] },
      ],
    },
    repos: [{ path: '/a' }, { path: '/b' }],
    memory_tiers: { summary: { tiers_in_use: 2 } },
    ...overrides,
  };
}

// ─── parseReporterLabel ──────────────────────────────────────────────

describe('parseReporterLabel', () => {
  it('strips trailing date', () => {
    assert.equal(parseReporterLabel('paul-datta-2026-05-04.json'), 'paul-datta');
  });
  it('handles no date', () => {
    assert.equal(parseReporterLabel('alice.json'), 'alice');
  });
  it('handles date-only filename', () => {
    assert.equal(parseReporterLabel('2026-05-04.json'), '2026-05-04');
  });
  it('handles compact date', () => {
    assert.equal(parseReporterLabel('bob-20260504.json'), 'bob');
  });
  it('strips ISO timestamp suffix', () => {
    assert.equal(parseReporterLabel('alice-2026-05-04T12-30-00Z.json'), 'alice');
  });
});

// ─── normalizeScore ──────────────────────────────────────────────────

describe('normalizeScore', () => {
  it('normalizes v4 /100 scores', () => {
    const s = normalizeScore({ score: 85, max: 100, percentage: 85, version: '4.0' });
    assert.equal(s.total, 85);
    assert.equal(s.score, 85);
    assert.equal(s.max, 100);
    assert.equal(s.percentage, 85);
  });

  it('normalizes legacy v3 /67 scores', () => {
    const s = normalizeScore({ total: 52, max: 67 });
    assert.equal(s.total, 52);
    assert.equal(s.max, 67);
    assert.equal(s.percentage, 78);
  });
});

// ─── extractSummary ──────────────────────────────────────────────────

describe('extractSummary', () => {
  it('produces correct shape for v4 manifest', () => {
    const s = extractSummary(makeMockManifest(), 'paul-2026-05-04.json');
    assert.equal(s.reporter_label, 'paul');
    assert.equal(s.scanner_version, '4.0.0');
    assert.equal(s.score.total, 82);
    assert.equal(s.score.max, 100);
    assert.equal(s.skills_count, 2);
    assert.equal(s.mcp_count, 2);
    assert.equal(s.yolo_disabled, true);
    assert.equal(s.advisory_counts.warnings, 2);
    assert.equal(s.advisory_counts.warning, 2);
    assert.equal(s.tool_chains.length, 2);
    assert.ok(s.report_id);
  });

  it('supports legacy v3 manifests with _raw_settings and singular warning', () => {
    const s = extractSummary(makeLegacyV3Manifest(), 'legacy-2026-05-04.json');
    assert.equal(s.score.total, 52);
    assert.equal(s.score.max, 67);
    assert.equal(s.yolo_disabled, true);
    assert.equal(s.advisory_counts.warnings, 2);
    assert.equal(s.advisory_counts.warning, 2);
  });

  it('handles empty manifest gracefully', () => {
    const s = extractSummary({}, 'empty.json');
    assert.equal(s.skills_count, 0);
    assert.equal(s.mcp_count, 0);
    assert.equal(s.policy_count, 0);
  });

  it('handles privacy-mode manifest with chain_patterns fallback', () => {
    const m = makeMockManifest({
      conversations: {
        chain_patterns: { 'read→edit→shell': 3, 'grep→read→edit': 2 },
      },
    });
    const s = extractSummary(m, 'private.json');
    assert.equal(s.tool_chains.length, 5);
    assert.ok(s.tool_chains.includes('read→edit→shell'));
  });

  it('handles privacy-mode manifest (no conversations/settings/policies/advisory)', () => {
    const m = makeMockManifest();
    delete m.conversations;
    delete m.settings;
    delete m.policies;
    delete m.advisory;
    const s = extractSummary(m, 'stripped.json');
    assert.deepEqual(s.tool_chains, []);
    assert.equal(s.mcp_count, 0);
    assert.equal(s.policy_count, 0);
    assert.equal(s.policy_has_deny_rm, false);
    assert.equal(s.maturity.label, 'Unknown');
  });

  it('uses word-boundary rm check and supports TOML array commandPrefix', () => {
    const falsePos = extractSummary(makeMockManifest({
      policies: { parsed_rules: [{ decision: 'deny', commandPrefix: 'terraform apply' }] },
    }), 'tf.json');
    assert.equal(falsePos.policy_has_deny_rm, false);

    const arrRule = extractSummary(makeMockManifest({
      policies: { parsed_rules: [{ decision: 'deny', commandPrefix: ['git push --force', 'rm -rf'] }] },
    }), 'arr.json');
    assert.equal(arrRule.policy_has_deny_rm, true);
  });

  it('detects all 3 Antigravity flavors and new v4 ecosystem tools', () => {
    const m = makeMockManifest({
      antigravity: { found: true },
      antigravity_cli: { found: true },
      antigravity_ide: { found: true },
      cursor: { found: true },
      codex: { found: true },
      copilot: { found: true },
      cline_roo: { found: true },
      zed: { found: true },
      aider: { found: true },
      jetski: { found: true },
      agents_hub: { found: true },
    });
    const s = extractSummary(m, 'polyglot.json');
    for (const tool of [
      'Gemini CLI', 'Antigravity Desktop', 'Antigravity CLI', 'Antigravity IDE',
      'Cursor', 'Codex CLI', 'GitHub Copilot', 'Cline / Roo', 'Zed', 'Aider', 'Jetski', 'Agent Skills Hub',
    ]) {
      assert.ok(s.detected_tools.includes(tool), `expected ${tool} in detected_tools`);
    }
  });

  it('uses repo_count fallback when repos array is deleted', () => {
    const m = makeMockManifest();
    delete m.repos;
    m.repo_count = 5;
    const s = extractSummary(m, 'counts-only.json');
    assert.equal(s.repos_count, 5);
  });

  it('handles non-array/malformed skills without crashing', () => {
    const m = makeMockManifest({ skills: [{ source: 'global' }] });
    assert.equal(extractSummary(m, 'bad-skill.json').skills[0].name, 'unnamed');
    const m2 = makeMockManifest({ skills: 'not-an-array', policies: { parsed_rules: 'bad' } });
    assert.equal(extractSummary(m2, 'corrupt.json').skills_count, 0);
  });

  it('marks has_hooks false when hooks_summary.disabled is true', () => {
    const m = makeMockManifest({
      settings: {
        found: true,
        mcp_servers: {},
        hooks_summary: { hook_count: 2, total_events: 1, disabled: true, enabled: false },
      },
    });
    const s = extractSummary(m, 'disabled-hooks.json');
    assert.equal(s.security_hygiene.has_hooks, false);
  });
});

// ─── syncFromSource & Prototype Pollution Hardening ──────────────────

describe('syncFromSource', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reads manifests from folder', () => {
    fs.writeFileSync(path.join(tmpDir, 'paul-2026-05-04.json'), JSON.stringify(makeMockManifest()));
    const state = syncFromSource(tmpDir, createEmptyState(tmpDir));
    assert.equal(Object.keys(state.reporters).length, 1);
    assert.ok(state.reporters.paul);
    assert.equal(state.reporters.paul.scans.length, 1);
  });

  it('deduplicates by report_id', () => {
    const m = makeMockManifest();
    fs.writeFileSync(path.join(tmpDir, 'paul-a.json'), JSON.stringify(m));
    fs.writeFileSync(path.join(tmpDir, 'paul-b.json'), JSON.stringify(m));
    const state = syncFromSource(tmpDir, createEmptyState(tmpDir));
    assert.equal(state.known_report_ids.length, 1);
  });

  it('handles empty folder, null JSON, non-manifest JSON, and team-state.json safely', () => {
    fs.writeFileSync(path.join(tmpDir, 'team-state.json'), '{}');
    fs.writeFileSync(path.join(tmpDir, 'null.json'), 'null');
    fs.writeFileSync(path.join(tmpDir, 'array.json'), '[1,2,3]');
    fs.writeFileSync(path.join(tmpDir, 'random.json'), '{"foo": "bar"}');
    fs.writeFileSync(path.join(tmpDir, 'broken.json'), '{not json');
    const state = syncFromSource(tmpDir, createEmptyState(tmpDir));
    assert.equal(Object.keys(state.reporters).length, 0);
  });

  it('resists prototype pollution filenames (constructor.json, __proto__.json, toString.json)', () => {
    const m1 = makeMockManifest({ report_id: 'r-ctor' });
    const m2 = makeMockManifest({ report_id: 'r-proto' });
    const m3 = makeMockManifest({ report_id: 'r-tostr' });
    fs.writeFileSync(path.join(tmpDir, 'constructor.json'), JSON.stringify(m1));
    fs.writeFileSync(path.join(tmpDir, '__proto__.json'), JSON.stringify(m2));
    fs.writeFileSync(path.join(tmpDir, 'toString.json'), JSON.stringify(m3));

    const state = syncFromSource(tmpDir, createEmptyState(tmpDir));
    assert.equal(Object.keys(state.reporters).length, 3);
    assert.equal(({}).polluted, undefined);
    const agg = aggregateTeam(state);
    assert.equal(agg.coverage.total_reporters, 3);
  });

  it('validates corrupt team-state.json gracefully', () => {
    const s = validateState({ reporters: 'broken', config: null }, tmpDir);
    assert.equal(Object.keys(s.reporters).length, 0);
    assert.equal(s.config.stale_scan_days, 7);
  });
});

// ─── Cross-Reference & v2 Analytics ──────────────────────────────────

describe('crossRefSkills, crossRefMcpServers, crossRefToolEcosystem', () => {
  it('identifies shared skills and universal MCP servers', () => {
    const scans = [
      { label: 'paul', scan: { skills: [{ name: 'deploy' }, { name: 'review' }], mcp_servers: ['github', 'slack'] } },
      { label: 'alice', scan: { skills: [{ name: 'deploy' }, { name: 'test' }], mcp_servers: ['github'] } },
      { label: 'bob', scan: { skills: [{ name: 'deploy' }], mcp_servers: ['github'] } },
    ];
    const skills = crossRefSkills(scans);
    const deploy = skills.find(s => s.name === 'deploy');
    assert.equal(deploy.count, 3);
    assert.equal(deploy.adoption, 1);

    const mcps = crossRefMcpServers(scans);
    assert.equal(mcps.find(m => m.name === 'github').status, 'universal');
    assert.equal(mcps.find(m => m.name === 'slack').status, 'emerging');
  });

  it('maps Antigravity flavors and legacy Antigravity label in ecosystem cross-ref', () => {
    const scans = [
      { label: 'a', scan: { detected_tools: ['Gemini CLI', 'Antigravity CLI', 'Cursor'] } },
      { label: 'b', scan: { detected_tools: ['Antigravity', 'Antigravity IDE'] } },
    ];
    const eco = crossRefToolEcosystem(scans);
    assert.ok(eco.find(t => t.name === 'Antigravity CLI'));
    assert.ok(eco.find(t => t.name === 'Antigravity IDE'));
    assert.ok(eco.find(t => t.name === 'Antigravity Desktop'));
    assert.ok(eco.find(t => t.name === 'Cursor'));
  });
});

describe('aggregatePolicyCompliance & buildScorecards', () => {
  it('detects YOLO gaps and honors custom stale_scan_days', () => {
    const twoDaysAgo = new Date(Date.now() - 2 * 86400000).toISOString();
    const scans = [
      { label: 'a', scan: { yolo_disabled: false, policy_count: 0, policy_has_deny_rm: false, policy_has_modes: false, timestamp: twoDaysAgo, score: { score: 40, max: 100 } }, history: [] },
      { label: 'b', scan: { yolo_disabled: true, policy_count: 2, policy_has_deny_rm: true, policy_has_modes: true, timestamp: new Date().toISOString(), score: { score: 85, max: 100 } }, history: [] },
    ];
    const gaps = aggregatePolicyCompliance(scans);
    assert.deepEqual(gaps.yolo_unprotected, ['a']);
    assert.deepEqual(gaps.no_policies, ['a']);

    const cards1Day = buildScorecards(scans, 1);
    assert.equal(cards1Day.find(c => c.label === 'a').stale, true);
    const cards7Day = buildScorecards(scans, 7);
    assert.equal(cards7Day.find(c => c.label === 'a').stale, false);
  });

  it('computes score delta and trend from history', () => {
    const scans = [{
      label: 'paul',
      scan: { score: { total: 58, max: 67 }, maturity: { label: 'Expert' }, skills_count: 5, mcp_count: 3, policy_count: 2, repos_count: 10, timestamp: new Date().toISOString() },
      history: [
        { score: { total: 58, max: 67 }, timestamp: new Date().toISOString() },
        { score: { total: 45, max: 67 }, timestamp: new Date(Date.now() - 86400000).toISOString() },
      ],
    }];
    const cards = buildScorecards(scans);
    assert.equal(cards[0].trend, '↑');
    assert.equal(cards[0].score_delta, 13);
    assert.equal(cards[0].history_scores.length, 2);
  });
});

describe('v2 analytics: trends, adoption matrix, top findings, security hygiene', () => {
  it('computes chronological rolling team trends', () => {
    const state = createEmptyState('/tmp');
    state.reporters.alice = {
      scans: [
        extractSummary(makeMockManifest({ report_id: 'a2', scan_timestamp: '2026-05-10T10:00:00Z', sophistication_score: { score: 90, max: 100 } }), 'alice.json'),
        extractSummary(makeMockManifest({ report_id: 'a1', scan_timestamp: '2026-05-01T10:00:00Z', sophistication_score: { score: 60, max: 100 } }), 'alice.json'),
      ],
    };
    state.reporters.bob = {
      scans: [
        extractSummary(makeMockManifest({ report_id: 'b1', scan_timestamp: '2026-05-05T10:00:00Z', sophistication_score: { score: 70, max: 100 } }), 'bob.json'),
      ],
    };
    const trends = computeTeamTrends(state);
    assert.equal(trends.length, 3);
    assert.equal(trends[0].date, '2026-05-01');
    assert.equal(trends[0].avg_pct, 60);
    assert.equal(trends[1].date, '2026-05-05');
    assert.equal(trends[1].reporters_active, 2);
    assert.equal(trends[1].avg_pct, 65);
    assert.equal(trends[2].date, '2026-05-10');
    assert.equal(trends[2].avg_pct, 80);
  });

  it('builds Engineer × Tool and Gap Matrix accurately', () => {
    const latest = [
      { label: 'alice', scan: { detected_tools: ['Gemini CLI', 'Cursor'], skills: [{ name: 'deploy' }], mcp_servers: ['github'] } },
      { label: 'bob', scan: { detected_tools: ['Gemini CLI'], skills: [], mcp_servers: ['github'] } },
    ];
    const matrix = buildAdoptionMatrix(latest);
    assert.equal(matrix.tools.rows.find(r => r.label === 'alice').tools.Cursor, true);
    assert.equal(matrix.tools.rows.find(r => r.label === 'bob').tools.Cursor, false);
    assert.deepEqual(matrix.baseline_skills.rows.find(r => r.label === 'bob').missing, ['deploy']);
    assert.equal(matrix.baseline_mcps.rows.find(r => r.label === 'bob').coverage_pct, 100);
  });

  it('aggregates top findings and dynamic security hygiene / top_risk', () => {
    const mA = makeMockManifest({
      mcp_inventory: [{ name: 'github', pinned: false, has_hardcoded_secret: true, path_valid: false }],
      advisory: {
        maturity: { label: 'Intermediate' },
        summary: { critical: 1, warnings: 2, info: 0 },
        recommendations: [
          { rule_id: 'GCS-SEC-001', category: 'security', severity: 'critical', title: 'Hardcoded MCP secret' },
        ],
      },
    });
    const mB = makeMockManifest({
      mcp_inventory: [{ name: 'github', pinned: true, has_hardcoded_secret: false, path_valid: true }],
      advisory: {
        maturity: { label: 'Advanced' },
        summary: { critical: 0, warnings: 1, info: 0 },
        recommendations: [
          { rule_id: 'GCS-MCP-001', category: 'mcp_governance', severity: 'warning', title: 'No MCP allowlist' },
        ],
      },
    });
    const latest = [
      { label: 'alice', scan: extractSummary(mA, 'alice.json') },
      { label: 'bob', scan: extractSummary(mB, 'bob.json') },
    ];
    const top = aggregateTopFindings(latest);
    assert.equal(top[0].severity, 'critical');
    assert.equal(top[0].rule_id, 'GCS-SEC-001');

    const sh = aggregateSecurityHygiene(latest);
    assert.equal(sh.total_hardcoded_secrets, 1);
    assert.equal(sh.total_unpinned_mcps, 1);
    assert.equal(sh.total_broken_mcp_paths, 1);
    assert.equal(sh.top_risk.label, 'Hardcoded secrets detected');
    assert.equal(sh.top_risk.count, 1);
  });
});

// ─── proposeStandardization & assembleToolkit ────────────────────────

describe('proposeStandardization & assembleToolkit', () => {
  it('respects thresholds and computes accurate engineer denominator in assembleToolkit', () => {
    const scans = [
      { label: 'a', scan: { skills: [{ name: 'deploy' }, { name: 's2' }, { name: 's3' }, { name: 's4' }, { name: 's5' }], mcp_servers: ['github'], tool_chains: ['read→edit→shell'], yolo_disabled: true, policy_count: 1, policy_has_deny_rm: true, policy_has_modes: true } },
      { label: 'b', scan: { skills: [{ name: 'deploy' }], mcp_servers: ['github'], tool_chains: ['read→edit→shell'], yolo_disabled: true, policy_count: 1, policy_has_deny_rm: true, policy_has_modes: true } },
      { label: 'c', scan: { skills: [{ name: 'deploy' }], mcp_servers: ['github'], tool_chains: [], yolo_disabled: false, policy_count: 0, policy_has_deny_rm: false, policy_has_modes: false } },
      { label: 'd', scan: { skills: [], mcp_servers: [], tool_chains: [], yolo_disabled: true, policy_count: 0, policy_has_deny_rm: false, policy_has_modes: false } },
    ];
    const std = proposeStandardization(scans, { skill_promote_threshold: 0.5, mcp_baseline_threshold: 0.75 });
    assert.equal(std.skills.length, 1);
    assert.equal(std.skills[0].name, 'deploy');
    assert.equal(std.mcp_servers.length, 1);
    assert.equal(std.total_reporters, 4);

    // 3 of 4 engineers use 'deploy' (even though there are 5 total distinct skills!)
    const md = assembleToolkit({ skills: ['deploy'], mcp_servers: ['github'] }, std);
    assert.ok(md.includes('3/4 engineers (75%)'), `expected 3/4 engineers (75%), got:\n${md}`);
    assert.ok(md.includes('github'));
    assert.ok(md.includes('Engineering Toolkit'));
  });
});
