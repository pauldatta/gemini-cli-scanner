/** Tests for lib/scanners.js — uses temp fixtures */
'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {
  scanSettings,
  scanCommands,
  scanGeminiMd,
  scanSkills,
  scanAgents,
  scanExtensions,
  scanPolicies,
  scanConversations,
  scanMemoryTiers,
  scanSkillExtraction,
  scanAdminPolicies,
  detectDuplicateMcps,
  stripJsonc,
  stripMarkdownCode,
  extractBrokenRefs,
  extractCommandVerb,
  scanAntigravityFlavor,
} = require('../lib/scanners');

let tmpDir;

function mkdirp(p) { fs.mkdirSync(p, { recursive: true }); }
function writeJSON(p, obj) { mkdirp(path.dirname(p)); fs.writeFileSync(p, JSON.stringify(obj)); }
function writeFile(p, txt) { mkdirp(path.dirname(p)); fs.writeFileSync(p, txt); }

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scanner-test-'));
});

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('scanSettings (v4 — no _raw, security_flags, hooks_summary, mcp_governance)', () => {
  it('returns found:false when no settings.json', () => {
    const gdir = path.join(tmpDir, 'empty-gemini');
    mkdirp(gdir);
    assert.equal(scanSettings(gdir).found, false);
  });

  it('emits structured flags without _raw and collects pre-redaction MCP security findings', () => {
    const gdir = path.join(tmpDir, 'settings-v4');
    const fakeGh = 'ghp' + '_abcdefghijklmnopqrstuvwxyz1234567890';
    writeJSON(path.join(gdir, 'settings.json'), {
      mcpServers: {
        leakyServer: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: {
            GITHUB_TOKEN: fakeGh,
            SAFE_TOKEN: '${MY_GITHUB_TOKEN}',
          },
        },
        brokenServer: {
          command: 'node',
          args: ['/nonexistent/path/to/mcp-server.js'],
        },
      },
      mcp: { allowed: ['leakyServer'], excluded: ['badServer'] },
      tools: { exclude: ['ShellTool'] },
      security: { disableYoloMode: false, enablePermanentToolApproval: true, auth: { selectedType: 'oauth-personal' } },
      hooksConfig: { enabled: false },
      hooks: {
        BeforeTool: [{ command: 'echo before' }],
        AfterTool: [{ command: 'echo after1' }, { command: 'echo after2' }],
      },
      model: { default: 'gemini-3-flash-preview' },
      experimental: { grounding: true },
    });

    const collector = { mcpInventory: [], securityFindings: [], instructionFiles: [], homeDir: tmpDir };
    const result = scanSettings(gdir, collector);

    assert.equal(result.found, true);
    // CRITICAL INVARIANT: _raw MUST NOT exist!
    assert.equal('_raw' in result, false);
    assert.match(result.mcp_servers.leakyServer.env.GITHUB_TOKEN, /\[REDACTED-/);
    assert.equal(result.mcp_servers.leakyServer.env.SAFE_TOKEN, '${MY_GITHUB_TOKEN}');

    assert.equal(result.security_flags.auto_accept, true);
    assert.equal(result.security_flags.has_mcp_allowlist, true);
    assert.equal(result.security_flags.mcp_allowed_count, 1);
    assert.equal(result.security_flags.has_mcp_denylist, true);
    assert.equal(result.security_flags.mcp_excluded_count, 1);
    assert.equal(result.security_flags.has_tools_exclude, true);
    assert.equal(result.security_flags.tools_exclude_count, 1);
    assert.equal(result.hooks_summary.total_events, 2);
    assert.equal(result.hooks_summary.hook_count, 3);
    assert.equal(result.hooks_summary.enabled, false);
    assert.equal(result.hooks_summary.disabled, true);
    assert.deepEqual(result.hooks_summary.events, ['AfterTool', 'BeforeTool']);
    assert.deepEqual(result.mcp_governance.allowed, ['leakyServer']);

    // Pre-redaction inventory & findings (never expose raw secret!)
    assert.equal(collector.mcpInventory.length, 2);
    const leaky = collector.mcpInventory.find(i => i.name === 'leakyServer');
    assert.equal(leaky.has_hardcoded_secret, true);
    assert.equal(leaky.pinned, false);
    assert.equal(leaky.unpinned_reason, 'unpinned_npx');
    assert.equal(leaky.secret_fields.length, 1); // SAFE_TOKEN ${VAR} is NOT flagged!
    assert.equal(leaky.secret_fields[0].field, 'env.GITHUB_TOKEN');

    const broken = collector.mcpInventory.find(i => i.name === 'brokenServer');
    assert.equal(broken.path_valid, false);
    assert.equal(broken.broken_path, '/nonexistent/path/to/mcp-server.js');

    assert.ok(collector.securityFindings.some(f => f.rule_id === 'GCS-SEC-001'));
    assert.ok(collector.securityFindings.some(f => f.rule_id === 'GCS-SEC-004' && f.category === 'security_hygiene' && f.title));
    assert.ok(collector.securityFindings.some(f => f.rule_id === 'GCS-SEC-005' && f.category === 'security_hygiene' && f.title));
    assert.equal(JSON.stringify(collector).includes(fakeGh), false);
  });

  it('detects duplicate conflicting MCP servers across tools', () => {
    const inv = [
      { name: 'github', tool: 'gemini', scope: 'global', transport: 'stdio', command: 'npx', args_summary: '-y pkg@1.0.0' },
      { name: 'github', tool: 'claude', scope: 'global', transport: 'stdio', command: 'docker', args_summary: 'run gh:2.0' },
    ];
    const findings = [];
    detectDuplicateMcps(inv, findings);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].rule_id, 'GCS-MCP-005');
    assert.ok(findings[0].title);
  });
});

describe('scanCommands', () => {
  it('discovers top-level and namespaced .toml custom commands', () => {
    const gdir = path.join(tmpDir, 'with-commands');
    writeFile(path.join(gdir, 'commands', 'scan.toml'), 'prompt = "scan"');
    writeFile(path.join(gdir, 'commands', 'git', 'commit.toml'), 'prompt = "commit"');
    const res = scanCommands(gdir);
    assert.equal(res.found, true);
    assert.equal(res.count, 2);
    assert.deepEqual(res.names, ['git:commit', 'scan']);
  });
});

describe('scanGeminiMd & instruction_files', () => {
  it('returns found:false when no GEMINI.md', () => {
    const gdir = path.join(tmpDir, 'no-gmd');
    mkdirp(gdir);
    assert.equal(scanGeminiMd(gdir).found, false);
  });

  it('parses GEMINI.md accurately and emits instruction_files metadata', () => {
    const gdir = path.join(tmpDir, 'has-gmd');
    writeFile(
      path.join(gdir, 'GEMINI.md'),
      '\n# My Rules\n\nUse npm and node --test.\nSee [missing](./does-not-exist.md).\n\n## Code Style\n\nUse strict mode.\n'
    );
    const collector = { instructionFiles: [], securityFindings: [] };
    const result = scanGeminiMd(gdir, collector);
    assert.equal(result.found, true);
    assert.ok(result.sections.includes('My Rules'));
    assert.ok(result.sections.includes('Code Style'));
    assert.equal(collector.instructionFiles.length, 1);
    const inf = collector.instructionFiles[0];
    assert.equal(inf.kind, 'GEMINI.md');
    assert.equal(inf.scope, 'global');
    assert.ok(inf.est_tokens > 0);
    assert.ok(inf.broken_refs.includes('./does-not-exist.md'));
    assert.ok(inf.directives.pkg_managers.includes('npm'));
    assert.ok(inf.directives.test_runners.includes('node --test'));
  });

  it('emits GCS-SEC-002 when an instruction file contains a literal secret', () => {
    const gdir = path.join(tmpDir, 'gmd-with-secret');
    const fakeKey = 'AIza' + 'SyDabc123xyz789_ABCDEFGHIJKLMNOPQRS';
    writeFile(path.join(gdir, 'GEMINI.md'), `# Rules\nAPI=${fakeKey}\n`);
    const collector = { instructionFiles: [], securityFindings: [] };
    scanGeminiMd(gdir, collector);
    assert.ok(collector.securityFindings.some(f => f.rule_id === 'GCS-SEC-002' && f.title));
  });
});

describe('scanSkills (extended lint metadata + symlink safety)', () => {
  it('returns empty array when no skills dir', () => {
    const gdir = path.join(tmpDir, 'no-skills');
    mkdirp(gdir);
    assert.deepEqual(scanSkills(gdir), []);
  });

  it('extracts extended lint metadata, detects broken refs and tool lock-in, and flags dangling symlinks', () => {
    const gdir = path.join(tmpDir, 'with-skills-v4');
    const skillDir = path.join(gdir, 'skills', 'my-skill');
    writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: my-skill\ndescription: Does things\n---\n\n# Instructions\nCall Bash and Read tools.\nSee [guide](references/missing.md).\n\n## Gotchas\n- Watch out\n\n## Validation\n- Run tests\n'
    );
    writeFile(path.join(skillDir, 'scripts', 'helper.sh'), '#!/bin/bash\necho hi');
    mkdirp(path.join(skillDir, 'references'));
    // Add a dangling symlink
    fs.symlinkSync(path.join(tmpDir, 'totally-nonexistent-skill'), path.join(gdir, 'skills', 'broken-link'));

    const collector = { securityFindings: [] };
    const result = scanSkills(gdir, collector);
    assert.equal(result.length, 1);
    const sk = result[0];
    assert.equal(sk.name, 'my-skill');
    assert.equal(sk.source_tool, 'gemini');
    assert.equal(sk.has_skill_md, true);
    assert.equal(sk.frontmatter_valid, true);
    assert.equal(sk.frontmatter_name, 'my-skill');
    assert.equal(sk.has_references_dir, true);
    assert.equal(sk.has_scripts_dir, true);
    assert.ok(sk.line_count > 5);
    assert.ok(sk.est_tokens > 0);
    assert.deepEqual(sk.broken_local_refs, ['references/missing.md']);
    assert.ok(sk.tool_refs.includes('Bash'));
    assert.ok(sk.tool_refs.includes('Read'));
    assert.equal(sk._has_gotchas, true);
    assert.equal(sk._has_validation, true);
    assert.ok(collector.securityFindings.some(f => f.rule_id === 'GCS-SKL-014' && f.title));
  });

  it('ignores code blocks, inline code, URI schemes, placeholders, and google3/depot paths while flagging real broken refs (GCS-SKL-007)', () => {
    const skillDir = path.join(tmpDir, 'ref-hygiene-skill');
    mkdirp(path.join(skillDir, 'references'));
    writeFile(path.join(skillDir, 'references', 'exists.md'), '# Existing doc');

    const md = [
      '---',
      'name: ref-hygiene',
      'description: Tests markdown reference hygiene. Use when validating links.',
      '---',
      '',
      'Valid local ref: [exists](references/exists.md)',
      'Bare placeholders: [text](url) [text](URL) ![alt](image_path) [a](link) [b](path)',
      'Custom URI schemes: [rea](customization://rea) [ext](vscode://ext/id) [conv](conversation://abc) [mail](mailto:a@b.com)',
      'Anchors & templates: [top](#section) [tpl](<path/to/file.md>) [var]({file}) [env](${SKILL_DIR}/run.sh)',
      'Google3 / depot paths: [gdocs](google3/learning/gemini/agents/skills/gdocs/SKILL.md) [depot](//depot/google3/foo/bar.md)',
      'Inline code spans: `[Auth Module](entities/auth_module.md)` and ``[fake](scripts/inline.sh)`` and `@inline/fake.md`',
      '',
      '```markdown',
      'Fenced backticks: [nope](references/in-fence.md) @fence/missing.md',
      '```',
      '',
      '~~~markdown',
      'Fenced tildes: [nope2](scripts/in-tilde.sh)',
      '~~~',
      '',
      'Real broken relative refs:',
      '- [missing ref](references/missing.md)',
      '- [missing dot](./local-missing.md)',
      '- [missing parent](../schema.json)',
      '- [missing bare md](foo.md)',
      '- [missing bare py](bar.py)',
      '- [missing bare sh](baz.sh)',
    ].join('\n');

    const broken = extractBrokenRefs(md, skillDir);
    assert.deepEqual(broken.sort(), [
      '../schema.json',
      './local-missing.md',
      'bar.py',
      'baz.sh',
      'foo.md',
      'references/missing.md',
    ]);

    // Same hygiene applies to instruction files (scanGeminiMd)
    const gdir = path.join(tmpDir, 'gmd-ref-hygiene');
    writeFile(path.join(gdir, 'references', 'exists.md'), '# Existing doc');
    writeFile(path.join(gdir, 'GEMINI.md'), md);
    const collector = { instructionFiles: [], securityFindings: [] };
    scanGeminiMd(gdir, collector);
    assert.deepEqual(collector.instructionFiles[0].broken_refs.sort(), [
      '../schema.json',
      './local-missing.md',
      'bar.py',
      'baz.sh',
      'foo.md',
      'references/missing.md',
    ]);
    assert.equal(typeof stripMarkdownCode, 'function');
  });
});

describe('scanAntigravityFlavor command_verbs extraction', () => {
  it('extracts executable command_verbs (zero args) from brain transcript run_command calls', () => {
    const gdir = path.join(tmpDir, 'ag-verbs');
    const logsDir = path.join(gdir, 'antigravity-cli', 'brain', 'conv-1234', '.system_generated', 'logs');
    const lines = [
      JSON.stringify({
        type: 'MODEL',
        created_at: new Date().toISOString(),
        tool_calls: [
          { name: 'run_command', args: { CommandLine: 'gcloud run deploy svc --project=secret' } },
          { name: 'run_command', args: { CommandLine: 'FOO=1 npm test -- --secret=abc' } },
          { name: 'view_file', args: { Path: '/tmp/a' } },
          { name: 'run_command', args: { CommandLine: 'gcloud projects list' } },
        ],
      }),
    ];
    writeFile(path.join(logsDir, 'transcript.jsonl'), lines.join('\n'));

    const res = scanAntigravityFlavor(gdir, 'antigravity-cli');
    assert.equal(res.found, true);
    assert.deepEqual(res.brain_intelligence.command_verbs, { gcloud: 2, npm: 1 });
  });
});

describe('scanAgents & scanExtensions (symlinked extensions)', () => {
  it('discovers real AND symlinked extensions (gemini extensions link .) and their agents', () => {
    const gdir = path.join(tmpDir, 'with-symlink-ext');
    const extTarget = path.join(tmpDir, 'linked-ext-src');
    writeFile(path.join(extTarget, 'agents', 'linked-agent.md'), '---\nname: linked-agent\ndescription: From link\n---\nBody');
    mkdirp(path.join(gdir, 'extensions', 'real-ext'));
    fs.symlinkSync(extTarget, path.join(gdir, 'extensions', 'linked-ext'));

    const exts = scanExtensions(gdir);
    assert.equal(exts.found, true);
    assert.deepEqual(exts.extensions, ['linked-ext', 'real-ext']);

    const agents = scanAgents(gdir);
    assert.equal(agents.length, 1);
    assert.equal(agents[0].name, 'linked-agent');
  });
});

describe('scanPolicies v0.40+ fields', () => {
  it('parses multiline modes, mcpName, denyMessage with #, and dotted tables', () => {
    const gdir = path.join(tmpDir, 'v040-pol');
    const polDir = path.join(gdir, 'policies');
    const toml = `[[rule]]
toolName = "ShellTool"
decision = "deny"
commandPrefix = "rm -rf"
priority = 100
modes = [
  "yolo",
  "plan",
]
mcpName = "my-server"
denyMessage = "Blocked! See ticket #42"
interactive = false
commandRegex = "rm\\s+-rf"
subagent = "code-review"
`;
    writeFile(path.join(polDir, 'safety.toml'), toml);
    const result = scanPolicies(gdir);
    assert.equal(result.found, true);
    const r = result.parsed_rules[0];
    assert.equal(r.toolName, 'ShellTool');
    assert.deepEqual(r.modes, ['yolo', 'plan']);
    assert.equal(r.denyMessage, 'Blocked! See ticket #42');
    assert.equal(r.interactive, false);
    assert.ok(r.commandRegex.includes('rm'));
  });
});

describe('scanConversations (--chat-days fixes, sliding 3-grams, command_verbs)', () => {
  it('filters logs.json AND excludes empty old sessions when --chat-days is set', () => {
    const gdir = path.join(tmpDir, 'conv-chatdays-v4');
    const projDir = path.join(gdir, 'tmp', 'my-project');
    const now = Date.now();
    const recentTs = new Date(now - 1 * 86400000).toISOString();
    const oldTs = new Date(now - 60 * 86400000).toISOString();

    writeJSON(path.join(projDir, 'logs.json'), [
      { type: 'user', message: 'recent prompt', timestamp: recentTs },
      { type: 'user', message: 'ancient prompt', timestamp: oldTs },
    ]);
    // Recent session
    writeFile(
      path.join(projDir, 'chats', 'session-recent.jsonl'),
      [
        JSON.stringify({
          type: 'gemini',
          model: 'gemini-3-flash-preview',
          toolCalls: [
            { name: 'read_file' },
            { name: 'read_file' }, // consecutive repeat should be collapsed in sliding 3-gram
            { name: 'edit_file' },
            { name: 'ShellTool', args: { command: 'NODE_ENV=test npm test -- --secret-arg=123' } },
          ],
          tokens: { input: 100, output: 50, cached: 0, thoughts: 0 },
          timestamp: recentTs,
        }),
      ].join('\n')
    );
    // Old session (should NOT be counted in total_sessions when chatDays=7)
    writeFile(
      path.join(projDir, 'chats', 'session-old.jsonl'),
      JSON.stringify({
        type: 'gemini',
        model: 'gemini-3-flash-preview',
        toolCalls: [{ name: 'old_tool' }],
        timestamp: oldTs,
      })
    );

    const res7 = scanConversations(gdir, { chatDays: 7 });
    assert.equal(res7.total_sessions, 1); // old session NOT counted!
    assert.equal(res7.user_prompt_count, 1); // ancient prompt filtered!
    assert.equal(res7.user_prompts[0].text, 'recent prompt');
    assert.equal(res7.chain_patterns['read_file→edit_file→ShellTool'], 1);
    assert.deepEqual(res7.command_verbs, { npm: 1 }); // ONLY exec name, zero args!
  });

  it('extractCommandVerb strips env vars, wrappers, paths, and args', () => {
    assert.equal(extractCommandVerb('FOO=1 sudo /usr/bin/git push origin main'), 'git');
    assert.equal(extractCommandVerb('pytest tests/ -k auth'), 'pytest');
  });
});

describe('scanMemoryTiers & scanSkillExtraction', () => {
  it('detects memory tiers, resolves project_name, and serializes auto_created_names as Array + stale_lock_paths', () => {
    const gdir = path.join(tmpDir, 'mem-extract-v4');
    writeFile(path.join(gdir, 'GEMINI.md'), '# Rules\n- Always test');
    const projTmp = path.join(gdir, 'tmp', 'hash123');
    writeFile(path.join(projTmp, '.project_root'), '/work/cool-app\n');
    const memDir = path.join(projTmp, 'memory');
    writeFile(path.join(memDir, 'MEMORY.md'), '- Uses Node 20');
    writeJSON(path.join(memDir, '.extraction-state.json'), {
      runHistory: [{ timestamp: '2026-04-01T10:00:00Z', sessionsProcessed: 4, skillsCreated: ['deploy-helper'] }],
    });
    const lockPath = path.join(memDir, '.extraction.lock');
    writeFile(lockPath, '');
    const oldTime = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(lockPath, oldTime, oldTime);

    const mem = scanMemoryTiers(gdir);
    assert.equal(mem.private_projects[0].project_name, 'cool-app');

    const ext = scanSkillExtraction(gdir);
    assert.equal(ext.found, true);
    assert.ok(Array.isArray(ext.auto_created_names)); // NOT a Set!
    assert.deepEqual(ext.auto_created_names, ['deploy-helper']);
    assert.deepEqual(JSON.parse(JSON.stringify(ext)).auto_created_names, ['deploy-helper']);
    assert.equal(ext.stale_lock, true);
    assert.deepEqual(ext.stale_lock_paths, [lockPath]);
  });
});

describe('stripJsonc & scanAdminPolicies', () => {
  it('preserves URLs and `,}` inside JSON strings while removing comments and real trailing commas', () => {
    const raw = `{
      // URL with // and string with ,}
      "url": "https://example.com/path",
      "regex": "foo,}",
      /* block comment */
      "list": [1, 2,],
    }`;
    const parsed = JSON.parse(stripJsonc(raw));
    assert.equal(parsed.url, 'https://example.com/path');
    assert.equal(parsed.regex, 'foo,}');
    assert.deepEqual(parsed.list, [1, 2]);
  });

  it('scanAdminPolicies returns valid structure without crashing', () => {
    const result = scanAdminPolicies();
    assert.ok('found' in result);
    assert.ok(Array.isArray(result.files));
    assert.equal(typeof result.rule_count, 'number');
  });
});
