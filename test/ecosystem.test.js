/** Tests for AI Tool Ecosystem scanners (v4.0 — 15+ ecosystems & deep repo configs) */
'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {
  scanAntigravity,
  scanAntigravityFlavor,
  scanJetski,
  scanAgentsHub,
  scanClaude,
  scanContinue,
  scanWindsurf,
  scanJetBrains,
  scanOpenCode,
  scanCursor,
  scanCodex,
  scanCopilot,
  scanClineRoo,
  scanZed,
  scanAider,
  scanRepos,
  parseSkillsDir,
} = require('../lib/scanners');

let tmpDir;

function mkdirp(p) { fs.mkdirSync(p, { recursive: true }); }
function writeFile(p, txt) { mkdirp(path.dirname(p)); fs.writeFileSync(p, txt); }
function writeJSON(p, obj) { writeFile(p, JSON.stringify(obj)); }

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecosystem-test-'));
});

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('parseSkillsDir', () => {
  it('returns empty array for nonexistent dir', () => {
    assert.deepEqual(parseSkillsDir(path.join(tmpDir, 'no-exist'), 'test'), []);
  });

  it('parses SKILL.md frontmatter with correct source tag and lint fields', () => {
    const sdir = path.join(tmpDir, 'shared-skills');
    writeFile(path.join(sdir, 'my-skill', 'SKILL.md'),
      '---\nname: my-skill\ndescription: Does cool things\n---\n# Steps\nDo stuff.');
    writeFile(path.join(sdir, 'my-skill', 'helper.sh'), '#!/bin/bash');
    const result = parseSkillsDir(sdir, 'custom-source');
    assert.equal(result.length, 1);
    assert.equal(result[0].name, 'my-skill');
    assert.equal(result[0].source, 'custom-source');
    assert.equal(result[0].source_tool, 'custom-source');
    assert.equal(result[0].description, 'Does cool things');
    assert.equal(result[0].file_count, 2);
    assert.equal(result[0].frontmatter_valid, true);
  });

  it('skips hidden directories', () => {
    const sdir = path.join(tmpDir, 'hidden-skills');
    mkdirp(path.join(sdir, '.hidden-skill'));
    writeFile(path.join(sdir, 'visible-skill', 'SKILL.md'), '---\nname: visible-skill\n---');
    const result = parseSkillsDir(sdir, 'test');
    assert.equal(result.length, 1);
    assert.equal(result[0].name, 'visible-skill');
  });
});

describe('scanAntigravity, scanAntigravityFlavor & scanJetski', () => {
  it('returns found:false when antigravity dir missing', () => {
    const gdir = path.join(tmpDir, 'no-antigravity');
    mkdirp(gdir);
    assert.equal(scanAntigravity(gdir).found, false);
  });

  it('discovers brain conversations, skills, MCP servers, and excludes .lock from knowledge_items', () => {
    const gdir = path.join(tmpDir, 'with-antigravity');
    const agDir = path.join(gdir, 'antigravity');
    writeFile(path.join(agDir, 'skills', 'stop-slop', 'SKILL.md'), '---\nname: stop-slop\ndescription: Clean prose\n---');
    mkdirp(path.join(agDir, 'brain', 'conv-aaa-111'));
    mkdirp(path.join(agDir, 'brain', 'conv-bbb-222'));
    writeJSON(path.join(agDir, 'mcp_config.json'), {
      mcpServers: {
        'cloud-run': { command: 'npx', args: ['-y', '@gcp/cloud-run-mcp@1.0.0'] },
        'workspace': { command: 'npx', args: ['-y', 'unpinned-pkg'] },
      },
    });
    writeFile(path.join(agDir, 'knowledge', 'knowledge.lock'), '');
    mkdirp(path.join(agDir, 'knowledge', 'item-1'));

    const collector = { mcpInventory: [], securityFindings: [] };
    const result = scanAntigravity(gdir, collector);
    assert.equal(result.found, true);
    assert.equal(result.skills.length, 1);
    assert.equal(result.brain_conversations, 2);
    assert.deepEqual(result.mcp_servers, ['cloud-run', 'workspace']);
    assert.equal(result.knowledge_items, 1); // excludes knowledge.lock!
    assert.equal(collector.mcpInventory.length, 2);
    assert.ok(collector.securityFindings.some(f => f.rule_id === 'GCS-SEC-004' && f.server === 'workspace'));
  });

  it('scans CLI flavor with project tags, tool_chains, --chat-days filtering, and transcript_full fallback', () => {
    const gdir = path.join(tmpDir, 'cli-flavor-v4');
    const cliDir = path.join(gdir, 'antigravity-cli');
    const now = Date.now();
    const recentTs = new Date(now - 1 * 86400000).toISOString();
    const oldTs = new Date(now - 90 * 86400000).toISOString();

    mkdirp(path.join(cliDir, 'plugins', 'superpowers'));
    mkdirp(path.join(cliDir, 'plugins', 'maestro'));
    writeJSON(path.join(cliDir, 'cache', 'projects.json'), { '/work/alpha-app': 'conv-111' });

    const logsDir = path.join(cliDir, 'brain', 'conv-111', '.system_generated', 'logs');
    writeFile(path.join(logsDir, 'transcript_full.jsonl'), [
      JSON.stringify({ type: 'USER_INPUT', created_at: oldTs, content: '<USER_REQUEST>\nold request ignored\n</USER_REQUEST>' }),
      JSON.stringify({ type: 'USER_INPUT', created_at: recentTs, content: '<USER_REQUEST>\nfix the scanner tests\n</USER_REQUEST>' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: recentTs, tool_calls: [{ name: 'read_file' }, { name: 'edit_file' }, { name: 'run_command' }] }),
    ].join('\n'));

    const res = scanAntigravityFlavor(gdir, 'antigravity-cli', { chatDays: 7 });
    assert.equal(res.found, true);
    assert.deepEqual(res.plugins, ['maestro', 'superpowers']); // deterministically sorted!
    assert.equal(res.brain_intelligence.user_prompt_count, 1);
    assert.equal(res.brain_intelligence.user_prompts[0].project, 'alpha-app');
    assert.equal(res.brain_intelligence.tool_chains.length, 1);
    assert.equal(res.brain_intelligence.chain_patterns['read_file→edit_file→run_command'], 1);
  });

  it('scans Jetski and ~/.agents/skills hub', () => {
    const home = path.join(tmpDir, 'jetski-hub-home');
    const gdir = path.join(home, '.gemini');
    writeFile(path.join(gdir, 'jetski', 'builtin', 'skills', 'gen-ui', 'SKILL.md'), '---\nname: gen-ui\ndescription: UI\n---');
    writeFile(path.join(gdir, 'config', 'skills', 'custom-sk', 'SKILL.md'), '---\nname: custom-sk\ndescription: Custom\n---');
    writeFile(path.join(home, '.agents', 'skills', 'universal-sk', 'SKILL.md'), '---\nname: universal-sk\ndescription: Hub\n---');

    const jk = scanJetski(gdir);
    assert.equal(jk.found, true);
    assert.equal(jk.skills.length, 2);

    const hub = scanAgentsHub(home);
    assert.equal(hub.found, true);
    assert.equal(hub.skills.length, 1);
    assert.equal(hub.skills[0].name, 'universal-sk');
  });
});

describe('scanClaude (deepened)', () => {
  it('extracts settings, hooks, dangerous permissions, agents, commands, rules, and ~/.claude.json MCPs', () => {
    const home = path.join(tmpDir, 'claude-deep');
    writeFile(path.join(home, '.claude', 'CLAUDE.md'), '# Claude Global\nUse vitest.');
    writeFile(path.join(home, '.claude', 'skills', 'tdd', 'SKILL.md'), '---\nname: tdd\ndescription: TDD\n---');
    writeFile(path.join(home, '.claude', 'agents', 'auditor.md'), '---\nname: auditor\nmodel: sonnet\n---');
    writeFile(path.join(home, '.claude', 'commands', 'review.md'), '# Review');
    writeFile(path.join(home, '.claude', 'rules', 'security.md'), '# Security rules');
    writeJSON(path.join(home, '.claude', 'settings.json'), {
      model: 'claude-sonnet-4-6',
      hooks: { PreToolUse: [{ command: 'echo check' }] },
      permissions: { defaultMode: 'bypassPermissions', allow: ['Bash(*)'], deny: [] },
      enabledPlugins: { 'my-plugin': true, 'off-plugin': false },
    });
    writeJSON(path.join(home, '.claude.json'), {
      mcpServers: {
        linear: { command: 'npx', args: ['-y', '@linear/mcp@1.0.0'], env: { LINEAR_KEY: 'lin_api_abcdefghijklmnopqrstuvwxyz1234' } },
      },
    });

    const collector = { mcpInventory: [], securityFindings: [], instructionFiles: [] };
    const res = scanClaude(home, collector);
    assert.equal(res.found, true);
    assert.equal(res.skills.length, 1);
    assert.equal(res.agents.length, 1);
    assert.deepEqual(res.commands, ['review']);
    assert.equal(res.rules.length, 1);
    assert.deepEqual(res.mcp_servers, ['linear']);
    assert.equal(res.hooks.total_events, 1);
    assert.equal(res.settings.permissions.has_bypass_permissions, true);
    assert.equal(res.settings.permissions.has_wildcard_bash, true);
    assert.deepEqual(res.settings.enabled_plugins, ['my-plugin']);
    assert.ok(collector.securityFindings.some(f => f.rule_id === 'GCS-SEC-001' && f.server === 'linear'));
    assert.ok(collector.securityFindings.some(f => f.rule_id === 'GCS-SEC-006' && f.severity === 'critical' && f.title));
    assert.ok(collector.securityFindings.some(f => f.rule_id === 'GCS-SEC-006' && f.severity === 'warning' && f.title));
  });
});

describe('deepened Continue, Windsurf, JetBrains (Linux/Junie), and OpenCode', () => {
  it('scans Continue skills, rules, and config.json MCPs', () => {
    const home = path.join(tmpDir, 'continue-v4');
    writeFile(path.join(home, '.continue', 'skills', 'gccli', 'SKILL.md'), '---\nname: gccli\n---');
    writeFile(path.join(home, '.continue', 'rules', 'style.md'), '# Style');
    writeJSON(path.join(home, '.continue', 'config.json'), {
      models: [{ title: 'm1' }],
      experimental: { modelContextProtocolServers: [{ name: 'docs', transport: { command: 'npx', args: ['docs-mcp@1.0.0'] } }] },
    });
    const res = scanContinue(home);
    assert.equal(res.found, true);
    assert.equal(res.skills.length, 1);
    assert.deepEqual(res.rules, ['style.md']);
    assert.deepEqual(res.mcp_servers, ['docs']);
  });

  it('scans Windsurf skills, mcp_config.json, and global_rules.md', () => {
    const home = path.join(tmpDir, 'windsurf-v4');
    writeFile(path.join(home, '.codeium', 'windsurf', 'skills', 'gsap', 'SKILL.md'), '---\nname: gsap\n---');
    writeJSON(path.join(home, '.codeium', 'windsurf', 'mcp_config.json'), { mcpServers: { db: { command: 'npx', args: ['db@1.0.0'] } } });
    writeFile(path.join(home, '.codeium', 'windsurf', 'memories', 'global_rules.md'), '# Global Rules\nBe concise.');
    const res = scanWindsurf(home);
    assert.equal(res.found, true);
    assert.deepEqual(res.mcp_servers, ['db']);
    assert.equal(res.global_rules.found, true);
  });

  it('scans JetBrains on Linux paths and Junie guidelines/MCP', () => {
    const home = path.join(tmpDir, 'jb-linux-v4');
    writeFile(path.join(home, '.config', 'JetBrains', 'Air', 'rules', 'std.md'), '# Rules');
    writeFile(path.join(home, '.junie', 'guidelines.md'), '# Junie Guide');
    writeJSON(path.join(home, '.junie', 'mcp', 'mcp.json'), { mcpServers: { jmcp: { command: 'node', args: ['x.js'] } } });
    const res = scanJetBrains(home);
    assert.equal(res.found, true);
    assert.deepEqual(res.rules, ['std.md']);
    assert.equal(res.junie.found, true);
    assert.deepEqual(res.junie.mcp_servers, ['jmcp']);
  });

  it('scans OpenCode from XDG ~/.config/opencode/opencode.json without cwd leakage', () => {
    const home = path.join(tmpDir, 'oc-xdg-v4');
    writeJSON(path.join(home, '.config', 'opencode', 'opencode.json'), {
      mcp: { srv: { type: 'local', command: ['npx', '-y', 'srv@1.2.3'] } },
      tools: { foo: true },
    });
    const res = scanOpenCode(home);
    assert.equal(res.found, true);
    assert.deepEqual(res.config.mcp_servers, ['srv']);
    assert.equal(scanOpenCode(path.join(tmpDir, 'empty-oc-home')).found, false);
  });
});

describe('new modern ecosystems (Cursor, Codex, Copilot, Cline/Roo, Zed, Aider)', () => {
  it('scans Cursor (~/.cursor)', () => {
    const home = path.join(tmpDir, 'cursor-home');
    writeJSON(path.join(home, '.cursor', 'mcp.json'), { mcpServers: { figma: { url: 'https://mcp.figma.com' } } });
    writeFile(path.join(home, '.cursor', 'rules', 'ts.mdc'), '---\nalwaysApply: true\nglobs: "*.ts"\n---\nUse strict TS.');
    const res = scanCursor(home);
    assert.equal(res.found, true);
    assert.deepEqual(res.mcp_servers, ['figma']);
    assert.equal(res.rules.length, 1);
    assert.equal(res.rules[0].always_apply, true);
  });

  it('scans Codex CLI (~/.codex) and flags dangerous approval+sandbox combo', () => {
    const home = path.join(tmpDir, 'codex-home');
    writeFile(path.join(home, '.codex', 'config.toml'), `
model = "o4-mini"
approval_policy = "never"
sandbox_mode = "danger-full-access"

[mcp_servers.sentry]
command = "npx"
args = ["-y", "@sentry/mcp-server"]
`);
    writeFile(path.join(home, '.codex', 'AGENTS.md'), '# Codex Rules');
    const collector = { mcpInventory: [], securityFindings: [], instructionFiles: [] };
    const res = scanCodex(home, collector);
    assert.equal(res.found, true);
    assert.equal(res.model, 'o4-mini');
    assert.deepEqual(res.mcp_servers, ['sentry']);
    assert.equal(res.agents_md.found, true);
    assert.ok(collector.securityFindings.some(f => f.rule_id === 'GCS-SEC-006' && f.tool === 'codex' && f.title));
    assert.ok(collector.securityFindings.some(f => f.rule_id === 'GCS-SEC-004' && f.server === 'sentry'));
  });

  it('scans Copilot/VS Code, Cline/Roo, Zed, and Aider', () => {
    const home = path.join(tmpDir, 'all-new-tools');
    writeJSON(path.join(home, '.config', 'Code', 'User', 'mcp.json'), { servers: { gh: { command: 'npx', args: ['gh@1.0.0'] } } });
    writeJSON(path.join(home, '.config', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json'), {
      mcpServers: { clineSrv: { command: 'npx', args: ['c@1.0.0'] } },
    });
    writeJSON(path.join(home, '.config', 'zed', 'settings.json'), {
      agent: { default_model: { model: 'claude-sonnet' } },
      context_servers: { zedMcp: { command: { path: 'npx', args: ['z@1.0.0'] } } },
    });
    writeFile(path.join(home, '.aider.conf.yml'), 'model: sonnet\nauto-commits: false\n');

    const cop = scanCopilot(home);
    assert.equal(cop.found, true);
    assert.deepEqual(cop.mcp_servers, ['gh']);

    const cr = scanClineRoo(home);
    assert.equal(cr.found, true);
    assert.equal(cr.has_cline, true);
    assert.deepEqual(cr.mcp_servers, ['clineSrv']);

    const zed = scanZed(home);
    assert.equal(zed.found, true);
    assert.equal(zed.default_model, 'claude-sonnet');
    assert.deepEqual(zed.mcp_servers, ['zedMcp']);

    const aider = scanAider(home);
    assert.equal(aider.found, true);
    assert.equal(aider.model, 'sonnet');
  });
});

describe('deepened scanRepos (multi-tool repo configs + stack detection)', () => {
  it('scans AGENTS.md, .mcp.json, Cursor, Copilot, Cline, Windsurf, Junie, Claude, and stack indicators', () => {
    const repo = path.join(tmpDir, 'mega-repo');
    writeJSON(path.join(repo, 'package.json'), { name: 'mega' });
    writeFile(path.join(repo, 'tsconfig.json'), '{}');
    writeFile(path.join(repo, 'Dockerfile'), 'FROM node:20');
    writeFile(path.join(repo, 'AGENTS.md'), '# Agents\nUse pnpm.');
    writeJSON(path.join(repo, '.mcp.json'), { mcpServers: { local: { command: 'npx', args: ['-y', 'pkg@1.0.0'] } } });
    writeFile(path.join(repo, '.cursor', 'rules', 'api.mdc'), '---\nalwaysApply: true\n---\nAPI rules.');
    writeFile(path.join(repo, '.github', 'copilot-instructions.md'), '# Copilot');
    writeJSON(path.join(repo, '.vscode', 'mcp.json'), { servers: { vs: { url: 'https://mcp.example.com' } } });
    writeFile(path.join(repo, '.clinerules'), '# Cline rules');
    writeFile(path.join(repo, '.windsurfrules'), '# Windsurf rules');
    writeFile(path.join(repo, '.junie', 'guidelines.md'), '# Junie');
    writeFile(path.join(repo, '.claude', 'rules', 'arch.md'), '# Arch');

    const collector = { mcpInventory: [], securityFindings: [], instructionFiles: [] };
    const [r] = scanRepos([repo], collector);
    assert.ok(r.stack.includes('node'));
    assert.ok(r.stack.includes('typescript'));
    assert.ok(r.stack.includes('docker'));
    assert.ok(r.agents_md);
    assert.deepEqual(r.mcp_json.mcp_servers, ['local']);
    assert.equal(r.cursor_config.rules.length, 1);
    assert.equal(r.copilot_config.has_instructions, true);
    assert.deepEqual(r.copilot_config.mcp_servers, ['vs']);
    assert.deepEqual(r.cline_config.rules, ['.clinerules']);
    assert.deepEqual(r.windsurf_config.rules, ['.windsurfrules']);
    assert.equal(r.junie_config.has_guidelines, true);
    assert.deepEqual(r.claude_config.rules, ['arch.md']);
    assert.ok(r.instruction_files.length >= 6);
    assert.equal(collector.mcpInventory.length, 2);
  });
});
