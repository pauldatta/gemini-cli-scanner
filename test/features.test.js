/** Tests for features: chat-days filter, repo discovery, model chains, suggest clustering & gates */
'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { scanConversations, scanRepos } = require('../lib/scanners');
const { suggestSkills, _testing } = require('../lib/suggest');
const { FAST_MODELS, SYNTHESIS_MODELS } = require('../lib/gemini-client');

let tmpDir;

function mkdirp(p) { fs.mkdirSync(p, { recursive: true }); }
function writeFile(p, txt) { mkdirp(path.dirname(p)); fs.writeFileSync(p, txt); }

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scanner-features-'));
});

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ─── Chat Days Filter ────────────────────────────────────────────────

describe('scanConversations chat-days filter', () => {
  let gdir;

  before(() => {
    gdir = path.join(tmpDir, 'chatdays-test');
    const chatDir = path.join(gdir, 'tmp', 'proj-a', 'chats');
    const now = new Date();
    const daysAgo = (n) => new Date(now.getTime() - n * 86400000).toISOString();

    const lines = [
      JSON.stringify({ type: 'gemini', model: 'gemini-3-flash-preview', toolCalls: [{ name: 'recent_tool' }], tokens: { input: 10, output: 20, cached: 0, thoughts: 0 }, timestamp: daysAgo(2) }),
      JSON.stringify({ type: 'gemini', model: 'gemini-3-flash-preview', toolCalls: [{ name: 'older_tool' }], tokens: { input: 30, output: 40, cached: 0, thoughts: 0 }, timestamp: daysAgo(10) }),
      JSON.stringify({ type: 'gemini', model: 'gemini-3-flash-preview', toolCalls: [{ name: 'ancient_tool' }], tokens: { input: 50, output: 60, cached: 0, thoughts: 0 }, timestamp: daysAgo(60) }),
    ];
    writeFile(path.join(chatDir, 'session-001.jsonl'), lines.join('\n'));
  });

  it('returns all entries when chatDays is null (default)', () => {
    const result = scanConversations(gdir, {});
    assert.equal(result.found, true);
    assert.equal(result.tool_usage_top_20.recent_tool, 1);
    assert.equal(result.tool_usage_top_20.older_tool, 1);
    assert.equal(result.tool_usage_top_20.ancient_tool, 1);
    assert.equal(result.total_tokens.input, 90);
    assert.equal(result.chat_days_filter, null);
  });

  it('filters to last 7 days when chatDays=7', () => {
    const result = scanConversations(gdir, { chatDays: 7 });
    assert.equal(result.found, true);
    assert.equal(result.tool_usage_top_20.recent_tool, 1);
    assert.equal(result.tool_usage_top_20.older_tool, undefined);
    assert.equal(result.tool_usage_top_20.ancient_tool, undefined);
    assert.equal(result.total_tokens.input, 10);
    assert.equal(result.chat_days_filter, 7);
  });

  it('filters to last 30 days when chatDays=30', () => {
    const result = scanConversations(gdir, { chatDays: 30 });
    assert.equal(result.found, true);
    assert.equal(result.tool_usage_top_20.recent_tool, 1);
    assert.equal(result.tool_usage_top_20.older_tool, 1);
    assert.equal(result.tool_usage_top_20.ancient_tool, undefined);
    assert.equal(result.total_tokens.input, 40);
    assert.equal(result.chat_days_filter, 30);
  });

  it('adjusts timespan to filtered range', () => {
    const resultAll = scanConversations(gdir, {});
    const result7 = scanConversations(gdir, { chatDays: 7 });
    assert.ok(resultAll.timespan.earliest < result7.timespan.earliest);
  });
});

// ─── Repo Discovery ──────────────────────────────────────────────────

describe('scanRepos', () => {
  let repoRoot;

  before(() => {
    repoRoot = path.join(tmpDir, 'code-root');
    mkdirp(path.join(repoRoot, 'project-a', '.git'));
    writeFile(path.join(repoRoot, 'project-a', 'GEMINI.md'), '# Project A Rules');
    mkdirp(path.join(repoRoot, 'org', 'project-b', '.git'));
    writeFile(path.join(repoRoot, 'org', 'project-b', 'GEMINI.md'), '# Project B Rules');
  });

  it('reads a direct repo path correctly', () => {
    const result = scanRepos([path.join(repoRoot, 'project-a')]);
    assert.equal(result.length, 1);
    assert.equal(result[0].name, 'project-a');
    assert.ok(result[0].gemini_md);
    assert.equal(result[0].gemini_md.word_count, 4);
  });

  it('handles non-existent path gracefully', () => {
    const result = scanRepos([path.join(repoRoot, 'does-not-exist')]);
    assert.equal(result.length, 0);
  });

  it('reads repo gemini config skills', () => {
    const repoPath = path.join(repoRoot, 'org', 'project-b');
    mkdirp(path.join(repoPath, '.gemini', 'skills', 'test-skill'));
    writeFile(path.join(repoPath, '.gemini', 'skills', 'test-skill', 'SKILL.md'),
      '---\nname: test-skill\ndescription: A test skill\n---\n# Steps\nDo things.');
    const result = scanRepos([repoPath]);
    assert.equal(result.length, 1);
    assert.ok(result[0].gemini_config);
    assert.equal(result[0].gemini_config.skills.length, 1);
    assert.equal(result[0].gemini_config.skills[0].name, 'test-skill');
  });
});

// ─── Suggest Module ──────────────────────────────────────────────────

describe('suggest module', () => {
  it('exports suggestSkills function', () => {
    assert.equal(typeof suggestSkills, 'function');
  });

  it('returns empty array on empty manifest when no credentials are set', async () => {
    const savedKey = process.env.GOOGLE_API_KEY;
    const savedGemini = process.env.GEMINI_API_KEY;
    const savedProject = process.env.GOOGLE_CLOUD_PROJECT;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_CLOUD_PROJECT;

    try {
      const result = await suggestSkills({ conversations: {}, skills: [] }, { quiet: true });
      assert.deepEqual(result, []);
    } finally {
      if (savedKey) process.env.GOOGLE_API_KEY = savedKey;
      if (savedGemini) process.env.GEMINI_API_KEY = savedGemini;
      if (savedProject) process.env.GOOGLE_CLOUD_PROJECT = savedProject;
    }
  });

  it('returns offline deterministic suggestions when no credentials are set but strong offline signals exist', async () => {
    const savedKey = process.env.GOOGLE_API_KEY;
    const savedGemini = process.env.GEMINI_API_KEY;
    const savedProject = process.env.GOOGLE_CLOUD_PROJECT;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_CLOUD_PROJECT;

    try {
      const result = await suggestSkills({
        skills: [],
        conversations: { command_verbs: { kubectl: 8 } },
      }, { quiet: true });
      assert.ok(result.length >= 1);
      assert.equal(result[0].source, 'deterministic');
    } finally {
      if (savedKey) process.env.GOOGLE_API_KEY = savedKey;
      if (savedGemini) process.env.GEMINI_API_KEY = savedGemini;
      if (savedProject) process.env.GOOGLE_CLOUD_PROJECT = savedProject;
    }
  });
});

// ─── aggregateToolChains ─────────────────────────────────────────────

describe('aggregateToolChains', () => {
  const { aggregateToolChains } = _testing;

  it('returns empty array for no chains', () => {
    assert.deepEqual(aggregateToolChains([]), []);
    assert.deepEqual(aggregateToolChains(null), []);
  });

  it('clusters chains by sliding deduplicated 3-grams and captures mid-session workflows', () => {
    const chains = [
      { project: 'a', chain: ['read_file', 'read_file', 'edit_file', 'run_command'] },
      { project: 'b', chain: ['list_dir', 'read_file', 'edit_file', 'run_command', 'git_commit'] },
      { project: 'a', chain: ['search', 'view_file'] },
    ];
    const result = aggregateToolChains(chains);
    const match = result.find(r => r.fingerprint === 'read_file→edit_file→run_command');
    assert.ok(match);
    assert.equal(match.count, 2);
    assert.equal(match.project_count, 2);
  });

  it('limits to top 10 clusters', () => {
    const chains = [];
    for (let i = 0; i < 20; i++) {
      chains.push({ project: `p${i}`, chain: [`tool_${i}`, `other_${i}`, `third_${i}`] });
    }
    const result = aggregateToolChains(chains);
    assert.ok(result.length <= 10);
  });
});

// ─── checkEvidenceThreshold ──────────────────────────────────────────

describe('checkEvidenceThreshold', () => {
  const { checkEvidenceThreshold } = _testing;

  it('fails when too few prompts', () => {
    const result = checkEvidenceThreshold([], [], [{ text: 'x' }]);
    assert.equal(result.pass, false);
    assert.ok(result.reason.includes('Only 1'));
  });

  it('fails when no strong patterns', () => {
    const prompts = Array.from({ length: 15 }, (_, i) => ({ text: `prompt ${i}` }));
    const result = checkEvidenceThreshold([{ count: 2, project_count: 1 }], [], prompts);
    assert.equal(result.pass, false);
  });

  it('fails when patterns are single-project with <6 occurrences', () => {
    const prompts = Array.from({ length: 15 }, (_, i) => ({ text: `prompt ${i}` }));
    const result = checkEvidenceThreshold([{ count: 5, project_count: 1 }], [], prompts);
    assert.equal(result.pass, false);
    assert.ok(result.reason.includes('single project'));
  });

  it('passes with single-monorepo high-frequency override (>=6 occurrences)', () => {
    const prompts = Array.from({ length: 15 }, (_, i) => ({ text: `prompt ${i}` }));
    const result = checkEvidenceThreshold([{ count: 6, project_count: 1 }], [], prompts);
    assert.equal(result.pass, true);
    assert.ok(result.reason.includes('single-project'));
  });

  it('passes when strong multi-project text or chain patterns exist', () => {
    const prompts = Array.from({ length: 15 }, (_, i) => ({ text: `prompt ${i}` }));
    assert.equal(checkEvidenceThreshold([{ count: 4, project_count: 2 }], [], prompts).pass, true);
    assert.equal(checkEvidenceThreshold([], [{ count: 4, project_count: 2 }], prompts).pass, true);
  });
});

// ─── Model Chain Config ──────────────────────────────────────────────

describe('Model chain configuration', () => {
  it('uses live GA Gemini 3.x models only (no retired previews or legacy 1.5/2.x)', () => {
    const all = [...FAST_MODELS, ...SYNTHESIS_MODELS];
    for (const m of all) {
      assert.ok(!m.includes('gemini-2.'), `Legacy 2.x model found: ${m}`);
      assert.ok(!m.includes('gemini-1.5'), `Legacy 1.5 model found: ${m}`);
      assert.notEqual(m, 'gemini-3-pro-preview', 'Shut-down gemini-3-pro-preview must not be hardcoded');
      assert.notEqual(m, 'gemini-3.1-flash-lite-preview', 'Shut-down gemini-3.1-flash-lite-preview must not be hardcoded');
    }
    assert.ok(FAST_MODELS[0].includes('flash-lite'));
    assert.ok(SYNTHESIS_MODELS[0].includes('pro'));
  });

  it('gemini-client.js defaults to global location for Vertex AI', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'gemini-client.js'), 'utf8');
    assert.ok(src.includes("'global'"), 'Should default to global location');
    assert.ok(!src.includes("'us-central1'"), 'Should NOT hardcode us-central1');
  });
});
