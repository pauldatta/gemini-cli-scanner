'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { runAdvisory, computeMaturity, MATURITY_TIERS } = require('../lib/advisor');

// ─── Test Fixtures ───────────────────────────────────────────────────

function baseManifest(overrides = {}) {
  return {
    gemini_cli_installed: true,
    settings: {
      found: true,
      mcp_servers: {},
      model: { name: 'gemini-3.1-pro-preview' },
      security_flags: {
        yolo_mode: true, // not disabled by default
        auto_accept: false,
        has_mcp_allowlist: false,
        has_tools_exclude: false,
        tools_exclude_count: 0,
      },
      hooks_summary: { total_events: 0, events: [], hook_count: 0 },
      mcp_governance: { allowed: [], excluded: [], has_allowlist: false },
    },
    global_gemini_md: { found: true, word_count: 200, sections: ['Coding Style', 'Testing'] },
    skills: [],
    agents: [],
    extensions: { found: false },
    policies: {
      found: true,
      parsed_rules: [{ toolName: 'ShellTool', decision: 'deny', commandPrefix: 'rm -rf', filename: 'safety.toml' }],
    },
    conversations: { found: true },
    repos: [],
    ...overrides,
  };
}

// ─── Maturity Rating & Critical Tier Cap ─────────────────────────────

describe('computeMaturity', () => {
  it('returns Expert for high v4 score (0-100) with no criticals', () => {
    const m = computeMaturity([], { score: 94, max: 100 });
    assert.equal(m.label, 'Expert');
    assert.equal(m.score, 94);
    assert.equal(m.percentage, 94);
    assert.equal(m.capped, undefined);
  });

  it('supports legacy v3 score object ({ total, max: 67 })', () => {
    const m = computeMaturity([], { total: 64, max: 67 });
    assert.equal(m.label, 'Expert');
    assert.equal(m.score, 64);
  });

  it('tiers correctly based on score percentage', () => {
    const m = computeMaturity([], { total: 35, max: 67 });
    assert.equal(m.label, 'Intermediate'); // 35/67 = 52%
    assert.equal(m.score, 35);
  });

  it('caps Expert/Advanced down to Intermediate when unresolved critical findings exist', () => {
    const recs = [{ severity: 'critical', rule_id: 'GCS-SEC-001', title: 'Hardcoded secret' }];
    const m = computeMaturity(recs, { score: 95, max: 100 });
    assert.equal(m.label, 'Intermediate');
    assert.equal(m.capped, true);
    assert.equal(m.uncapped_label, 'Expert');
    assert.ok(m.cap_reason.includes('1 unresolved critical'));
  });

  it('returns Getting Started for zero or missing score', () => {
    assert.equal(computeMaturity([], { score: 0, max: 100 }).label, 'Getting Started');
    assert.equal(computeMaturity([]).label, 'Getting Started');
    assert.ok(Array.isArray(MATURITY_TIERS) && MATURITY_TIERS.length === 4);
  });
});

// ─── Security & Supply-Chain Hygiene ─────────────────────────────────

describe('advisor: security hygiene', () => {
  it('flags hardcoded secrets in MCP servers as critical (GCS-SEC-001)', () => {
    const m = baseManifest({
      mcp_inventory: [{
        name: 'billing-api',
        tool: 'gemini',
        scope: 'global',
        command: 'node',
        pinned: true,
        has_hardcoded_secret: true,
        secret_fields: [{ field: 'env.API_KEY', secret_type: 'openai_key' }],
        path_valid: true,
      }],
    });
    const result = runAdvisory(m);
    const hit = result.recommendations.find(r => r.rule_id === 'GCS-SEC-001');
    assert.ok(hit);
    assert.equal(hit.severity, 'critical');
    assert.ok(hit.detail.includes('env.API_KEY'));
    assert.ok(hit.remediation);
  });

  it('flags unpinned npx -y MCP packages (GCS-SEC-004) and broken paths (GCS-SEC-005)', () => {
    const m = baseManifest({
      mcp_inventory: [
        { name: 'unpinned-srv', tool: 'gemini', scope: 'global', command: 'npx', pinned: false, unpinned_reason: 'npx -y without version', has_hardcoded_secret: false, path_valid: true },
        { name: 'broken-srv', tool: 'gemini', scope: 'global', command: '/missing/bin', pinned: true, has_hardcoded_secret: false, path_valid: false, broken_path: '/missing/bin' },
      ],
    });
    const result = runAdvisory(m);
    assert.ok(result.recommendations.some(r => r.rule_id === 'GCS-SEC-004' && r.title.includes('unpinned-srv')));
    assert.ok(result.recommendations.some(r => r.rule_id === 'GCS-SEC-005' && r.title.includes('broken-srv')));
  });

  it('surfaces scanner security_findings without duplicating MCP, instruction, or skill findings, while keeping distinct same-file findings', () => {
    const m = baseManifest({
      mcp_inventory: [
        { name: 'dup-srv', tool: 'gemini', scope: 'repo', repo: 'my-app', command: 'node', pinned: true, has_hardcoded_secret: true, path_valid: true },
      ],
      instruction_files: [
        { kind: 'GEMINI.md', scope: 'global', tool: 'gemini', rel_path: '~/.gemini/GEMINI.md', word_count: 100, est_tokens: 133, secret_hits: [{ type: 'openai_key', line: 5 }] },
      ],
      skills: [
        { name: 'leaky-skill', has_skill_md: true, description: 'Valid desc for skill. Use when testing.', _has_gotchas: true, _has_validation: true, secret_hits: [{ type: 'github_pat', line: 3 }] },
      ],
      security_findings: [
        // Repo-scoped MCP duplicate — must NOT duplicate
        { rule_id: 'GCS-SEC-001', severity: 'critical', server: 'dup-srv', tool: 'gemini', detail: 'dup secret' },
        // Instruction secret duplicate — must NOT duplicate
        { rule_id: 'GCS-SEC-002', severity: 'critical', target_path: '~/.gemini/GEMINI.md', detail: 'instruction secret' },
        // Skill secret duplicate — must NOT duplicate
        { rule_id: 'GCS-SEC-003', severity: 'critical', target_path: '~/.gemini/skills/leaky-skill/SKILL.md', detail: 'skill secret' },
        // Two DISTINCT findings in the SAME Claude settings file under GCS-SEC-006 — BOTH must survive!
        { rule_id: 'GCS-SEC-006', severity: 'critical', tool: 'claude', target_path: '~/.claude/settings.json', title: 'Claude bypassPermissions enabled', detail: 'defaultMode is bypassPermissions' },
        { rule_id: 'GCS-SEC-006', severity: 'warning', tool: 'claude', target_path: '~/.claude/settings.json', title: 'Claude wildcard Bash(*) allowed', detail: 'permissions.allow includes Bash(*)' },
        // Dangling symlink under GCS-SKL-014
        { rule_id: 'GCS-SKL-014', severity: 'warning', source: 'skills', target_path: '~/.gemini/skills/bad', title: 'Dangling skill symlink', detail: 'Broken symlink target' },
      ],
    });
    const result = runAdvisory(m);
    assert.equal(result.recommendations.filter(r => r.rule_id === 'GCS-SEC-001').length, 1);
    assert.equal(result.recommendations.filter(r => r.rule_id === 'GCS-SEC-002').length, 1);
    assert.equal(result.recommendations.filter(r => r.rule_id === 'GCS-SEC-003').length, 1);
    assert.equal(result.recommendations.filter(r => r.rule_id === 'GCS-SEC-006').length, 2);
    assert.ok(result.recommendations.some(r => r.rule_id === 'GCS-SKL-014' && r.category === 'skills_optimization'));
  });

  it('respects v4 disable_yolo_mode=false (does NOT treat default yolo_mode=false as YOLO disabled) and hooks_summary.disabled=true', () => {
    const m = baseManifest({
      policies: { found: false },
      settings: {
        found: true,
        mcp_servers: {},
        security_flags: { yolo_mode: false, disable_yolo_mode: false, auto_accept: false },
        hooks_summary: { total_events: 1, events: ['BeforeTool'], hook_count: 1, disabled: true, enabled: false },
      },
    });
    const recs = runAdvisory(m).recommendations;
    assert.ok(recs.some(r => r.rule_id === 'GCS-POL-002' && r.severity === 'critical'), 'Must fire YOLO critical when disable_yolo_mode=false');
    assert.ok(recs.some(r => r.rule_id === 'GCS-OPS-001'), 'Must fire GCS-OPS-001 when disable_yolo_mode=false');
    assert.ok(recs.some(r => r.rule_id === 'GCS-OPS-005'), 'Must fire GCS-OPS-005 when hooks_summary.disabled=true');
  });
});

// ─── Policy Hygiene ──────────────────────────────────────────────────

describe('advisor: policy hygiene', () => {
  it('warns when no policies found AND fires critical YOLO alert when YOLO is not disabled', () => {
    const m = baseManifest({ policies: { found: false } });
    const result = runAdvisory(m);
    const policyRecs = result.recommendations.filter(r => r.category === 'policy_hygiene');
    assert.ok(policyRecs.some(r => r.rule_id === 'GCS-POL-001'));
    // Fixed YOLO paradox: 0 policies + YOLO enabled MUST fire critical!
    const yoloCrit = policyRecs.find(r => r.rule_id === 'GCS-POL-002');
    assert.ok(yoloCrit);
    assert.equal(yoloCrit.severity, 'critical');
  });

  it('does NOT false-positive YOLO critical when global deny rule (no modes) exists', () => {
    const m = baseManifest(); // has global deny rule for rm -rf (applies to all modes incl. yolo)
    const result = runAdvisory(m);
    assert.ok(!result.recommendations.some(r => r.rule_id === 'GCS-POL-002'));
    assert.ok(!result.recommendations.some(r => r.rule_id === 'GCS-POL-003'));
  });

  it('recognizes array commandPrefix and commandRegex for destructive command deny', () => {
    const mArray = baseManifest({
      policies: {
        found: true,
        parsed_rules: [{ toolName: 'ShellTool', decision: 'deny', commandPrefix: ['rm -rf', 'git push --force'], modes: ['yolo', 'plan'], denyMessage: 'No' }],
      },
    });
    assert.ok(!runAdvisory(mArray).recommendations.some(r => r.rule_id === 'GCS-POL-003'));

    const mRegex = baseManifest({
      policies: {
        found: true,
        parsed_rules: [{ toolName: 'ShellTool', decision: 'deny', commandRegex: 'rm\\s+-[rf]+', modes: ['yolo', 'plan'], denyMessage: 'No' }],
      },
    });
    const resRegex = runAdvisory(mRegex);
    assert.ok(!resRegex.recommendations.some(r => r.rule_id === 'GCS-POL-003'));
    assert.ok(resRegex.recommendations.some(r => r.rule_id === 'GCS-POL-011'));
  });

  it('does NOT falsely flag distinct mcpName or mode rules as duplicates, but DOES flag true duplicates', () => {
    const mDistinct = baseManifest({
      policies: {
        found: true,
        parsed_rules: [
          { toolName: 'ShellTool', decision: 'deny', commandPrefix: 'rm -rf', modes: ['yolo'], filename: 'a.toml' },
          { toolName: 'ShellTool', decision: 'deny', commandPrefix: 'rm -rf', modes: ['plan'], filename: 'a.toml' },
          { mcpName: 'github', decision: 'allow', filename: 'mcp.toml' },
          { mcpName: 'slack', decision: 'deny', filename: 'mcp.toml' },
        ],
      },
    });
    assert.ok(!runAdvisory(mDistinct).recommendations.some(r => r.rule_id === 'GCS-POL-004'));

    const mDup = baseManifest({
      policies: {
        found: true,
        parsed_rules: [
          { toolName: 'ShellTool', decision: 'deny', commandPrefix: 'rm -rf', filename: 'a.toml' },
          { toolName: 'ShellTool', decision: 'deny', commandPrefix: 'rm -rf', filename: 'b.toml' },
        ],
      },
    });
    assert.ok(runAdvisory(mDup).recommendations.some(r => r.rule_id === 'GCS-POL-004'));
  });

  it('flags deprecated tools.exclude via v4 security_flags AND legacy _raw_settings', () => {
    const mV4 = baseManifest({
      settings: { found: true, mcp_servers: {}, security_flags: { has_tools_exclude: true, tools_exclude_count: 2 } },
    });
    assert.ok(runAdvisory(mV4).recommendations.some(r => r.rule_id === 'GCS-POL-005'));

    const mLegacy = baseManifest({
      settings: { found: true, mcp_servers: {} },
      _raw_settings: { tools: { exclude: ['ShellTool(rm)'] } },
    });
    assert.ok(runAdvisory(mLegacy).recommendations.some(r => r.rule_id === 'GCS-POL-005'));
  });

  it('checks v0.40+ policy depth (modes, plan, mcpName, denyMessage, interactive, admin)', () => {
    const m = baseManifest({
      settings: { found: true, mcp_servers: { github: { command: 'npx' } } },
      conversations: { found: true, total_sessions: 5 },
      policies: {
        found: true,
        parsed_rules: [{ toolName: 'ShellTool', decision: 'deny', commandPrefix: 'rm -rf', modes: ['yolo'] }],
      },
      admin_policies: { found: false, skipped_reason: 'Permission denied' },
    });
    const recs = runAdvisory(m).recommendations;
    assert.ok(recs.some(r => r.rule_id === 'GCS-POL-007')); // plan mode missing
    assert.ok(recs.some(r => r.rule_id === 'GCS-POL-008')); // ungoverned MCP github
    assert.ok(recs.some(r => r.rule_id === 'GCS-POL-009')); // missing denyMessage
    assert.ok(recs.some(r => r.rule_id === 'GCS-POL-010')); // no headless interactive=false
    assert.ok(recs.some(r => r.rule_id === 'GCS-POL-012' && r.detail.includes('Permission denied')));
  });
});

// ─── MCP Governance ──────────────────────────────────────────────────

describe('advisor: MCP governance', () => {
  it('warns when no mcp.allowed list (including repo-only MCP servers)', () => {
    const mRepoOnly = baseManifest({
      settings: { found: true, mcp_servers: {} },
      repos: [{ name: 'api', gemini_config: { mcp_details: { 'repo-srv': { command: 'node' } } } }],
    });
    const recs = runAdvisory(mRepoOnly).recommendations.filter(r => r.category === 'mcp_governance');
    assert.ok(recs.some(r => r.rule_id === 'GCS-MCP-001'));
  });

  it('flags server not in allowlist via v4 mcp_governance', () => {
    const m = baseManifest({
      settings: {
        found: true,
        mcp_servers: { 'my-server': { command: 'node' } },
        mcp_governance: { has_allowlist: true, allowed: ['other-server'], excluded: [] },
      },
    });
    const recs = runAdvisory(m).recommendations.filter(r => r.category === 'mcp_governance');
    assert.ok(recs.some(r => r.rule_id === 'GCS-MCP-002' && r.title.includes('my-server')));
  });

  it('detects duplicate MCP servers with accurate workspace-overrides-user precedence wording', () => {
    const m = baseManifest({
      settings: { found: true, mcp_servers: { 'corp-api': { command: 'node' } } },
      repos: [{ name: 'my-repo', gemini_config: { mcp_details: { 'corp-api': { command: 'node' } } } }],
    });
    const dup = runAdvisory(m).recommendations.find(r => r.rule_id === 'GCS-MCP-004');
    assert.ok(dup);
    assert.ok(dup.detail.includes('Workspace settings override user settings'));
    assert.ok(!dup.detail.includes('global definition takes precedence'));
  });
});

// ─── GEMINI.md, Memory Hygiene & Deep Instruction File Audit ─────────

describe('advisor: memory & instruction audit', () => {
  it('emits missing global GEMINI.md ONCE even when memory_tiers is present', () => {
    const m = baseManifest({
      global_gemini_md: { found: false },
      memory_tiers: { global: { found: false }, private_projects: [], summary: { tiers_in_use: 0 }, autoMemory: { enabled: true } },
    });
    const missingRecs = runAdvisory(m).recommendations.filter(r => r.rule_id === 'GCS-MEM-001');
    assert.equal(missingRecs.length, 1);
  });

  it('flags secrets, token bloat, broken refs, cross-tool drift, and conflicting directives', () => {
    const m = baseManifest({
      instruction_files: [
        {
          kind: 'GEMINI.md', scope: 'global', tool: 'gemini', rel_path: '~/.gemini/GEMINI.md',
          word_count: 5000, est_tokens: 6650, sections: ['Rules'],
          broken_refs: ['docs/deleted.md'],
          secret_hits: [{ type: 'google_api_key', line: 12 }],
        },
        {
          kind: 'CLAUDE.md', scope: 'repo', tool: 'claude', repo: 'web-app', rel_path: 'web-app/CLAUDE.md',
          word_count: 600, est_tokens: 800, mtime_iso: '2026-06-01T00:00:00Z',
          directives: { pkg_managers: ['pnpm'], test_runners: ['vitest'] },
        },
        {
          kind: 'GEMINI.md', scope: 'repo', tool: 'gemini', repo: 'web-app', rel_path: 'web-app/GEMINI.md',
          word_count: 80, est_tokens: 106, mtime_iso: '2026-03-01T00:00:00Z',
          directives: { pkg_managers: ['npm'], test_runners: ['jest'] },
        },
        {
          kind: 'CLAUDE.md', scope: 'repo', tool: 'claude', repo: 'other-app', rel_path: 'other-app/CLAUDE.md',
          word_count: 200, est_tokens: 266, sections: ['Overview'],
        },
      ],
    });
    const recs = runAdvisory(m).recommendations;
    assert.ok(recs.some(r => r.rule_id === 'GCS-SEC-002' && r.severity === 'critical' && r.line === 12));
    assert.ok(recs.some(r => r.rule_id === 'GCS-MEM-004' && r.severity === 'critical'));
    assert.ok(recs.some(r => r.rule_id === 'GCS-MEM-006' && r.detail.includes('docs/deleted.md')));
    assert.ok(recs.some(r => r.rule_id === 'GCS-MEM-007' && r.title.includes('missing GEMINI.md')));
    assert.ok(recs.some(r => r.rule_id === 'GCS-MEM-007' && r.title.includes('parity drift')));
    assert.ok(recs.some(r => r.rule_id === 'GCS-MEM-007' && r.title.includes('Stale sibling')));
    assert.ok(recs.some(r => r.rule_id === 'GCS-MEM-008' && r.title.includes('package-manager')));
    assert.ok(recs.some(r => r.rule_id === 'GCS-MEM-008' && r.title.includes('test-runner')));
  });

  it('audits memory_tiers bloat, cross-tier duplicates with project_name, and autoMemory', () => {
    const m = baseManifest({
      conversations: { found: true, total_sessions: 15 },
      memory_tiers: {
        global: { found: true, word_count: 100, content: '- Always write unit tests for new modules\n' },
        private_projects: [{
          project_hash: 'abcdef123456',
          project_name: 'payments-api',
          memory_md: { found: true, word_count: 5500, content: '* Always write unit tests for new modules\n' },
          sibling_files: [],
          total_files: 1,
        }],
        autoMemory: { enabled: null },
        summary: { tiers_in_use: 1, total_memory_words: 5600, total_memory_files: 2 },
      },
    });
    const recs = runAdvisory(m).recommendations;
    assert.ok(recs.some(r => r.rule_id === 'GCS-MEM-004' && r.title.includes('payments-api')));
    assert.ok(recs.some(r => r.rule_id === 'GCS-MEM-009' && r.detail.includes('payments-api')));
    assert.ok(recs.some(r => r.rule_id === 'GCS-MEM-010' && r.title.includes('autoMemory')));
    assert.ok(recs.some(r => r.rule_id === 'GCS-MEM-010' && r.title.includes('Only 1 memory tier')));
  });
});

// ─── Cross-Tool SKILL.md Linter & Extraction Health ──────────────────

describe('advisor: skills linter & extraction health', () => {
  it('lints frontmatter, trigger quality, bloat, dead refs, secrets, and tool lock-in across tools', () => {
    const m = baseManifest({
      skills: [{
        name: 'deploy-helper',
        has_skill_md: true,
        description: 'Short',
        frontmatter_valid: true,
        frontmatter_name: 'Deploy_Helper',
        line_count: 620,
        est_tokens: 3500,
        has_references_dir: false,
        has_scripts_dir: false,
        broken_local_refs: ['scripts/missing.sh'],
        secret_hits: [{ type: 'github_pat', line: 9 }],
        tool_refs: ['run_shell_command'],
        _has_gotchas: false,
        _has_validation: false,
      }],
      claude: {
        found: true,
        skills: [{ name: 'deploy-helper', description: 'Deploy helper for Claude Code. Use when deploying.' }],
      },
    });
    const recs = runAdvisory(m).recommendations;
    assert.ok(recs.some(r => r.rule_id === 'GCS-SEC-003' && r.severity === 'critical'));
    assert.ok(recs.some(r => r.rule_id === 'GCS-SKL-002' && r.title.includes('mismatch')));
    assert.ok(recs.some(r => r.rule_id === 'GCS-SKL-003' && r.title.includes('weak trigger')));
    assert.ok(recs.some(r => r.rule_id === 'GCS-SKL-004'));
    assert.ok(recs.some(r => r.rule_id === 'GCS-SKL-005'));
    assert.ok(recs.some(r => r.rule_id === 'GCS-SKL-006' && r.title.includes('Oversized')));
    assert.ok(recs.some(r => r.rule_id === 'GCS-SKL-007' && r.detail.includes('scripts/missing.sh')));
    assert.ok(recs.some(r => r.rule_id === 'GCS-SKL-008' && r.detail.includes('run_shell_command')));
  });

  it('audits skill_extraction inbox backlog, inactivity, stale lock, and pending patches', () => {
    const oldDate = new Date(Date.now() - 25 * 86400000).toISOString();
    const m = baseManifest({
      skill_extraction: {
        found: true,
        last_run: oldDate,
        total_runs: 2,
        skills_created: [],
        sessions_processed: 10,
        stale_lock: true,
        stale_lock_paths: ['~/.gemini/tmp/abc/memory/.extraction.lock'],
        inbox: {
          skills: [{ name: 'a' }, { name: 'b' }, { name: 'c' }],
          patches: [{ target: 'existing-skill' }],
        },
      },
    });
    const recs = runAdvisory(m).recommendations;
    assert.ok(recs.some(r => r.rule_id === 'GCS-SKL-010'));
    assert.ok(recs.some(r => r.rule_id === 'GCS-SKL-011'));
    assert.ok(recs.some(r => r.rule_id === 'GCS-SKL-012'));
    assert.ok(recs.some(r => r.rule_id === 'GCS-SKL-013'));
  });

  it('passes a clean skill with zero skills_optimization findings', () => {
    const m = baseManifest({
      skills: [{
        name: 'good-skill',
        has_skill_md: true,
        description: 'Audits deployments. Use when validating production rollouts.',
        frontmatter_valid: true,
        frontmatter_name: 'good-skill',
        line_count: 80,
        est_tokens: 450,
        _has_gotchas: true,
        _has_validation: true,
      }],
    });
    const recs = runAdvisory(m).recommendations.filter(r => r.category === 'skills_optimization');
    assert.equal(recs.length, 0);
  });

  it('handles snake_case skill directories without contradictory kebab-case hints (GCS-SKL-002)', () => {
    const m = baseManifest({
      jetski: {
        found: true,
        skills: [
          // Valid kebab-case frontmatter inside a snake_case directory -> NO warning
          {
            name: 'generative_ui',
            rel_path: 'generative_ui/SKILL.md',
            has_skill_md: true,
            description: 'Renders interactive HTML widgets. Use when explaining concepts visually.',
            frontmatter_valid: true,
            frontmatter_name: 'generative-ui',
            line_count: 80,
            est_tokens: 400,
          },
          // Underscore frontmatter inside a snake_case directory -> hint MUST use kebab-case (swarm-pane), never swarm_pane
          {
            name: 'swarm_pane',
            rel_path: 'swarm_pane/SKILL.md',
            has_skill_md: true,
            description: 'Manages swarm UI pane state. Use when controlling swarm panels.',
            frontmatter_valid: true,
            frontmatter_name: 'swarm_pane',
            line_count: 80,
            est_tokens: 400,
          },
          // Invalid frontmatter inside snake_case directory -> hint also uses kebab-case
          {
            name: 'vector_workloads',
            rel_path: 'vector_workloads/SKILL.md',
            has_skill_md: true,
            description: 'Guides vector search workloads. Use when tuning vector indexes.',
            frontmatter_valid: false,
            frontmatter_name: null,
            line_count: 80,
            est_tokens: 400,
          },
        ],
      },
    });

    const skl002 = runAdvisory(m).recommendations.filter(r => r.rule_id === 'GCS-SKL-002');
    assert.ok(!skl002.some(r => r.title.includes('generative_ui')), 'kebab-case frontmatter matching snake_case dir must pass');

    const swarmRec = skl002.find(r => r.title.includes('swarm_pane'));
    assert.ok(swarmRec, 'underscore frontmatter should still trigger GCS-SKL-002');
    assert.ok(swarmRec.remediation.includes('`name: swarm-pane` (kebab-case)'), `Expected kebab hint, got: ${swarmRec.remediation}`);
    assert.ok(!swarmRec.remediation.includes('`name: swarm_pane`'), 'Hint must never suggest underscores as kebab-case');

    const vecRec = skl002.find(r => r.title.includes('vector_workloads'));
    assert.ok(vecRec);
    assert.ok(vecRec.remediation.includes('name: vector-workloads'));
  });
});

// ─── Settings, Hooks, Extensions, Context & Non-Gemini Guard ─────────

describe('advisor: settings, hooks, extensions, context & non-Gemini guard', () => {
  it('evaluates settings, hooks, extensions, and .geminiignore', () => {
    const m = baseManifest({
      settings: {
        found: true,
        mcp_servers: {},
        model: {},
        security_flags: { yolo_mode: true, auto_accept: true },
        hooks_summary: { total_events: 0, events: [], hook_count: 0 },
      },
      _raw_settings: { hooksConfig: { enabled: false } },
      extensions: { found: true, extensions: ['my-ext'], enablement: { 'my-ext': { enabled: false } } },
      repos: [{ name: 'repo-1', _has_geminiignore: false }],
    });
    const recs = runAdvisory(m).recommendations;
    assert.ok(recs.some(r => r.rule_id === 'GCS-OPS-001'));
    assert.ok(recs.some(r => r.rule_id === 'GCS-OPS-002'));
    assert.ok(recs.some(r => r.rule_id === 'GCS-OPS-003'));
    const hooksRec = recs.find(r => r.rule_id === 'GCS-OPS-004');
    assert.ok(hooksRec);
    assert.equal(hooksRec.title, 'No lifecycle hooks configured');
    assert.ok(recs.some(r => r.rule_id === 'GCS-OPS-005'));
    assert.ok(recs.some(r => r.rule_id === 'GCS-OPS-006'));
    assert.ok(recs.some(r => r.rule_id === 'GCS-OPS-008'));
  });

  it('suppresses Gemini-CLI-only checks when gemini_cli_installed is false while keeping cross-tool checks', () => {
    const m = {
      gemini_cli_installed: false,
      settings: { found: false },
      global_gemini_md: { found: false },
      policies: { found: false },
      skills: [],
      claude: { found: true, skills: [{ name: 'claude-only', description: '' }] },
      mcp_inventory: [{ name: 'cursor-mcp', tool: 'cursor', scope: 'global', command: 'npx', pinned: false, has_hardcoded_secret: false }],
    };
    const recs = runAdvisory(m).recommendations;
    assert.ok(!recs.some(r => r.category === 'policy_hygiene'));
    assert.ok(!recs.some(r => r.category === 'gemini_md_quality'));
    assert.ok(!recs.some(r => r.category === 'hooks_utilization'));
    // Cross-tool checks still run!
    assert.ok(recs.some(r => r.rule_id === 'GCS-SEC-004'));
    assert.ok(recs.some(r => r.rule_id === 'GCS-SKL-001'));
  });
});

// ─── Full Pipeline Invariants ────────────────────────────────────────

describe('advisor: full pipeline invariants', () => {
  it('sorts recommendations by severity and populates rule_id, doc_url, reference, and summary', () => {
    const m = baseManifest({
      policies: { found: false },
      global_gemini_md: { found: false },
      sophistication_score: { score: 92, max: 100 },
    });
    const result = runAdvisory(m);
    assert.ok(result.recommendations.length > 0);
    // First recommendation must be critical (GCS-POL-002)
    assert.equal(result.recommendations[0].severity, 'critical');
    // Maturity is capped due to critical finding
    assert.equal(result.maturity.label, 'Intermediate');
    assert.equal(result.maturity.capped, true);

    for (const r of result.recommendations) {
      assert.ok(r.rule_id && r.rule_id.startsWith('GCS-'), `Missing/bad rule_id on "${r.title}"`);
      assert.ok(r.reference && r.reference.includes('github.com/google-gemini/gemini-cli'));
      assert.equal(r.doc_url, r.reference);
      assert.equal(typeof r.impact_points, 'number');
    }
    assert.equal(result.summary.total, result.summary.critical + result.summary.warnings + result.summary.info);
  });
});
