/** Tests for the hybrid skill suggestion pipeline, zero-dep Gemini REST client, and TUI report viewer */
'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { suggestSkills, generateDeterministicSuggestions, lintSkillMarkdown, _testing } = require('../lib/suggest');
const {
  aggregatePromptPatterns,
  buildRepoContext,
  buildIdentifierPrompt,
  buildSingleSkillWriterPrompt,
  extractJSON,
  collectAllUsageData,
} = _testing;
const {
  createGeminiClient,
  generateWithFallback,
  buildEndpointUrl,
  extractTextFromResponse,
  resolveModelChain,
  FAST_MODELS,
  SYNTHESIS_MODELS,
  GeminiClientError,
} = require('../lib/gemini-client');

// ─── aggregatePromptPatterns ─────────────────────────────────────────

describe('aggregatePromptPatterns', () => {
  it('returns empty array for no prompts', () => {
    assert.deepEqual(aggregatePromptPatterns([]), []);
    assert.deepEqual(aggregatePromptPatterns(null), []);
    assert.deepEqual(aggregatePromptPatterns(undefined), []);
  });

  it('filters out patterns with count < 2 and ignores punctuation-only prompts', () => {
    const prompts = [
      { text: '!!! ??? ---' },
      { text: '!!! ??? ---' },
      { text: 'unique one-off task that nobody repeats' },
      { text: 'fix the test suite in auth module' },
      { text: 'please fix the test suite in auth module again' },
    ];
    const result = aggregatePromptPatterns(prompts);
    assert.equal(result.length, 1);
    assert.equal(result[0].count, 2);
  });

  it('clusters prompts semantically after stopword and numeric stripping', () => {
    const prompts = [
      { text: 'please deploy the service to cloud run now' },
      { text: 'can you deploy service cloud run' },
      { text: 'deploy the service to cloud run again' },
      { text: 'scan my local environment for all issues' },
      { text: 'scan local environment issues' },
    ];
    const result = aggregatePromptPatterns(prompts);
    assert.ok(result.length >= 2);
    assert.equal(result[0].count, 3);
    assert.equal(result[1].count, 2);
  });

  it('limits examples to 3 per cluster and truncates to 150 chars', () => {
    const longText = 'a'.repeat(200);
    const prompts = Array.from({ length: 10 }, (_, i) => ({ text: `run tests project attempt ${i} ${longText}` }));
    const result = aggregatePromptPatterns(prompts);
    assert.equal(result.length, 1);
    assert.equal(result[0].count, 10);
    assert.ok(result[0].examples.length <= 3);
    assert.ok(result[0].examples[0].length <= 150);
  });

  it('keeps top 15 clusters max', () => {
    const prompts = [];
    for (let i = 0; i < 20; i++) {
      const prefix = `action${i} verb${i} noun${i}`;
      prompts.push({ text: `${prefix} first` });
      prompts.push({ text: `${prefix} second` });
    }
    const result = aggregatePromptPatterns(prompts);
    assert.equal(result.length, 15);
  });
});

// ─── buildRepoContext ────────────────────────────────────────────────

describe('buildRepoContext', () => {
  it('returns placeholder for no repos', () => {
    assert.match(buildRepoContext(null), /No code repos/);
    assert.match(buildRepoContext([]), /No code repos/);
  });

  it('includes repo name, stack, and MCP server info', () => {
    const repos = [{
      name: 'my-project',
      stack: ['terraform', 'python'],
      gemini_md: { word_count: 50, content_preview: 'Project rules' },
      gemini_config: { mcp_details: { 'cloud-run': { command: 'npx' } } },
    }];
    const result = buildRepoContext(repos);
    assert.ok(result.includes('my-project'));
    assert.ok(result.includes('terraform, python'));
    assert.ok(result.includes('Project rules'));
    assert.ok(result.includes('cloud-run'));
  });

  it('caps at 15 repos', () => {
    const repos = Array.from({ length: 20 }, (_, i) => ({
      name: `repo-${i}`,
      gemini_md: { word_count: 10, content_preview: `Content ${i}` },
    }));
    const result = buildRepoContext(repos);
    assert.ok(!result.includes('repo-15'));
  });
});

// ─── extractJSON (including embedded markdown fences!) ───────────────

describe('extractJSON', () => {
  it('parses raw JSON', () => {
    assert.deepEqual(extractJSON('[{"name": "test"}]'), [{ name: 'test' }]);
  });

  it('extracts from ```json and plain ``` fences', () => {
    assert.deepEqual(extractJSON('Preamble\n```json\n[{"name": "fenced"}]\n```\nPostamble'), [{ name: 'fenced' }]);
    assert.deepEqual(extractJSON('Here:\n```\n{"key": "value"}\n```'), { key: 'value' });
  });

  it('handles embedded triple-backtick code fences inside skill_template JSON strings without truncating', () => {
    const skillMd = '---\nname: k8s-debug\ndescription: Debug pods. Use when pods crash.\n---\n# Steps\n```bash\nkubectl get pods\n```\n## Gotchas\n- Check context\n## Validation\n```bash\nkubectl get pods\n```';
    const raw = `Here is your skill:\n\`\`\`json\n${JSON.stringify({ name: 'k8s-debug', description: 'Debug pods', skill_template: skillMd })}\n\`\`\``;
    const parsed = extractJSON(raw);
    assert.equal(parsed.name, 'k8s-debug');
    assert.ok(parsed.skill_template.includes('```bash\nkubectl get pods\n```'));
    assert.ok(parsed.skill_template.includes('## Validation'));
  });

  it('throws SyntaxError on invalid JSON', () => {
    assert.throws(() => extractJSON('not json at all {broken'), { name: 'SyntaxError' });
  });
});

// ─── Multi-Flavor Antigravity Merge & Prompt Builders ────────────────

describe('collectAllUsageData & prompt builders', () => {
  const manifest = {
    conversations: {
      tool_usage_top_20: { run_command: 100 },
      user_prompts: [{ project: 'p1', text: 'deploy service' }, { project: 'p2', text: 'deploy service' }],
      tool_chains: [{ project: 'p1', chain: ['read_file', 'edit_file', 'run_command'] }],
    },
    antigravity: {
      brain_intelligence: {
        user_prompts: [{ project: 'ag1', text: 'desktop prompt' }],
        tool_usage_top_20: { browser_subagent: 15 },
      },
    },
    antigravity_cli: {
      brain_intelligence: {
        user_prompts: [{ project: 'cli1', text: 'cli prompt' }],
        tool_usage_top_20: { cli_tool: 8 },
        tool_chains: [{ project: 'cli1', chain: ['a', 'b', 'c'] }],
      },
    },
    antigravity_ide: {
      brain_intelligence: {
        user_prompts: [{ project: 'ide1', text: 'ide prompt' }],
        tool_usage_top_20: { ide_tool: 6 },
      },
    },
    skills: [{ name: 'existing-skill' }],
    claude: { skills: [{ name: 'claude-skill' }] },
    settings: { mcp_servers: { 'cloud-run': {}, workspace: {} } },
    repos: [{ name: 'test-repo' }],
  };

  it('merges prompts, tools, and chains across all 3 Antigravity flavors', () => {
    const { allPrompts, allTools, allChains } = collectAllUsageData(manifest);
    assert.equal(allPrompts.length, 5);
    assert.equal(allTools.browser_subagent, 15);
    assert.equal(allTools.cli_tool, 8);
    assert.equal(allTools.ide_tool, 6);
    assert.equal(allChains.length, 2);
  });

  it('buildIdentifierPrompt includes merged tools, existing skills, and MCP servers', () => {
    const prompt = buildIdentifierPrompt(manifest);
    assert.ok(prompt.includes('existing-skill'));
    assert.ok(prompt.includes('claude-skill'));
    assert.ok(prompt.includes('browser_subagent'));
    assert.ok(prompt.includes('cli_tool'));
    assert.ok(prompt.includes('ide_tool'));
    assert.ok(prompt.includes('cloud-run'));
  });

  it('buildSingleSkillWriterPrompt includes agentskills.io principles and required sections', () => {
    const prompt = buildSingleSkillWriterPrompt({
      name: 'cloud-deployer',
      description: 'Deploy services to Cloud Run',
      key_tools: ['run_command'],
    }, manifest);
    assert.ok(prompt.includes('Add what the agent lacks'));
    assert.ok(prompt.includes('Gotchas'));
    assert.ok(prompt.includes('Validation'));
    assert.ok(prompt.includes('skill_template'));
  });
});

// ─── Skill Linting & Offline Deterministic Suggestions ───────────────

describe('lintSkillMarkdown & generateDeterministicSuggestions', () => {
  it('validates clean SKILL.md and catches violations', () => {
    const good = '---\nname: my-skill\ndescription: Validates deployments. Use when releasing builds.\n---\n# My Skill\n## Gotchas\n- Check env\n## Validation\n- Run tests';
    assert.equal(lintSkillMarkdown(good, 'my-skill').passed, true);

    const bad = 'No frontmatter\n' + 'AIza' + 'SyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const res = lintSkillMarkdown(bad, 'my-skill');
    assert.equal(res.passed, false);
    assert.ok(res.warnings.some(w => w.includes('frontmatter')));
    assert.ok(res.warnings.some(w => w.includes('Gotchas')));
    assert.ok(res.warnings.some(w => w.includes('secret')));
  });

  it('generates offline deterministic suggestions from unported skills, command_verbs, MCP tools, and repo stacks', () => {
    const manifest = {
      skills: [{ name: 'already-in-gemini' }],
      claude: {
        skills: [
          { name: 'already-in-gemini', description: 'Exists already' },
          { name: 'pr-reviewer', description: 'Reviews pull requests with checklist. Use when reviewing PRs.' },
        ],
      },
      conversations: {
        command_verbs: { kubectl: 12, terraform: 2 },
        tool_usage_top_20: { mcp_github_list_prs: 6, mcp_github_get_diff: 4 },
      },
      repos: [{ name: 'infra', stack: ['terraform'] }],
    };
    const suggestions = generateDeterministicSuggestions(manifest);
    const names = suggestions.map(s => s.name);
    assert.ok(names.includes('pr-reviewer'));
    assert.ok(names.includes('k8s-workload-debugger'));
    assert.ok(names.includes('github-workflow'));
    assert.ok(names.includes('terraform-safe-plan'));
    assert.ok(!names.includes('already-in-gemini'));
    for (const s of suggestions) {
      assert.equal(s.source, 'deterministic');
      assert.equal(s.lint.passed, true, `Template ${s.name} failed self-lint: ${s.lint.warnings.join(', ')}`);
    }
  });

  it('surfaces offline deterministic suggestions from jetski, agents_hub, mcp_inventory, node/go/github-actions stacks, and Antigravity usage when unauthenticated', async () => {
    const manifest = {
      skills: [],
      jetski: {
        found: true,
        skills: [{ name: 'gdocs-workflow', description: 'Reads and formats Google Docs cleanly. Use when editing docs.', frontmatter_valid: true }],
      },
      agents_hub: {
        found: true,
        skills: [{ name: 'termreel', description: 'Records interactive terminal walkthroughs. Use when capturing CLI demos.', frontmatter_valid: true }],
      },
      mcp_inventory: [
        { name: 'leaky-srv', tool: 'jetski', scope: 'global', command: 'ft', has_hardcoded_secret: true, path_valid: true },
        { name: 'buganizer', tool: 'jetski', scope: 'global', command: 'server.par', has_hardcoded_secret: false, path_valid: true },
      ],
      antigravity_cli: {
        found: true,
        brain_intelligence: {
          tool_usage_top_20: { view_file: 200, run_command: 150, call_mcp_tool: 40 },
          command_verbs: { gcloud: 14 },
          chain_patterns: { 'view_file→replace_file_content→run_command': 25 },
        },
      },
      repos: [{ name: 'scanner', stack: ['node', 'github-actions'] }],
    };

    const saved = {
      GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT,
      GOOGLE_GENAI_USE_VERTEXAI: process.env.GOOGLE_GENAI_USE_VERTEXAI,
    };
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_CLOUD_PROJECT;
    delete process.env.GOOGLE_GENAI_USE_VERTEXAI;

    const logs = [];
    const origLog = console.log;
    console.log = (...a) => logs.push(a.join(' '));
    try {
      const suggestions = await suggestSkills(manifest, { quiet: false });
      assert.ok(suggestions.length >= 4, `Expected >=4 offline suggestions, got ${suggestions.length}`);
      const names = suggestions.map(s => s.name);
      assert.ok(names.includes('gdocs-workflow'), 'Should include unported jetski skill');
      assert.ok(names.includes('termreel'), 'Should include unported agents_hub skill');
      assert.ok(names.includes('gcloud-ops-helper'), 'Should detect Antigravity CLI command_verbs');
      assert.ok(names.includes('buganizer-mcp-workflow'), 'Should prefer healthy mcp_inventory server');
      assert.ok(!names.includes('leaky-srv-mcp-workflow'), 'Should not prefer secret-leaking server over healthy one');
      assert.ok(names.includes('node-test-and-lint') || names.includes('github-actions-ci-debugger'), 'Should include node/github-actions stack skill');
      for (const s of suggestions) {
        assert.equal(s.source, 'deterministic');
        assert.equal(s.lint.passed, true, `Template ${s.name} failed self-lint: ${s.lint.warnings.join(', ')}`);
      }
      assert.ok(logs.some(l => l.includes('offline deterministic skill suggestion')), `Unexpected log output: ${logs.join(' | ')}`);
      assert.ok(!logs.some(l => l.includes('skipping AI skill suggestions')), 'Should not sound like all suggestions were skipped');
    } finally {
      console.log = origLog;
      for (const [k, v] of Object.entries(saved)) {
        if (v !== undefined) process.env[k] = v;
      }
    }

    // Also verify Go stack + tool-chain-only offline patterns independently
    const goSuggestions = generateDeterministicSuggestions({
      skills: [],
      repos: [{ name: 'svc', stack: ['go'] }],
      antigravity_ide: {
        brain_intelligence: {
          chain_patterns: { 'view_file→replace_file_content→run_command': 12 },
        },
      },
    });
    const goNames = goSuggestions.map(s => s.name);
    assert.ok(goNames.includes('go-test-and-vet'));
    assert.ok(goNames.includes('edit-verify-workflow'));
    for (const s of goSuggestions) assert.equal(s.lint.passed, true);
  });
});

// ─── Zero-Dep Gemini REST Client & Mocked E2E suggestSkills ──────────

describe('lib/gemini-client.js (mocked fetchImpl)', () => {
  it('sends Developer API key via x-goog-api-key header (never in URL)', async () => {
    let seenUrl = '';
    let seenHeaders = {};
    const fetchImpl = async (url, init) => {
      seenUrl = url;
      seenHeaders = init.headers;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ thought: true, text: 'internal thinking' }, { text: '{"ok":true}' }] } }],
        }),
      };
    };
    const client = createGeminiClient({ apiKey: 'test-key-1234567890', fetchImpl, baseDelayMs: 1 });
    const res = await client.generateContent({ model: 'gemini-3.5-flash-lite', prompt: 'hi', responseMimeType: 'application/json' });
    assert.ok(!seenUrl.includes('test-key-1234567890'), 'API key MUST NOT appear in URL');
    assert.equal(seenHeaders['x-goog-api-key'], 'test-key-1234567890');
    assert.equal(res.text, '{"ok":true}');
  });

  it('builds Vertex AI global & regional URLs and passes Bearer + X-Goog-User-Project', async () => {
    assert.ok(buildEndpointUrl({ mode: 'vertex', project: 'p1', location: 'global' }, 'gemini-3.1-pro-preview').startsWith('https://aiplatform.googleapis.com/v1/projects/p1/locations/global/'));
    assert.ok(buildEndpointUrl({ mode: 'vertex', project: 'p1', location: 'us-central1' }, 'gemini-3.1-pro-preview').startsWith('https://us-central1-aiplatform.googleapis.com/'));

    let seenHeaders = {};
    const client = createGeminiClient({
      project: 'my-proj-123',
      useVertex: true,
      tokenProvider: async () => 'fake-adc-token',
      fetchImpl: async (_url, init) => {
        seenHeaders = init.headers;
        return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }) };
      },
    });
    const res = await client.generateContent({ model: 'gemini-3.1-pro-preview', prompt: 'hello' });
    assert.equal(seenHeaders.Authorization, 'Bearer fake-adc-token');
    assert.equal(seenHeaders['X-Goog-User-Project'], 'my-proj-123');
    assert.equal(res.text, 'ok');
  });

  it('fails fast on HTTP 401/403 without cascading across fallback models', async () => {
    let calls = 0;
    const client = createGeminiClient({
      apiKey: 'bad-key-1234567890',
      baseDelayMs: 1,
      fetchImpl: async () => {
        calls++;
        return { ok: false, status: 401, text: async () => 'Unauthorized' };
      },
    });
    await assert.rejects(
      () => generateWithFallback(client, FAST_MODELS, { prompt: 'hi' }),
      (err) => err instanceof GeminiClientError && err.isAuthError === true && err.status === 401
    );
    assert.equal(calls, 1, 'Should NOT retry or cascade models on HTTP 401');
  });

  it('retries HTTP 429 with backoff and falls back on HTTP 404', async () => {
    const urls = [];
    const responses = [
      { ok: false, status: 429, text: async () => 'Rate limit' },
      { ok: false, status: 404, text: async () => 'Not found' },
      { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: '["ok"]' }] } }] }) },
    ];
    let idx = 0;
    const client = createGeminiClient({
      apiKey: 'good-key-1234567890',
      maxRetries: 1,
      baseDelayMs: 1,
      fetchImpl: async (url) => {
        urls.push(url);
        return responses[idx++];
      },
    });
    const res = await generateWithFallback(client, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'], { prompt: 'hi' }, { parse: JSON.parse });
    assert.equal(res.model, 'gemini-3.1-flash-lite');
    assert.deepEqual(res.value, ['ok']);
    assert.equal(urls.length, 3);
  });

  it('supports model override via opts or GEMINI_MODEL env and filters thinking parts', () => {
    const chain = resolveModelChain(FAST_MODELS, 'gemini-3.8-flash');
    assert.equal(chain[0], 'gemini-3.8-flash');
    assert.ok(chain.includes('gemini-3.5-flash-lite'));
    const txt = extractTextFromResponse({
      candidates: [{ content: { parts: [{ thought: true, text: 'secret plan' }, { text: 'final answer' }] } }],
    });
    assert.equal(txt, 'final answer');
  });

  it('runs end-to-end two-stage suggestSkills with mocked fetchImpl and self-lints output', async () => {
    const prompts = [];
    for (let i = 0; i < 6; i++) prompts.push({ project: 'repo-a', text: 'deploy cloud run service with smoke test' });
    for (let i = 0; i < 6; i++) prompts.push({ project: 'repo-b', text: 'deploy cloud run service with smoke test' });

    const skillMd = '---\nname: cloud-run-deploy\ndescription: Deploys Cloud Run services and runs smoke checks. Use when deploying.\n---\n# Cloud Run Deploy\n```bash\ngcloud run deploy\n```\n## Gotchas\n- Check project ID\n## Validation\n- Curl healthz endpoint';
    let callCount = 0;
    const fetchImpl = async () => {
      callCount++;
      if (callCount === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify([{
                    name: 'cloud-run-deploy',
                    description: 'Deploys Cloud Run services. Use when deploying.',
                    rationale: 'Seen 12 times across 2 repos',
                    key_tools: ['run_shell_command'],
                    example_prompts: ['deploy cloud run service'],
                    evidence_strength: 'strong',
                  }]),
                }],
              },
            }],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  name: 'cloud-run-deploy',
                  description: 'Deploys Cloud Run services and runs smoke checks. Use when deploying.',
                  rationale: 'Seen 12 times across 2 repos',
                  skill_template: skillMd,
                }),
              }],
            },
          }],
        }),
      };
    };

    const skills = await suggestSkills(
      { conversations: { user_prompts: prompts, tool_usage_top_20: { run_shell_command: 20 } }, skills: [] },
      { apiKey: 'test-key-1234567890', fetchImpl, baseDelayMs: 1, quiet: true }
    );
    assert.equal(skills.length, 1);
    assert.equal(skills[0].name, 'cloud-run-deploy');
    assert.equal(skills[0].source, 'ai');
    assert.equal(skills[0].lint.passed, true);
    assert.ok(skills[0].skill_template.includes('```bash\ngcloud run deploy\n```'));
  });
});

// ─── Zero-Dep Architecture Checks ────────────────────────────────────

describe('two-stage pipeline architecture', () => {
  const suggestSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'suggest.js'), 'utf8');

  it('has zero @google/genai dependency and uses lib/gemini-client.js', () => {
    assert.ok(!suggestSrc.includes('@google/genai'), 'suggest.js must not import @google/genai');
    assert.ok(suggestSrc.includes('./gemini-client'), 'suggest.js must use ./gemini-client');
  });

  it('uses bounded concurrency and live GA model arrays', () => {
    assert.ok(suggestSrc.includes('mapWithConcurrency'));
    assert.ok(FAST_MODELS[0].includes('flash-lite'));
    assert.ok(SYNTHESIS_MODELS[0].includes('pro'));
    assert.ok(!FAST_MODELS.includes('gemini-3.1-flash-lite-preview'), 'Retired preview must be removed');
    assert.ok(!SYNTHESIS_MODELS.includes('gemini-3-pro-preview'), 'Retired preview must be removed');
  });
});
