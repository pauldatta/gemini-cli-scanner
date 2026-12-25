/** Tests for lib/scoring.js & lib/report.js — 0–100 rubric and Markdown report generation */
'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { computeScore, computeSkillOverlap, generateReport, escapeMdCell } = require('../lib/report');
const { runAdvisory } = require('../lib/advisor');

const MINIMAL_MANIFEST = {
  scan_timestamp: '2026-04-30T12:00:00Z',
  scanner_version: '4.0.0',
  gemini_cli_installed: false,
  settings: { found: false, mcp_servers: {} },
  global_gemini_md: { found: false },
  skills: [],
  agents: [],
  extensions: { found: false, extensions: [] },
  policies: { found: false },
  claude: { found: false },
  conversations: { found: false },
  project_gemini_mds: [],
  repos: [],
  suggested_skills: [],
};

function makeExpertSingleToolManifest() {
  return {
    scan_timestamp: '2026-06-01T12:00:00Z',
    scanner_version: '4.0.0',
    gemini_cli_installed: true,
    settings: {
      found: true,
      mcp_servers: {
        github: { command: 'npx', includeTools: ['list_prs'] },
        gcloud: { command: 'npx', includeTools: ['describe'] },
        postgres: { command: 'npx', includeTools: ['query'] },
      },
      model: { name: 'gemini-3.1-pro-preview' },
      security_flags: {
        yolo_mode: false,
        disable_yolo_mode: true,
        auto_accept: false,
        has_mcp_allowlist: true,
        has_tools_exclude: false,
      },
      hooks_summary: { total_events: 2, events: ['BeforeTool', 'AfterTool'], hook_count: 2 },
      mcp_governance: { allowed: ['github', 'gcloud', 'postgres'], excluded: [], has_allowlist: true },
    },
    mcp_inventory: [
      { name: 'github', tool: 'gemini', scope: 'global', transport: 'stdio', command: 'npx', pinned: true, has_hardcoded_secret: false, path_valid: true },
      { name: 'gcloud', tool: 'gemini', scope: 'global', transport: 'stdio', command: 'npx', pinned: true, has_hardcoded_secret: false, path_valid: true },
      { name: 'postgres', tool: 'gemini', scope: 'global', transport: 'stdio', command: 'npx', pinned: true, has_hardcoded_secret: false, path_valid: true },
    ],
    global_gemini_md: { found: true, word_count: 350, sections: ['Coding Style', 'Testing Preferences', 'Architecture & Guardrails'] },
    project_gemini_mds: [{ project: 'app-a', word_count: 200 }, { project: 'app-b', word_count: 150 }],
    memory_tiers: {
      global: { found: true, word_count: 350 },
      private_projects: [{ project_hash: '11112222', memory_md: { found: true, word_count: 300 }, total_files: 1 }],
      autoMemory: { enabled: true },
      summary: { tiers_in_use: 3, total_memory_words: 650, total_memory_files: 2 },
    },
    instruction_files: [
      { kind: 'GEMINI.md', scope: 'global', tool: 'gemini', rel_path: '~/.gemini/GEMINI.md', word_count: 350, est_tokens: 465, broken_refs: [], secret_hits: [] },
    ],
    skills: [
      { name: 'deploy', has_skill_md: true, description: 'Deploys service safely. Use when shipping releases.', frontmatter_valid: true, frontmatter_name: 'deploy', _has_gotchas: true, _has_validation: true },
      { name: 'audit', has_skill_md: true, description: 'Audits PR security. Use when reviewing code changes.', frontmatter_valid: true, frontmatter_name: 'audit', _has_gotchas: true, _has_validation: true },
      { name: 'triage', has_skill_md: true, description: 'Triages incident logs. Use when investigating errors.', frontmatter_valid: true, frontmatter_name: 'triage', _has_gotchas: true, _has_validation: true },
    ],
    agents: [{ name: 'reviewer', source: 'agents', description: 'Code reviewer' }],
    commands: { count: 2, names: ['review', 'deploy'] },
    extensions: { found: true, extensions: ['gcloud', 'code-review', 'workspace'], enablement: {} },
    policies: {
      found: true,
      parsed_rules: [
        { toolName: 'ShellTool', decision: 'deny', commandPrefix: ['rm -rf', 'git push --force'], modes: ['yolo', 'plan'], denyMessage: 'Blocked' },
        { mcpName: 'github', decision: 'allow', modes: ['default'], interactive: false },
      ],
    },
    admin_policies: { found: true, rule_count: 2 },
    conversations: {
      found: true,
      total_sessions: 20,
      tool_usage_top_20: { t1: 10, t2: 9, t3: 8, t4: 7, t5: 6, t6: 5, t7: 4, t8: 3 },
      models_used: { 'gemini-3.1-pro-preview': 50 },
      total_tokens: { input: 5000, output: 2000 },
    },
    repos: [
      { name: 'app-a', _has_geminiignore: true, gemini_md: { word_count: 200, sections: ['Build', 'Test'] }, gemini_config: {} },
      { name: 'app-b', _has_geminiignore: true, gemini_md: { word_count: 150, sections: ['Build'] } },
    ],
  };
}

describe('computeScore (v4.0 0-100 rubric)', () => {
  it('returns 0/100 for empty manifest', () => {
    const score = computeScore(MINIMAL_MANIFEST);
    assert.equal(score.score, 0);
    assert.equal(score.total, 0);
    assert.equal(score.max, 100);
    assert.equal(score.version, '4.0');
    const sumMax = Object.values(score.breakdown).reduce((acc, d) => acc + d.max, 0);
    assert.equal(sumMax, 100);
  });

  it('breakdown earned points sum EXACTLY to headline score', () => {
    const m = makeExpertSingleToolManifest();
    const adv = runAdvisory(m);
    const score = computeScore(m, adv);
    const sumEarned = Object.values(score.breakdown).reduce((acc, d) => acc + d.earned, 0);
    assert.equal(sumEarned, score.score);
    assert.equal(score.total, score.score);
  });

  it('allows a deeply hardened single-tool Gemini CLI user to reach Expert (>= 90/100)', () => {
    const m = makeExpertSingleToolManifest();
    const adv = runAdvisory(m);
    const score = computeScore(m, adv);
    assert.ok(score.score >= 90, `Expected single-tool expert >= 90, got ${score.score}`);
    assert.equal(score.breakdown.cross_tool.earned, 10);
  });

  it('heavily penalizes hardcoded secrets and critical security findings', () => {
    const safe = makeExpertSingleToolManifest();
    const unsafe = makeExpertSingleToolManifest();
    unsafe.mcp_inventory[0].has_hardcoded_secret = true;
    unsafe.security_findings = [{ rule_id: 'GCS-SEC-001', severity: 'critical', secret_type: 'api_key', server: 'github' }];

    const safeScore = computeScore(safe, runAdvisory(safe));
    const unsafeAdv = runAdvisory(unsafe);
    const unsafeScore = computeScore(unsafe, unsafeAdv);
    assert.ok(unsafeScore.breakdown.security_policy.earned < safeScore.breakdown.security_policy.earned);
    assert.ok(unsafeScore.breakdown.mcp_governance.earned < safeScore.breakdown.mcp_governance.earned);
  });

  it('does NOT award YOLO or hooks points when disable_yolo_mode=false or hooks_summary.disabled=true, and deduplicates secret/critical counts', () => {
    const m = {
      ...MINIMAL_MANIFEST,
      gemini_cli_installed: true,
      settings: {
        found: true,
        mcp_servers: { s1: { command: 'node' } },
        security_flags: { yolo_mode: false, disable_yolo_mode: false, auto_accept: false },
        hooks_summary: { total_events: 1, events: ['BeforeTool'], hook_count: 2, disabled: true, enabled: false },
      },
      mcp_inventory: [
        { name: 's1', tool: 'gemini', scope: 'global', command: 'node', pinned: true, has_hardcoded_secret: true, path_valid: true },
      ],
      security_findings: [
        { rule_id: 'GCS-SEC-001', severity: 'critical', secret_type: 'api_key', server: 's1', tool: 'gemini', detail: 'hardcoded key' },
      ],
    };
    const adv = runAdvisory(m);
    const score = computeScore(m, adv);
    assert.equal(score.breakdown.skill_workflow.earned, 0, 'Disabled hooks must NOT earn skill_workflow points');
    assert.ok(!score.breakdown.security_policy.detail.includes('YOLO disabled'), 'disable_yolo_mode=false must NOT earn YOLO disabled credit');
    assert.ok(score.breakdown.security_policy.detail.includes('1 secret hit(s)'), `Expected 1 deduplicated secret hit, got: ${score.breakdown.security_policy.detail}`);
  });

  it('produces ranked top_lift_actions with and without advisory', () => {
    const withoutAdv = computeScore(MINIMAL_MANIFEST);
    assert.ok(Array.isArray(withoutAdv.top_lift_actions) && withoutAdv.top_lift_actions.length > 0);

    const m = { ...MINIMAL_MANIFEST, gemini_cli_installed: true, settings: { found: true, mcp_servers: {} } };
    const adv = runAdvisory(m);
    const withAdv = computeScore(m, adv);
    assert.ok(withAdv.top_lift_actions.length > 0);
    assert.ok(withAdv.top_lift_actions[0].rule_id.startsWith('GCS-'));
  });

  it('computes cross-tool skill overlap across modern tools (Cursor, Codex, OpenCode, Claude)', () => {
    const overlap = computeSkillOverlap({
      skills: [{ name: 'deploy', source: 'gemini' }],
      claude: { skills: [{ name: 'deploy', source: 'claude' }] },
      cursor: { skills: [{ name: 'deploy', source: 'cursor' }, { name: 'ui-audit', source: 'cursor' }] },
      codex: { skills: [{ name: 'ui-audit', source: 'codex' }] },
    });
    assert.equal(overlap.shared.length, 2);
    assert.equal(overlap.total, 2);
  });
});

describe('generateReport', () => {
  it('produces valid v4 markdown with Executive Summary, 0-100 breakdown, and Top Score-Lift Actions', () => {
    const m = makeExpertSingleToolManifest();
    m.advisory = runAdvisory(m);
    m.sophistication_score = computeScore(m, m.advisory);
    const report = generateReport(m);
    assert.ok(report.startsWith('# AI Coding Environment Scan Report'));
    assert.ok(report.includes('## Executive Summary'));
    assert.ok(report.includes(`## Maturity Score: ${m.sophistication_score.score}/100`));
    assert.ok(report.includes('Security & Policy Hygiene'));
    assert.ok(report.includes('## 🛡️ Security, Policy & Hooks Posture'));
    assert.ok(report.includes('## MCP Servers (3)'));
    assert.ok(report.includes('### 📄 Instruction File Audit (1)'));
  });

  it('never crashes on missing sophistication_score or partial skill_extraction', () => {
    const report = generateReport({
      scan_timestamp: '2026-06-01T00:00:00Z',
      skills: [{ name: 'alpha', description: 'Alpha skill' }],
      skill_extraction: { found: true, auto_created_names: ['alpha'], last_run: 'invalid-date' },
    });
    assert.ok(report.includes('🤖 Auto'));
    assert.ok(report.includes('**Last run:** Never'));
  });

  it('escapes pipes and newlines in Markdown table cells', () => {
    assert.equal(escapeMdCell('foo | bar\nbaz'), 'foo \\| bar baz');
    const report = generateReport({
      ...MINIMAL_MANIFEST,
      skills: [{ name: 'pipe-skill', description: 'Handle a | b\nnext line' }],
      skill_extraction: { found: true, auto_created_names: [], skills_created: [], total_runs: 1, sessions_processed: 1 },
    });
    assert.ok(report.includes('Handle a \\| b next line'));
  });

  it('includes Project Shared words in total memory footprint', () => {
    const report = generateReport({
      ...MINIMAL_MANIFEST,
      project_gemini_mds: [{ project: 'app', word_count: 400 }],
      memory_tiers: {
        global: { found: true, word_count: 100 },
        private_projects: [],
        extension_context: { detected: false },
        autoMemory: { enabled: true },
        summary: { tiers_in_use: 2, total_memory_words: 100, total_memory_files: 1 },
      },
    });
    assert.ok(report.includes('500 words across 2 file(s)'));
  });

  it('renders Scan Diff, Doctor checks, Advisory rule IDs, and new ecosystem tools', () => {
    const m = {
      ...MINIMAL_MANIFEST,
      gemini_cli_installed: true,
      cursor: { found: true, skills: [{ name: 'c1' }], rules: ['r1.mdc'] },
      codex: { found: true, skills: [], agents_md: { word_count: 100 } },
      diff: {
        baseline_timestamp: '2026-05-01T00:00:00Z',
        current_timestamp: '2026-06-01T00:00:00Z',
        baseline_version: '3.6.0',
        score_before: 40,
        score_after: 68,
        score_delta: 28,
        tier_before: 'Getting Started',
        tier_after: 'Intermediate',
        critical_delta: -1,
        warnings_delta: -2,
        tools_added: ['Cursor'],
        findings_resolved: [{ rule_id: 'GCS-POL-002', title: 'YOLO' }],
      },
      doctor: {
        applied: false,
        checks: [{ id: 'stale-lock', title: 'Remove stale extraction lock', status: 'warn', auto_fixable: true, action: 'Delete .extraction.lock' }],
      },
    };
    m.advisory = runAdvisory(m);
    m.sophistication_score = computeScore(m, m.advisory);
    const report = generateReport(m);
    assert.ok(report.includes('## 📈 Scan Diff (vs Baseline)'));
    assert.ok(report.includes('**+28**'));
    assert.ok(report.includes('## 🔧 Doctor Checks (Dry Run)'));
    assert.ok(report.includes('| Cursor | ✅ Found |'));
    assert.ok(report.includes('| Codex CLI | ✅ Found |'));
    assert.ok(report.includes('`GCS-POL-001`'));
    assert.ok(report.includes('**Quick Fix:**'));
  });

  it('remains compatible with legacy v3 numeric breakdown manifests', () => {
    const m = {
      ...MINIMAL_MANIFEST,
      sophistication_score: { total: 42, max: 67, breakdown: { mcp_servers: 15, skills: 9 } },
    };
    const report = generateReport(m);
    assert.ok(report.includes('## Maturity Score: 42/67'));
    assert.ok(report.includes('| Mcp Servers | 15 |'));
  });

  it('renders offline deterministic Suggested Skills section cleanly with fence-safe templates', () => {
    const m = {
      ...MINIMAL_MANIFEST,
      suggested_skills: [{
        name: 'node-test-and-lint',
        source: 'deterministic',
        evidence_strength: 'deterministic',
        description: 'Runs Node.js tests cleanly. Use when editing JS/TS.',
        rationale: 'Detected node stack in 1 repository.',
        install_path: '~/.gemini/skills/node-test-and-lint/SKILL.md',
        lint: { passed: true, warnings: [] },
        skill_template: '---\nname: node-test-and-lint\n---\n```bash\nnpm test\n```',
      }],
    };
    const report = generateReport(m);
    assert.ok(report.includes('## 💡 Suggested Skills (1)'));
    assert.ok(report.includes('### `node-test-and-lint` *(offline deterministic)*'));
    assert.ok(report.includes('````markdown'));
  });
});
