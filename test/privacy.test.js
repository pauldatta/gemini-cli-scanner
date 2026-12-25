/** Tests for real lib/privacy.js (collapseForPrivacy + sanitizePath) + adversarial secret-leak tests */
'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { collapseForPrivacy, sanitizePath } = require('../lib/privacy');

const HOME = '/Users/alice';
const FAKE_GOOG_KEY = 'AIza' + 'SyDabc123xyz789_ABCDEFGHIJKLMNOPQRS';
const FAKE_RAW_GOOG_KEY = 'AIza' + 'SyD-RAW_UNREDACTED_SECRET_1234567890123';
const FAKE_GH_TOK = 'ghp' + '_RAWUNREDACTEDGITHUBTOKEN123456789012345';
const FAKE_OAI_KEY = 'sk-proj' + '-LEAKED_SECRET_VALUE_1234567890';
const FAKE_OAI_DESC = 'sk-proj' + '-LEAKED_SKILL_DESC_SECRET_123456';
const FAKE_ANT_KEY = 'sk-ant' + '-api03-abcdefghijklmnopqrstuvwxyz123456';

function buildAdversarialManifest() {
  return {
    gemini_dir: `${HOME}/.gemini`,
    home_dir: HOME,
    settings: {
      found: true,
      mcp_servers: {
        stripe: { command: 'npx', env: { STRIPE_API_KEY: FAKE_OAI_KEY } },
      },
      _raw: {
        mcpServers: {
          stripe: { env: { RAW_SECRET: FAKE_RAW_GOOG_KEY } },
        },
      },
    },
    _raw_settings: {
      mcpServers: {
        gh: { env: { GITHUB_TOKEN: FAKE_GH_TOK } },
      },
    },
    global_gemini_md: {
      found: true,
      word_count: 42,
      sections: ['Rules', `Key ${FAKE_GOOG_KEY} in heading`],
      content: 'TOP SECRET INTERNAL CODENAME PROJECT_ORION_999',
    },
    policies: {
      found: true,
      files: { 'safety.toml': 'denyMessage = "SECRET_POLICY_BODY_XYZ"' },
      parsed_rules: [{ toolName: 'ShellTool', decision: 'deny', commandPrefix: 'rm -rf' }],
    },
    memory_tiers: {
      global: { found: true, word_count: 10, content: 'PRIVATE_GLOBAL_MEMORY_CONTENT' },
      private_projects: [
        {
          project_hash: 'payroll-service-hash',
          project_name: 'secret-payroll-service',
          memory_md: { found: true, word_count: 25, bullet_count: 3, content: 'PRIVATE_MEMORY_NOTE_PAYROLL' },
          sibling_files: ['credentials-notes.md'],
          total_files: 2,
        },
        {
          project_hash: 'super-private-hash-xyz',
          project_name: 'super-private-project-name',
          memory_md: { found: true, word_count: 10, bullet_count: 1, content: 'SUPER_PRIVATE_MEM' },
          sibling_files: [],
          total_files: 1,
        },
      ],
    },
    project_gemini_mds: [
      { project: 'secret-payroll-service', path: `${HOME}/code/secret-payroll-service/GEMINI.md`, word_count: 50, sections: ['Intro'] },
    ],
    conversations: {
      found: true,
      total_sessions: 42,
      user_prompt_count: 3,
      user_prompts: [
        { project: 'secret-api', text: 'refactor auth to use OAuth2' },
        { project: 'secret-api', text: 'add retry logic to payments' },
        { project: 'internal-tool', text: 'deploy to staging' },
      ],
      thought_topics_top_15: { kubernetes: 12, debugging: 8, testing: 5 },
      projects: {
        'a1b2c3': { sessions: 5, top_tools: { edit_file: 20 } },
        'd4e5f6': { sessions: 3, top_tools: { run_command: 10 } },
      },
      tool_chains: [
        { project: 'secret-api', session: 'sess-01', chain: ['read_file', 'edit_file', 'run_command'] },
      ],
      chain_patterns: { 'read_file→edit_file→run_command': 7 },
      tool_usage_top_20: { edit_file: 120, run_command: 80 },
      models_used: { 'gemini-3-flash-preview': 50 },
      total_tokens: { input: 500000, output: 100000 },
      command_verbs: { git: 15, npm: 10 },
    },
    antigravity: {
      found: true,
      brain_intelligence: {
        user_prompt_count: 2,
        user_prompts: [{ project: 'ag-desktop', text: 'SECRET_DESKTOP_PROMPT' }],
        tool_chains: [{ project: 'ag-desktop', chain: ['a', 'b', 'c'] }],
        chain_patterns: { 'a→b→c': 1 },
      },
    },
    antigravity_cli: {
      found: true,
      brain_intelligence: {
        user_prompt_count: 1,
        user_prompts: [{ project: 'ag-cli', text: 'SECRET_CLI_PROMPT_LEAK' }],
        tool_chains: [{ project: 'ag-cli', chain: ['x', 'y', 'z'] }],
      },
      import_manifest: { imports: [{ name: 'ext', source: `${HOME}/local-ext` }] },
    },
    antigravity_ide: {
      found: true,
      brain_intelligence: {
        user_prompt_count: 1,
        user_prompts: [{ project: 'ag-ide', text: 'SECRET_IDE_PROMPT_LEAK' }],
      },
    },
    jetski: {
      found: true,
      brain_intelligence: {
        user_prompt_count: 1,
        user_prompts: [{ project: 'jetski', text: 'SECRET_JETSKI_PROMPT_LEAK' }],
      },
    },
    agents: [{ name: 'reviewer', path: `${HOME}/.gemini/agents/reviewer.md` }],
    claude: {
      found: true,
      claude_mds: [{ path: `${HOME}/.claude/projects/secret-payroll-service/CLAUDE.md`, word_count: 10, sections: [] }],
    },
    opencode: { found: true, config_dir: `${HOME}/.opencode` },
    skill_extraction: {
      found: true,
      auto_created_names: new Set(['deploy-helper']),
      stale_lock_paths: [`${HOME}/.gemini/tmp/super-private-hash-xyz/memory/.extraction.lock`],
      inbox: {
        skills: [{ name: 'new-sk', path: `${HOME}/.gemini/tmp/super-private-hash-xyz/memory/skills/new-sk/SKILL.md` }],
        patches: [],
      },
    },
    skills: [
      { name: 'leaky-desc', description: `Calls ${FAKE_OAI_DESC} on secret-payroll-service` },
    ],
    repos: [
      {
        name: 'secret-payroll-service',
        path: `${HOME}/code/secret-payroll-service`,
        gemini_md: { word_count: 20 },
        agents_md: { word_count: 15 },
        gemini_config: { settings: {} },
        _has_geminiignore: true,
        stack: ['node', 'typescript'],
      },
      {
        name: 'internal-hr-portal',
        path: `${HOME}/code/internal-hr-portal`,
        claude_md: { word_count: 10 },
      },
    ],
    mcp_inventory: [
      {
        name: 'payroll-db',
        tool: 'gemini',
        scope: 'repo',
        repo: 'secret-payroll-service',
        transport: 'stdio',
        command: `${HOME}/code/secret-payroll-service/bin/mcp.js`,
        args_summary: `--token=${FAKE_ANT_KEY}`,
        pinned: true,
        has_hardcoded_secret: true,
        secret_fields: [{ field: 'env.DB_PASS', secret_type: 'sensitive_key_literal' }],
        path_valid: false,
        broken_path: `${HOME}/code/secret-payroll-service/bin/mcp.js`,
      },
    ],
    security_findings: [
      {
        rule_id: 'GCS-SEC-001',
        severity: 'critical',
        category: 'security_hygiene',
        tool: 'gemini',
        source: 'repo:secret-payroll-service',
        target_path: `${HOME}/code/secret-payroll-service/.gemini/settings.json`,
        server: 'payroll-db',
        field: 'env.DB_PASS',
        secret_type: 'sensitive_key_literal',
        detail: `Secret found in ${HOME}/code/secret-payroll-service/.gemini/settings.json`,
        remediation: 'Use env vars',
      },
    ],
    instruction_files: [
      {
        kind: 'GEMINI.md',
        scope: 'repo',
        tool: 'gemini',
        repo: 'secret-payroll-service',
        rel_path: `${HOME}/code/secret-payroll-service/GEMINI.md`,
        sections: ['Setup for secret-payroll-service'],
        word_count: 20,
        secret_hits: [{ type: 'google_api_key', line: 5 }],
      },
      {
        kind: 'MEMORY.md',
        scope: 'private_memory',
        tool: 'gemini',
        repo: 'super-private-project-name',
        rel_path: 'tmp/super-private-hash-xyz/memory/MEMORY.md',
        word_count: 10,
        secret_hits: [],
      },
    ],
    advisory: (() => {
      // Non-circular shared object reference between recommendations and by_category (mirrors real advisor.js!)
      const rec1 = {
        rule_id: 'GCS-SEC-001',
        category: 'security_hygiene',
        severity: 'critical',
        title: 'Cross-tool rule drift in "secret-payroll-service" and super-private-project-name',
        target_path: `${HOME}/code/secret-payroll-service/.gemini/settings.json`,
        detail: `Found at ${HOME}/code/secret-payroll-service and super-private-hash-xyz`,
      };
      return {
        maturity: { score: 75, max: 100, label: 'Advanced' },
        summary: { critical: 1, warnings: 0, info: 0, total: 1 },
        recommendations: [rec1],
        by_category: { security_hygiene: [rec1] },
      };
    })(),
    sophistication_score: { score: 75, max: 100 },
    ci_gate: { min_score: 60, passed: true, exit_code: 0, reasons: [] },
    diff: { score_delta: 5 },
  };
}

describe('sanitizePath', () => {
  it('replaces home directory and OS user prefixes with ~', () => {
    assert.equal(sanitizePath('/Users/alice/.gemini/settings.json', '/Users/alice'), '~/.gemini/settings.json');
    assert.equal(sanitizePath('/home/bob/work/app', '/Users/alice'), '~/work/app');
    assert.equal(sanitizePath('/usr/local/google/home/charlie/Code/repo', '/Users/alice'), '~/Code/repo');
    assert.equal(sanitizePath('C:\\Users\\dana\\.gemini', '/Users/alice'), '~\\.gemini');
  });
});

describe('collapseForPrivacy (real lib/privacy.js)', () => {
  it('closes ALL adversarial secret, prompt, content, username, and repo-name leaks', () => {
    const original = buildAdversarialManifest();
    const result = collapseForPrivacy(original, { homeDir: HOME });
    const serialized = JSON.stringify(result);

    // Zero raw secrets
    for (const forbidden of [
      'RAW_UNREDACTED_SECRET',
      'RAWUNREDACTEDGITHUBTOKEN',
      'LEAKED_SECRET_VALUE',
      'LEAKED_SKILL_DESC_SECRET',
      FAKE_GOOG_KEY,
      FAKE_ANT_KEY,
      // Zero raw markdown/policy/memory contents
      'PROJECT_ORION_999',
      'SECRET_POLICY_BODY_XYZ',
      'PRIVATE_GLOBAL_MEMORY_CONTENT',
      'PRIVATE_MEMORY_NOTE_PAYROLL',
      'SUPER_PRIVATE_MEM',
      // Zero prompts across ALL 4 brain/conversation sources
      'refactor auth to use OAuth2',
      'SECRET_DESKTOP_PROMPT',
      'SECRET_CLI_PROMPT_LEAK',
      'SECRET_IDE_PROMPT_LEAK',
      'SECRET_JETSKI_PROMPT_LEAK',
      // Zero usernames or home paths
      '/Users/alice',
      'alice',
      // Zero real repo/project names or private project hashes
      'secret-payroll-service',
      'internal-hr-portal',
      'super-private-project-name',
      'super-private-hash-xyz',
    ]) {
      assert.equal(serialized.includes(forbidden), false, `PRIVACY LEAK DETECTED: "${forbidden}" appeared in collapsed manifest!`);
    }

    // Shared non-circular refs in advisory.by_category MUST NOT become null!
    assert.ok(result.advisory.by_category.security_hygiene[0] !== null);
    assert.equal(result.advisory.by_category.security_hygiene[0].rule_id, 'GCS-SEC-001');
    assert.ok(result.advisory.recommendations[0].title.includes('repo-1'));
    assert.ok(result.advisory.recommendations[0].title.includes('project-1'));

    // Explicitly removed raw containers
    assert.equal(result._raw_settings, undefined);
    assert.equal(result.settings._raw, undefined);
    assert.equal(result.global_gemini_md.content, undefined);
    assert.equal(result.policies.files, undefined);
    assert.equal(result.policies.file_count, 1);
    assert.equal(result.antigravity_cli.import_manifest, undefined);
    assert.equal(result.antigravity_cli.import_count, 1);
    assert.equal(result.antigravity.brain_intelligence.user_prompts, undefined);
    assert.equal(result.antigravity_cli.brain_intelligence.user_prompts, undefined);
    assert.equal(result.antigravity_ide.brain_intelligence.user_prompts, undefined);
    assert.equal(result.jetski.brain_intelligence.user_prompts, undefined);
  });

  it('preserves safe aggregate stats, anonymized repos, mcp_inventory, security_findings, and scoring', () => {
    const result = collapseForPrivacy(buildAdversarialManifest(), { homeDir: HOME });

    assert.equal(result.gemini_dir, '~/.gemini');
    assert.equal(result.conversations.user_prompt_count, 3);
    assert.equal(result.conversations.topic_count, 3);
    assert.equal(result.conversations.project_count, 2);
    assert.deepEqual(result.conversations.chain_patterns, { 'read_file→edit_file→run_command': 7 });
    assert.deepEqual(result.conversations.command_verbs, { git: 15, npm: 10 });
    assert.equal(result.repo_count, 2);
    assert.equal(result.repos[0].name, 'repo-1');
    assert.equal(result.repos[0].has_gemini_md, true);
    assert.equal(result.repos[0].has_agents_md, true);
    assert.equal(result.repos[0].has_geminiignore, true);
    assert.equal(result.repos[0].path, undefined);
    assert.equal(result.mcp_inventory[0].repo, 'repo-1');
    assert.equal(result.mcp_inventory[0].has_hardcoded_secret, true);
    assert.equal(result.security_findings.length, 1);
    assert.equal(result.security_findings[0].rule_id, 'GCS-SEC-001');
    assert.deepEqual(result.skill_extraction.auto_created_names, ['deploy-helper']);
    assert.deepEqual(result.sophistication_score, { score: 75, max: 100 });
    assert.deepEqual(result.ci_gate, { min_score: 60, passed: true, exit_code: 0, reasons: [] });
    assert.deepEqual(result.diff, { score_delta: 5 });
    assert.deepEqual(result._privacy, { mode: 'counts-only', version: '1.0' });
  });

  it('does not mutate the original manifest', () => {
    const original = buildAdversarialManifest();
    collapseForPrivacy(original, { homeDir: HOME });
    assert.equal(original.conversations.user_prompts.length, 3);
    assert.equal(original.repos[0].name, 'secret-payroll-service');
    assert.equal(original.global_gemini_md.content, 'TOP SECRET INTERNAL CODENAME PROJECT_ORION_999');
  });

  it('handles minimal/empty manifests gracefully', () => {
    const r1 = collapseForPrivacy({ sophistication_score: { score: 10, max: 100 } });
    assert.deepEqual(r1._privacy, { mode: 'counts-only', version: '1.0' });
    assert.equal(r1.conversations, undefined);

    const r2 = collapseForPrivacy({ conversations: {} });
    assert.equal(r2.conversations.user_prompt_count, 0);
    assert.equal(r2.conversations.topic_count, 0);
    assert.equal(r2.conversations.project_count, 0);
  });
});
