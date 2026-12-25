/** Hybrid Deterministic + Gemini REST Skill Suggestion Engine (v4.0).
 * Zero external dependencies — uses lib/gemini-client.js (Node 18+ fetch).
 * Works offline (deterministic suggestions) and online (two-stage Gemini pipeline).
 */
'use strict';

const {
  FAST_MODELS,
  SYNTHESIS_MODELS,
  resolveAuthConfig,
  resolveModelChain,
  createGeminiClient,
  generateWithFallback,
} = require('./gemini-client');

// Stage 1: flash-lite identifies candidates (cheap, fast — live GA models)
const IDENTIFIER_MODELS = [...FAST_MODELS];

// Stage 2: pro writes full skill content (heavy reasoning — live active models)
const WRITER_MODELS = [...SYNTHESIS_MODELS];

const STOPWORDS = new Set([
  'please', 'can', 'you', 'could', 'would', 'help', 'me', 'i', 'want', 'need',
  'to', 'the', 'a', 'an', 'this', 'that', 'these', 'those', 'my', 'our', 'your',
  'for', 'with', 'in', 'on', 'of', 'and', 'or', 'it', 'is', 'are', 'be', 'just',
  'now', 'again', 'also', 'let', 'us', 'we', 'some', 'all', 'at', 'from', 'into',
  'first', 'second', 'third', 'then', 'next', 'hey', 'hi', 'hello',
]);

const KEBAB_CASE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SECRET_LEAK_RE = /(?:AIza[0-9A-Za-z\-_]{35}|sk-(?:proj-|ant-)?[A-Za-z0-9\-_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]+ PRIVATE KEY-----)/;

// ─── JSON Schemas for Gemini Structured Outputs ──────────────────────

const IDENTIFIER_SCHEMA = {
  type: 'ARRAY',
  items: {
    type: 'OBJECT',
    properties: {
      name: { type: 'STRING' },
      description: { type: 'STRING' },
      rationale: { type: 'STRING' },
      key_tools: { type: 'ARRAY', items: { type: 'STRING' } },
      example_prompts: { type: 'ARRAY', items: { type: 'STRING' } },
      evidence_strength: { type: 'STRING' },
    },
    required: ['name', 'description', 'rationale'],
  },
};

const WRITER_SCHEMA = {
  type: 'OBJECT',
  properties: {
    name: { type: 'STRING' },
    description: { type: 'STRING' },
    rationale: { type: 'STRING' },
    skill_template: { type: 'STRING' },
  },
  required: ['name', 'description', 'skill_template'],
};

// ─── Helpers ─────────────────────────────────────────────────────────

function slugify(str, fallback = 'detected') {
  const s = String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return s || fallback;
}

function buildRepoContext(repos) {
  if (!repos || !repos.length) return 'No code repos scanned.';
  const lines = [];
  for (const r of repos.slice(0, 15)) {
    const parts = [`### ${r.name || 'unknown'}`];
    if (Array.isArray(r.stack) && r.stack.length) {
      parts.push(`Stack: ${r.stack.join(', ')}`);
    }
    const gmd = r.gemini_md;
    if (gmd?.content_preview) parts.push(`GEMINI.md (${gmd.word_count} words): ${gmd.content_preview.slice(0, 300)}`);
    const gc = r.gemini_config || {};
    const mcp = gc.mcp_details;
    if (mcp && Object.keys(mcp).length) {
      const summary = {};
      for (const [n, d] of Object.entries(mcp)) summary[n] = d.command;
      parts.push(`MCP servers: ${JSON.stringify(summary)}`);
    }
    const skills = gc.skills;
    if (skills?.length) parts.push(`Project skills: ${skills.map(s => `${s.name} - ${(s.description || '').slice(0, 80)}`).join(', ')}`);
    const agents = gc.agents;
    if (agents?.length && typeof agents[0] === 'object') parts.push(`Project agents: ${agents.map(a => `${a.name} (${a.model || ''})`).join(', ')}`);
    const ctx = gc.context_files;
    if (ctx) {
      for (const cf of ctx.slice(0, 3)) {
        const pv = (cf.content_preview || '').slice(0, 200);
        if (pv) parts.push(`Context (${cf.path}): ${pv}`);
      }
    }
    if (parts.length > 1) lines.push(parts.join('\n'));
  }
  return lines.length ? lines.join('\n\n') : 'No project-level configs found in scanned repos.';
}

/** Merge prompts, tools, chains, chain patterns, and command verbs across Gemini CLI + all Antigravity/Jetski flavors. */
function collectAllUsageData(manifest) {
  const m = manifest || {};
  const convos = m.conversations || {};
  const allPrompts = [...(convos.user_prompts || [])];
  const allTools = { ...(convos.tool_usage_top_20 || {}) };
  const allChains = [...(convos.tool_chains || [])];
  const allCommandVerbs = { ...(convos.command_verbs || {}) };
  const allChainPatterns = { ...(convos.chain_patterns || {}) };

  const agFlavors = [m.antigravity, m.antigravity_cli, m.antigravity_ide, m.jetski];
  for (const flav of agFlavors) {
    const brain = flav?.brain_intelligence;
    if (!brain) continue;
    for (const p of (brain.user_prompts || [])) {
      // Preserve project if present, else fall back to conv id so distinct sessions/projects are tracked
      allPrompts.push({ ...p, project: p.project || p.workspace || null });
    }
    for (const [name, count] of Object.entries(brain.tool_usage_top_20 || {})) {
      allTools[name] = (allTools[name] || 0) + count;
    }
    for (const tc of (brain.tool_chains || [])) {
      allChains.push(tc);
    }
    for (const [verb, count] of Object.entries(brain.command_verbs || {})) {
      allCommandVerbs[verb] = (allCommandVerbs[verb] || 0) + count;
    }
    for (const [pattern, count] of Object.entries(brain.chain_patterns || {})) {
      allChainPatterns[pattern] = (allChainPatterns[pattern] || 0) + count;
    }
  }

  return { allPrompts, allTools, allChains, allCommandVerbs, allChainPatterns };
}

/**
 * Pre-aggregate user prompts into semantic workflow clusters locally.
 * Strips conversational stopwords and pure numbers so minor phrasing differences
 * ("please run tests for auth" vs "run the tests in auth") cluster reliably.
 */
function aggregatePromptPatterns(prompts) {
  if (!prompts || !prompts.length) return [];
  const clusters = Object.create(null);

  for (const p of prompts) {
    const rawText = String(p?.text || '').trim();
    if (!rawText) continue;
    const words = rawText
      .toLowerCase()
      .replace(/[^a-z0-9\s_-]/g, ' ')
      .split(/\s+/)
      .filter(w => /[a-z0-9]/.test(w));
    if (words.length === 0) continue;

    // Filter conversational filler & pure numeric counters; cap at 4 action/domain tokens
    const meaningful = words.filter(w => !STOPWORDS.has(w) && !/^\d+$/.test(w));
    const tokens = (meaningful.length >= 2 ? meaningful : words).slice(0, 4);
    const fingerprint = tokens.join(' ').trim();
    if (!fingerprint) continue;

    if (!clusters[fingerprint]) {
      clusters[fingerprint] = { count: 0, examples: [], projects: new Set() };
    }
    clusters[fingerprint].count++;
    if (p.project) clusters[fingerprint].projects.add(p.project);
    if (clusters[fingerprint].examples.length < 3) {
      clusters[fingerprint].examples.push(rawText.slice(0, 150));
    }
  }

  return Object.values(clusters)
    .filter(c => c.count >= 2)
    .sort((a, b) => b.count - a.count)
    .slice(0, 15)
    .map(c => ({ count: c.count, examples: c.examples, project_count: c.projects.size }));
}

/**
 * Aggregate tool call chains into behavioral fingerprints.
 * Collapses consecutive duplicate calls and scans sliding 3-tool windows
 * so mid-session workflows (not only session start) are captured.
 */
function aggregateToolChains(chains) {
  if (!chains || !chains.length) return [];
  const clusters = Object.create(null);

  for (const tc of chains) {
    const raw = Array.isArray(tc?.chain) ? tc.chain.filter(Boolean) : [];
    if (raw.length === 0) continue;

    // Collapse consecutive repeats (e.g. read_file, read_file, edit_file -> read_file, edit_file)
    const collapsed = [];
    for (const tool of raw) {
      if (collapsed[collapsed.length - 1] !== tool) collapsed.push(tool);
    }
    const seq = collapsed.length >= 3 ? collapsed : raw;

    // Extract unique 3-tool sliding windows (or full sequence if <3) per session
    const sessionFps = new Set();
    if (seq.length < 3) {
      sessionFps.add(seq.join('→'));
    } else {
      const maxWindows = Math.min(seq.length - 2, 12);
      for (let i = 0; i < maxWindows; i++) {
        sessionFps.add(`${seq[i]}→${seq[i + 1]}→${seq[i + 2]}`);
      }
    }

    for (const fp of sessionFps) {
      if (!fp) continue;
      if (!clusters[fp]) clusters[fp] = { count: 0, projects: new Set(), full_chains: [] };
      clusters[fp].count++;
      if (tc.project) clusters[fp].projects.add(tc.project);
      if (clusters[fp].full_chains.length < 3) clusters[fp].full_chains.push(seq.slice(0, 8));
    }
  }

  return Object.entries(clusters)
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 10)
    .map(([fp, data]) => ({
      fingerprint: fp,
      count: data.count,
      project_count: data.projects.size,
      examples: data.full_chains,
    }));
}

/**
 * Evidence gate — checks if there is enough pattern repetition to justify LLM skill generation.
 * Supports multi-project repetition (>=3 across >=2 projects) OR high-frequency
 * single-monorepo repetition (>=6 occurrences in 1 project).
 */
function checkEvidenceThreshold(patterns, chainPatterns, prompts) {
  const totalPrompts = (prompts || []).length;
  if (totalPrompts < 10) {
    return { pass: false, reason: `Only ${totalPrompts} prompts recorded (minimum 10 needed for pattern detection).` };
  }
  const strongTextPatterns = (patterns || []).filter(p => p.count >= 3);
  const strongChainPatterns = (chainPatterns || []).filter(p => p.count >= 3);
  const multiProjectText = strongTextPatterns.some(p => p.project_count >= 2);
  const multiProjectChain = strongChainPatterns.some(p => p.project_count >= 2);
  const highFreqSingleProject = strongTextPatterns.some(p => p.count >= 6) || strongChainPatterns.some(p => p.count >= 6);

  if (strongTextPatterns.length === 0 && strongChainPatterns.length === 0) {
    return { pass: false, reason: 'No prompt or tool-chain pattern found with ≥3 occurrences. Workflow is too varied for confident skill extraction.' };
  }
  if (!multiProjectText && !multiProjectChain && !highFreqSingleProject) {
    return { pass: false, reason: 'Patterns found but confined to a single project (<6 occurrences). Cross-project or high-frequency repetition needed for reusable skills.' };
  }
  return {
    pass: true,
    reason: `${strongTextPatterns.length} text pattern(s) and ${strongChainPatterns.length} chain pattern(s) qualify${!multiProjectText && !multiProjectChain ? ' (single-project high-frequency override)' : ''}.`,
    strong_text: strongTextPatterns.length,
    strong_chains: strongChainPatterns.length,
  };
}

/**
 * Extract JSON robustly from model output, even when the JSON string values contain
 * embedded markdown triple-backtick code fences (e.g., inside `skill_template`).
 */
function extractJSON(text) {
  if (typeof text !== 'string') throw new SyntaxError('Expected string response');
  const trimmed = text.trim();
  if (!trimmed) throw new SyntaxError('Empty JSON response');

  // 1. Direct parse (common with responseMimeType: 'application/json')
  try {
    return JSON.parse(trimmed);
  } catch { /* fall through */ }

  // 2. Balanced brace/bracket scanner (respects JSON string literals & escapes)
  for (let start = 0; start < trimmed.length; start++) {
    const ch = trimmed[start];
    if (ch !== '{' && ch !== '[') continue;
    const stack = [ch === '{' ? '}' : ']'];
    let inString = false;
    let escaped = false;
    for (let i = start + 1; i < trimmed.length; i++) {
      const c = trimmed[i];
      if (escaped) { escaped = false; continue; }
      if (inString) {
        if (c === '\\') escaped = true;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') { inString = true; continue; }
      if (c === '{') stack.push('}');
      else if (c === '[') stack.push(']');
      else if (c === '}' || c === ']') {
        if (stack[stack.length - 1] === c) {
          stack.pop();
          if (stack.length === 0) {
            const candidate = trimmed.slice(start, i + 1);
            try {
              return JSON.parse(candidate);
            } catch {
              break; // try next opening delimiter
            }
          }
        } else {
          break;
        }
      }
    }
  }

  // 3. Fallback: outer markdown fence (last fence, not first internal fence)
  const fenceStart = trimmed.indexOf('```json');
  if (fenceStart !== -1) {
    const bodyStart = fenceStart + 7;
    const fenceEnd = trimmed.lastIndexOf('```');
    if (fenceEnd > bodyStart) {
      return JSON.parse(trimmed.slice(bodyStart, fenceEnd).trim());
    }
  }
  const plainStart = trimmed.indexOf('```');
  if (plainStart !== -1) {
    const lineEnd = trimmed.indexOf('\n', plainStart);
    const bodyStart = lineEnd !== -1 ? lineEnd + 1 : plainStart + 3;
    const fenceEnd = trimmed.lastIndexOf('```');
    if (fenceEnd > bodyStart) {
      return JSON.parse(trimmed.slice(bodyStart, fenceEnd).trim());
    }
  }

  // Final throw with standard SyntaxError
  return JSON.parse(trimmed);
}

/**
 * Self-lint a generated or deterministic SKILL.md string.
 * Returns `{ passed, warnings }` so generated skills meet agentskills.io standards.
 */
function lintSkillMarkdown(md, expectedName) {
  const warnings = [];
  if (!md || typeof md !== 'string') {
    return { passed: false, warnings: ['Empty skill template'] };
  }
  const fmMatch = md.match(/^---\s*\n([\s\S]+?)\n---/);
  if (!fmMatch) {
    warnings.push('Missing valid YAML frontmatter delimiters (---)');
  } else {
    const fm = {};
    for (const line of fmMatch[1].split('\n')) {
      const idx = line.indexOf(':');
      if (idx > 0) fm[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
    if (!fm.name) warnings.push('Frontmatter missing name field');
    else if (!KEBAB_CASE_RE.test(fm.name)) warnings.push(`Frontmatter name "${fm.name}" is not kebab-case`);
    else if (expectedName && fm.name !== expectedName) warnings.push(`Frontmatter name "${fm.name}" mismatches "${expectedName}"`);
    if (!fm.description || fm.description.length < 20) warnings.push('Frontmatter description should be at least 20 chars with trigger phrasing');
  }
  if (!/^##\s+gotchas/im.test(md)) warnings.push('Missing "## Gotchas" section');
  if (!/^##\s+validation/im.test(md)) warnings.push('Missing "## Validation" section');
  const lineCount = md.split('\n').length;
  if (lineCount > 500) warnings.push(`Oversized skill (${lineCount} lines; keep under 500 lines)`);
  if (SECRET_LEAK_RE.test(md)) warnings.push('Template contains a secret-like literal pattern');
  return { passed: warnings.length === 0, warnings };
}

// ─── Offline Deterministic Skill Suggestions ─────────────────────────

const COMMAND_TEMPLATES = {
  kubectl: {
    name: 'k8s-workload-debugger',
    description: 'Diagnoses failing Kubernetes pods, events, and logs. Use when debugging CrashLoopBackOff, OOMKilled, or rollout failures.',
    steps: [
      'Inspect workload status with `kubectl get pods -A` or scoped `-n <namespace>`.',
      'Inspect recent events with `kubectl describe pod <pod> -n <namespace>`.',
      'Fetch current and previous logs with `kubectl logs <pod> --previous --tail=200`.',
      'Check resource pressure (`kubectl top pods`) before proposing manifest edits.',
    ],
    gotchas: [
      'Always verify `kubectl config current-context` before mutating cluster state.',
      'Never run `kubectl delete` or `kubectl apply` against production without explicit user confirmation.',
    ],
    validation: 'Re-run `kubectl get pods -n <namespace>` and confirm `Ready` and `0` new restarts.',
  },
  terraform: {
    name: 'terraform-safe-plan',
    description: 'Validates, formats, and plans Terraform changes safely. Use when editing .tf files or reviewing infrastructure diffs.',
    steps: [
      'Run `terraform fmt -check -recursive` and `terraform validate`.',
      'Run `terraform plan -out=tfplan` and summarize creates, updates, and destroys.',
      'Flag any destructive replacements (`-/+`) or IAM/network changes explicitly.',
    ],
    gotchas: [
      'Never run `terraform apply -auto-approve` without explicit human approval.',
      'Never inspect or commit `.tfstate` files or `.tfvars` containing secrets.',
    ],
    validation: 'Confirm `terraform validate` exits 0 and plan summary matches intended resource delta.',
  },
  gcloud: {
    name: 'gcloud-ops-helper',
    description: 'Runs read-first Google Cloud diagnostics and safe deployments. Use when inspecting GCP projects, Cloud Run, IAM, or logs.',
    steps: [
      'Confirm active project and account with `gcloud config list --format=json`.',
      'Run read-only `describe` / `list` commands before proposing mutations.',
      'Use `--format=json` or `--format=value(...)` for deterministic output parsing.',
    ],
    gotchas: [
      'Always verify `--project` and `--region` to avoid operating on the wrong GCP project.',
      'Guard IAM policy updates with `--dry-run` or diff checks first.',
    ],
    validation: 'Re-query resource state with `gcloud ... describe` and confirm Ready/Active status.',
  },
  docker: {
    name: 'docker-build-diagnose',
    description: 'Builds, inspects, and troubleshoots container images and Compose stacks. Use when debugging Dockerfiles or container startup errors.',
    steps: [
      'Inspect Dockerfile layers and `.dockerignore` for cache-busting or bloated contexts.',
      'Build with `docker build --progress=plain` to expose failing layer output.',
      'Inspect container logs and exit codes with `docker inspect` and `docker logs --tail=100`.',
    ],
    gotchas: [
      'Never bake secrets into `ENV` or `ARG` layers; use BuildKit `--secret` mounts.',
      'Pin base image tags or digests instead of `:latest`.',
    ],
    validation: 'Run container healthcheck or smoke test against `127.0.0.1` and confirm exit code 0.',
  },
  pytest: {
    name: 'pytest-targeted-runner',
    description: 'Runs focused pytest suites with concise failure diagnostics. Use when fixing Python bugs or validating test changes.',
    steps: [
      'Run targeted tests first: `pytest -q <path>::<test_name> --tb=short`.',
      'Re-run the enclosing test module once the targeted test passes.',
      'Run the full test suite and linter before finishing.',
    ],
    gotchas: [
      'Check active virtualenv (`which pytest`) before running to avoid system Python mismatches.',
      'Avoid modifying shared fixtures without checking downstream test consumers.',
    ],
    validation: 'Confirm `pytest -q` exits 0 with zero skipped regressions.',
  },
  gh: {
    name: 'github-pr-triage',
    description: 'Inspects GitHub PR diffs, CI checks, and review threads via gh CLI. Use when reviewing or triaging pull requests.',
    steps: [
      'Check PR metadata and CI status with `gh pr view <num> --json title,state,statusCheckRollup`.',
      'Inspect failing check logs via `gh run view <id> --log-failed`.',
      'Summarize blocking issues with file and line references before commenting.',
    ],
    gotchas: [
      'Confirm before posting public PR comments, merging, or closing issues.',
      'Check `gh auth status` if rate-limited or targeting an Enterprise host.',
    ],
    validation: 'Re-run `gh pr checks <num>` to confirm all required checks are green.',
  },
  npm: {
    name: 'node-test-and-lint',
    description: 'Runs Node.js tests, typechecks, and package audits cleanly. Use when modifying JavaScript or TypeScript codebases.',
    steps: [
      'Inspect `package.json` scripts and lockfile before choosing the package manager (`npm`, `pnpm`, or `yarn`).',
      'Run targeted unit tests first (`node --test <file>` or the repo test script).',
      'Run the full test suite and linter/typecheck before concluding.',
    ],
    gotchas: [
      'Avoid installing unapproved packages or mutating lockfiles without explicit confirmation.',
      'Verify the active Node.js version matches `engines.node` in `package.json`.',
    ],
    validation: 'Confirm the full test suite exits 0 with zero failed or skipped regressions.',
  },
  go: {
    name: 'go-test-and-vet',
    description: 'Runs Go unit tests, race detection, and static analysis. Use when editing Go packages or debugging test failures.',
    steps: [
      'Run targeted package tests first: `go test -v ./path/to/pkg -run TestName`.',
      'Run static checks with `go vet ./...` and check formatting with `gofmt -l .`.',
      'Run `go test -race ./...` on modified packages before finishing.',
    ],
    gotchas: [
      'Check `go.mod` toolchain version and workspace `go.work` overrides before changing dependencies.',
      'Avoid running `go get -u` across unrelated modules.',
    ],
    validation: 'Confirm `go test -race ./...` and `go vet ./...` both exit 0.',
  },
  cargo: {
    name: 'rust-cargo-check',
    description: 'Validates Rust crates with cargo check, clippy, and targeted tests. Use when editing Rust code.',
    steps: [
      'Run `cargo check --all-targets` for fast compiler feedback.',
      'Run targeted tests with `cargo test <test_name>` and lint with `cargo clippy --all-targets`.',
      'Run `cargo fmt --check` before finalizing edits.',
    ],
    gotchas: [
      'Check workspace member crates (`-p <crate>`) to avoid rebuilding unrelated targets.',
      'Avoid modifying `Cargo.lock` unless dependency changes are intentional.',
    ],
    validation: 'Confirm `cargo test` and `cargo clippy` pass with zero errors.',
  },
};

const GITHUB_ACTIONS_TEMPLATE = {
  name: 'github-actions-ci-debugger',
  description: 'Audits and debugs GitHub Actions workflows, triggers, and failing CI jobs. Use when editing .github/workflows/ or fixing CI failures.',
  steps: [
    'Inspect `.github/workflows/*.yml` for trigger conditions, matrix configs, permissions, and pinned action SHAs.',
    'Reproduce failing test or build steps locally before editing workflow YAML.',
    'Verify least-privilege `permissions:` blocks and avoid interpolating untrusted PR inputs in `run:` scripts.',
  ],
  gotchas: [
    'Pin third-party actions to full commit SHAs rather than mutable tags like `@v4` or `@main`.',
    'Never print secrets or `${{ secrets.* }}` values in shell logs or artifact uploads.',
  ],
  validation: 'Confirm workflow YAML syntax is valid and local build/test commands match CI steps.',
};

const STACK_TEMPLATES = {
  terraform: COMMAND_TEMPLATES.terraform,
  kubernetes: COMMAND_TEMPLATES.kubectl,
  docker: COMMAND_TEMPLATES.docker,
  python: COMMAND_TEMPLATES.pytest,
  node: COMMAND_TEMPLATES.npm,
  typescript: COMMAND_TEMPLATES.npm,
  go: COMMAND_TEMPLATES.go,
  rust: COMMAND_TEMPLATES.cargo,
  'github-actions': GITHUB_ACTIONS_TEMPLATE,
};

function sanitizeSingleLine(str, maxLen = 220) {
  const cleaned = String(str || '').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  // Truncate cleanly at a word boundary (never mid-word)
  const slice = cleaned.slice(0, maxLen - 1);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace > Math.floor(maxLen * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[,;:\s]+$/, '')}…`;
}

function renderDeterministicTemplate({ name, description, rationale, steps, gotchas, validation }) {
  const safeDesc = sanitizeSingleLine(description);
  const stepLines = steps.map((s, i) => `${i + 1}. ${s}`).join('\n');
  const gotchaLines = gotchas.map(g => `- ${g}`).join('\n');
  return [
    '---',
    `name: ${name}`,
    `description: ${safeDesc}`,
    '---',
    `# ${name}`,
    '',
    '## When to Use',
    rationale,
    '',
    '## Procedure',
    stepLines,
    '',
    '## Gotchas',
    gotchaLines,
    '',
    '## Validation',
    `- ${validation}`,
    '',
  ].join('\n');
}

/**
 * Generate offline deterministic skill suggestions with zero API calls.
 * Inspects unported cross-tool skills, recurring CLI command verbs, MCP servers/tools,
 * repo stacks, and recurring tool-chain workflows across Gemini + Antigravity/Jetski.
 * Returns [] on minimal/empty manifests.
 */
function generateDeterministicSuggestions(manifest) {
  const m = manifest || {};
  const MAX_SUGGESTIONS = 5;
  const existingGemini = new Set((m.skills || []).map(s => (s.name || '').toLowerCase()));
  const existingSlugs = new Set((m.skills || []).map(s => slugify(s.name || '', '')));
  const suggestions = [];
  const added = new Set();

  const pushSuggestion = (item) => {
    const key = slugify(item.name, '');
    if (!key || existingGemini.has(key) || existingSlugs.has(key) || added.has(key) || suggestions.length >= MAX_SUGGESTIONS) return false;
    const safeDesc = sanitizeSingleLine(item.description);
    if (SECRET_LEAK_RE.test(safeDesc)) return false;
    item.name = key;
    item.description = safeDesc;
    item.lint = lintSkillMarkdown(item.skill_template, key);
    item.install_path = `~/.gemini/skills/${key}/SKILL.md`;
    added.add(key);
    suggestions.push(item);
    return true;
  };

  const { allTools, allChains, allCommandVerbs, allChainPatterns } = collectAllUsageData(m);

  // 1. Unported skills from other installed AI tools (cap at 2 so other signal types also surface)
  const otherSources = [
    { tool: 'Claude Code', list: m.claude?.skills || [] },
    { tool: 'Antigravity', list: m.antigravity?.skills || [] },
    { tool: 'Antigravity CLI', list: m.antigravity_cli?.skills || [] },
    { tool: 'Antigravity IDE', list: m.antigravity_ide?.skills || [] },
    { tool: 'Jetski', list: m.jetski?.skills || [] },
    { tool: 'Agents Hub', list: m.agents_hub?.skills || [] },
    { tool: 'Cursor', list: m.cursor?.skills || [] },
    { tool: 'Codex CLI', list: m.codex?.skills || [] },
    { tool: 'OpenCode', list: m.opencode?.skills || [] },
    { tool: 'Continue', list: m.continue_dev?.skills || [] },
    { tool: 'Windsurf', list: m.windsurf?.skills || [] },
    { tool: 'GitHub Copilot', list: m.copilot?.skills || [] },
    { tool: 'Cline / Roo', list: m.cline_roo?.skills || [] },
  ];

  // Count how many distinct non-empty cross-tool skill sources have candidates
  const candidateSources = otherSources
    .map(({ tool, list }) => ({
      tool,
      candidates: (list || []).filter(sk => {
        if (!sk?.name || !sk.description) return false;
        if (sk.frontmatter_valid === false) return false;
        if (Array.isArray(sk.secret_hits) && sk.secret_hits.length > 0) return false;
        const slug = slugify(sk.name, '');
        if (!slug || existingGemini.has(slug) || existingGemini.has(sk.name.toLowerCase()) || existingSlugs.has(slug)) return false;
        return !SECRET_LEAK_RE.test(String(sk.description));
      }),
    }))
    .filter(src => src.candidates.length > 0);

  let unportedCount = 0;
  const maxPerSource = candidateSources.length > 1 ? 1 : 2;
  for (const { tool, candidates } of candidateSources) {
    let fromThisSource = 0;
    for (const sk of candidates) {
      const slug = slugify(sk.name);
      const cleanDesc = sanitizeSingleLine(sk.description);
      const desc = cleanDesc.length >= 20
        ? cleanDesc
        : `${cleanDesc}. Use when running this workflow in Gemini CLI.`;
      const rationale = `Already configured in ${tool} (${candidates.length} unported skill${candidates.length === 1 ? '' : 's'} detected) but missing from ~/.gemini/skills/. Porting keeps your workflows consistent across tools.`;
      const pushed = pushSuggestion({
        name: slug,
        description: desc,
        rationale,
        source: 'deterministic',
        evidence_strength: 'deterministic',
        skill_template: renderDeterministicTemplate({
          name: slug,
          description: desc,
          rationale,
          steps: [
            `Review the existing ${tool} skill instructions for \`${sk.name}\`.`,
            'Replace any tool-specific identifiers with portable procedural steps.',
            'Test activation in a Gemini CLI session with representative prompts.',
          ],
          gotchas: [
            `Verify any scripts or references from ${tool} are copied alongside SKILL.md.`,
            'Confirm destructive operations require explicit user confirmation.',
          ],
          validation: `Verify \`~/.gemini/skills/${slug}/SKILL.md\` loads cleanly and activates on trigger phrases.`,
        }),
      });
      if (pushed) {
        unportedCount++;
        fromThisSource++;
      }
      if (fromThisSource >= maxPerSource || unportedCount >= 2) break;
    }
    if (unportedCount >= 2) break;
  }

  // 2. Recurring CLI command verbs across Gemini conversations AND all Antigravity/Jetski flavors
  const verbAlias = { pnpm: 'npm', yarn: 'npm', node: 'npm', npx: 'npm', python: 'pytest', python3: 'pytest', uv: 'pytest' };
  const mergedVerbs = Object.create(null);
  for (const [verb, count] of Object.entries(allCommandVerbs)) {
    const raw = String(verb || '').toLowerCase();
    const mapped = COMMAND_TEMPLATES[raw] ? raw : (verbAlias[raw] || raw);
    if (!COMMAND_TEMPLATES[mapped]) continue;
    if (!mergedVerbs[mapped]) mergedVerbs[mapped] = { total: 0, rawCounts: [] };
    mergedVerbs[mapped].total += count;
    mergedVerbs[mapped].rawCounts.push([raw, count]);
  }
  let verbAdded = 0;
  for (const [verb, info] of Object.entries(mergedVerbs).sort((a, b) => b[1].total - a[1].total)) {
    if (info.total < 5) continue;
    const tpl = COMMAND_TEMPLATES[verb];
    if (!tpl) continue;
    const topRawVerbs = info.rawCounts
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([v]) => `\`${v}\``)
      .join('/');
    const rationale = `Detected ${info.total.toLocaleString()} ${topRawVerbs} command invocations across recorded sessions without a dedicated Gemini skill.`;
    if (pushSuggestion({
      name: tpl.name,
      description: tpl.description,
      rationale,
      source: 'deterministic',
      evidence_strength: 'deterministic',
      skill_template: renderDeterministicTemplate({ ...tpl, rationale }),
    })) {
      verbAdded++;
      if (verbAdded >= 2) break;
    }
  }

  // 3. MCP server workflow templates:
  //    (a) Recurring mcp_<server>_* tool clusters (>= 5 calls)
  const mcpGroups = Object.create(null);
  for (const [toolName, count] of Object.entries(allTools)) {
    const match = toolName.match(/^mcp_([a-zA-Z0-9_-]+?)_(.+)$/);
    if (!match) continue;
    const server = match[1];
    if (!mcpGroups[server]) mcpGroups[server] = { total: 0, tools: [] };
    mcpGroups[server].total += count;
    mcpGroups[server].tools.push(toolName);
  }
  let mcpAdded = 0;
  for (const [server, data] of Object.entries(mcpGroups).sort((a, b) => b[1].total - a[1].total)) {
    if (data.total < 5) continue;
    const name = slugify(`${server}-workflow`);
    const desc = `Standardizes repeatable ${server} MCP operations. Use when automating multi-step ${server} tasks.`;
    const rationale = `Called ${server} MCP tools ${data.total} times (${data.tools.slice(0, 4).join(', ')}).`;
    if (pushSuggestion({
      name,
      description: desc,
      rationale,
      source: 'deterministic',
      evidence_strength: 'deterministic',
      skill_template: renderDeterministicTemplate({
        name,
        description: desc,
        rationale,
        steps: [
          `Confirm the \`${server}\` MCP server is reachable with a read-only call first.`,
          `Execute the scoped workflow using: ${data.tools.slice(0, 5).map(t => `\`${t}\``).join(', ')}.`,
          'Summarize state changes and verify outputs before completing.',
        ],
        gotchas: [
          `Restrict \`${server}\` with \`includeTools\` in settings.json to enforce least privilege.`,
          'Confirm write/mutating MCP calls with the user before execution.',
        ],
        validation: `Re-query state using a read-only \`${server}\` MCP tool to confirm expected results.`,
      }),
    })) {
      mcpAdded++;
      if (mcpAdded >= 2) break;
    }
  }

  //    (b) Configured mcp_inventory servers lacking a Gemini skill workflow
  if (mcpAdded === 0 && Array.isArray(m.mcp_inventory) && m.mcp_inventory.length > 0) {
    // Prefer healthy servers (no hardcoded secrets, valid path)
    const sortedServers = [...m.mcp_inventory].sort((a, b) => {
      const aHealthy = !a.has_hardcoded_secret && a.path_valid !== false ? 0 : 1;
      const bHealthy = !b.has_hardcoded_secret && b.path_valid !== false ? 0 : 1;
      if (aHealthy !== bHealthy) return aHealthy - bHealthy;
      return String(a.name || '').localeCompare(String(b.name || ''));
    });
    const uniqueServerNames = [...new Set(sortedServers.map(s => s?.name).filter(Boolean))];
    const mcpCalls = allTools.call_mcp_tool || 0;
    for (const srv of sortedServers) {
      if (!srv?.name) continue;
      const baseSlug = slugify(srv.name, '');
      if (!baseSlug || existingGemini.has(baseSlug) || existingSlugs.has(baseSlug)) continue;
      const name = slugify(`${baseSlug}-mcp-workflow`);
      const desc = `Guides safe, read-first workflows for the ${srv.name} MCP server. Use when querying or automating ${srv.name} tasks.`;
      const callNote = mcpCalls > 0 ? ` and ${mcpCalls.toLocaleString()} MCP tool calls recorded` : '';
      const rationale = `Detected ${uniqueServerNames.length} configured MCP server(s) (${uniqueServerNames.slice(0, 4).join(', ')}${uniqueServerNames.length > 4 ? ', ...' : ''})${callNote} without a matching Gemini workflow skill for \`${srv.name}\`.`;
      if (pushSuggestion({
        name,
        description: desc,
        rationale,
        source: 'deterministic',
        evidence_strength: 'deterministic',
        skill_template: renderDeterministicTemplate({
          name,
          description: desc,
          rationale,
          steps: [
            `Verify \`${srv.name}\` MCP server connectivity with a read-only discovery or list call.`,
            `Gather context and inspect target state via \`${srv.name}\` tools before proposing changes.`,
            'Execute scoped updates and summarize exact IDs or URLs modified.',
          ],
          gotchas: [
            `Scope \`${srv.name}\` with \`includeTools\` and \`mcp.allowed\` in ~/.gemini/settings.json.`,
            'Always confirm write or mutating MCP calls with the user before execution.',
          ],
          validation: `Re-read the affected resource through \`${srv.name}\` to confirm the expected final state.`,
        }),
      })) {
        mcpAdded++;
        break;
      }
    }
  }

  // 4. Detected repo stacks lacking matching skills (node, python, go, terraform, github-actions, etc.)
  const stackCounts = Object.create(null);
  for (const r of (m.repos || [])) {
    for (const st of (r.stack || [])) {
      const k = String(st).toLowerCase();
      stackCounts[k] = (stackCounts[k] || 0) + 1;
    }
  }
  let stackAdded = 0;
  for (const [st, count] of Object.entries(stackCounts).sort((a, b) => b[1] - a[1])) {
    const tpl = STACK_TEMPLATES[st];
    if (!tpl) continue;
    const rationale = `Detected \`${st}\` stack in ${count} scanned repository/repositories without a matching Gemini skill.`;
    if (pushSuggestion({
      name: tpl.name,
      description: tpl.description,
      rationale,
      source: 'deterministic',
      evidence_strength: 'deterministic',
      skill_template: renderDeterministicTemplate({ ...tpl, rationale }),
    })) {
      stackAdded++;
      if (stackAdded >= 2) break;
    }
  }

  // 5. Recurring behavioral tool-chain patterns across Gemini + Antigravity/Jetski (fills remaining slots)
  if (suggestions.length < MAX_SUGGESTIONS) {
    const chainCounts = { ...allChainPatterns };
    if (Object.keys(chainCounts).length === 0 && allChains.length > 0) {
      for (const c of aggregateToolChains(allChains)) {
        chainCounts[c.fingerprint] = (chainCounts[c.fingerprint] || 0) + c.count;
      }
    }
    const sortedChains = Object.entries(chainCounts)
      .filter(([, cnt]) => cnt >= 5)
      .sort((a, b) => b[1] - a[1]);

    const editVerify = sortedChains.find(([fp]) =>
      /(?:read_file|view_file).*→.*(?:edit_file|replace_file_content|write_to_file|write_file).*→.*(?:run_command|run_shell_command|ShellTool|Bash)/i.test(fp) ||
      /(?:edit_file|replace_file_content).*→.*(?:run_command|run_shell_command|ShellTool|Bash)/i.test(fp)
    );
    if (editVerify) {
      const [fp, cnt] = editVerify;
      const rationale = `Observed the edit-and-verify tool chain \`${fp}\` ${cnt} times across recorded sessions.`;
      pushSuggestion({
        name: 'edit-verify-workflow',
        description: 'Enforces a disciplined read, minimal edit, and targeted verification loop. Use when implementing fixes or refactors.',
        rationale,
        source: 'deterministic',
        evidence_strength: 'deterministic',
        skill_template: renderDeterministicTemplate({
          name: 'edit-verify-workflow',
          description: 'Enforces a disciplined read, minimal edit, and targeted verification loop. Use when implementing fixes or refactors.',
          rationale,
          steps: [
            'Read the target file and its corresponding unit tests before editing.',
            'Apply the minimal scoped change without altering unrelated code.',
            'Run targeted tests immediately after editing, then run the full suite and inspect `git diff`.',
          ],
          gotchas: [
            'Never assume a test command or build flag without checking project config first.',
            'Inspect full error output before retrying failed commands.',
          ],
          validation: 'Confirm all unit tests pass and `git status` shows only intended changes.',
        }),
      });
    }
  }

  return suggestions;
}

// ─── Prompt Builders ─────────────────────────────────────────────────

function buildIdentifierPrompt(manifest) {
  const convos = manifest.conversations || {};
  const existingSkills = (manifest.skills || []).map(s => s.name || '');
  const claudeSkills = ((manifest.claude || {}).skills || []).map(s => s.name || '');
  const { allPrompts, allTools, allChains } = collectAllUsageData(manifest);

  const patterns = aggregatePromptPatterns(allPrompts);
  const chainPatterns = aggregateToolChains(allChains);
  const mcpServers = Object.keys(manifest.settings?.mcp_servers || {});

  return `You are a pattern analyzer. Identify the top 3-5 repeating workflow patterns from this developer's usage data that would benefit from being codified as reusable agent skills.

## Existing Skills (do NOT duplicate)
Gemini: ${JSON.stringify(existingSkills)}
Claude: ${JSON.stringify(claudeSkills)}

## Available MCP Servers: ${JSON.stringify(mcpServers)}

## Tool Usage (sorted by frequency)
${JSON.stringify(Object.entries(allTools).sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, v]) => `${k}: ${v}`), null, 2)}

## Repeating Workflow Patterns (pre-clustered from ${allPrompts.length} prompts)
${JSON.stringify(patterns, null, 2)}

## Tool Chain Patterns (behavioral — what the user actually does)
${JSON.stringify(chainPatterns, null, 2)}

## Domain Topics (what the model thinks about most)
${JSON.stringify(Object.entries(convos.thought_topics_top_15 || {}).sort((a, b) => b[1] - a[1]).slice(0, 10))}

## Code Repository Configs
${buildRepoContext(manifest.repos)}

## Task
Identify 3-5 skill candidates. For each, provide:
1. \`name\` — kebab-case
2. \`description\` — one-line trigger description ("... Use when ...")
3. \`rationale\` — which pattern cluster, with frequency counts
4. \`key_tools\` — list of exact tool names from the data above
5. \`example_prompts\` — 2-3 real user prompts from the data that would trigger this skill
6. \`evidence_strength\` — "strong" (≥3 occurrences, ≥2 projects or ≥6 in 1 project) or "moderate" (2+ occurrences)

Return valid JSON array with keys: name, description, rationale, key_tools, example_prompts, evidence_strength`;
}

function buildSingleSkillWriterPrompt(candidate, manifest) {
  const mcpServers = Object.keys(manifest.settings?.mcp_servers || {});

  return `You are a Gemini CLI skill engineer. Write ONE production-grade SKILL.md following the Agent Skills specification (agentskills.io/skill-creation/best-practices).

## Skill Design Principles

1. **Add what the agent lacks, omit what it knows.** Jump to project-specific procedures, gotchas, and conventions.
2. **Favor procedures over declarations.** Write reusable methods, not specific answers.
3. **Provide defaults, not menus.** One clear approach with escape hatches.
4. **Match specificity to fragility.** Exact on brittle operations, flexible on resilient ones.
5. **Include Gotchas sections.** Environment-specific traps.
6. **Include validation loops.** Verify steps after multi-step workflows.

## Available MCP Servers: ${JSON.stringify(mcpServers)}

## Exemplar SKILL.md

\`\`\`markdown
---
name: email-triage
description: Triages inbox to Inbox Zero. Use when user wants to clean up or process emails.
---
# Email Triage Skill

## Step 1: Bulk Archive Noisy Categories
Use \`gmail.search\` with these exact queries and \`gmail.modify\` to remove INBOX label:
1. **Read Labeled:** Query: \`in:inbox is:read has:userlabels\`
2. **Groups:** Query: \`in:inbox (label:Groups/AI-Breakfast OR label:Groups/Cloudtop)\`

## Gotchas
- Labels are case-sensitive. Use exact names from the user's Gmail.
- \`gmail.batchModify\` maxes at 1000 messages. Loop if larger.

## Validation
After archival, run \`gmail.search\` with \`in:inbox\` and confirm count dropped.

## Best Practices
- Never archive personal, unread, important threads without confirmation
- Batch tool calls to minimize context window usage
\`\`\`

## Skill to Write

${JSON.stringify(candidate, null, 2)}

## Task

Write a complete SKILL.md for this skill. Include:
- YAML frontmatter (name + description optimized for agent activation)
- Procedural steps referencing exact tool names and parameters
- A "Gotchas" section with environment-specific traps
- A "Validation" section with verification commands
- A "Best Practices" section

Return valid JSON object with keys: name, description, rationale, skill_template
The \`skill_template\` must be the FULL SKILL.md content (YAML frontmatter + markdown body).`;
}

// ─── Progress Bar & Concurrency Helper ───────────────────────────────

function progressBar(current, total, label, width = 30) {
  if (!total || total <= 0) return;
  const pct = Math.round((current / total) * 100);
  const filled = Math.round((current / total) * width);
  const bar = '█'.repeat(filled) + '░'.repeat(width - filled);
  process.stderr.write(`\r  ${label} [${bar}] ${current}/${total} (${pct}%)`);
  if (current >= total) process.stderr.write('\n');
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  async function runWorker() {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await worker(items[idx], idx);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => runWorker());
  await Promise.all(workers);
  return results;
}

function buildFallbackSkill(candidate, fallbackReason) {
  const name = slugify(candidate.name, 'suggested-skill');
  const desc = candidate.description || `Automates ${name} workflow. Use when performing this recurring task.`;
  const tools = (candidate.key_tools || []).join(', ');
  const prompts = (candidate.example_prompts || []).map(p => `- "${p}"`).join('\n');
  const template = `---\nname: ${name}\ndescription: ${desc}\n---\n# ${name}\n\n## When to Use\n${candidate.rationale || 'Recurring workflow detected in session history.'}\n\n## Procedure\n1. Understand the user's intent from their prompt.\n2. Use the available tools (${tools || 'relevant CLI/MCP tools'}) to implement the workflow.\n3. Verify the outcome before reporting completion.\n\n## Key Tools\n${(candidate.key_tools || []).map(t => '- `' + t + '`').join('\n') || '- Standard CLI tools'}\n\n## Example Triggers\n${prompts || '- Ask to run this workflow'}\n\n## Gotchas\n- Validate inputs before running commands.\n- Confirm destructive operations with the user.\n\n## Validation\n- Verify the final state matches the user's expectation.`;
  return {
    name,
    description: desc,
    rationale: candidate.rationale || '',
    evidence_strength: candidate.evidence_strength || 'strong',
    source: 'ai-fallback',
    ...(fallbackReason ? { fallback_reason: fallbackReason } : {}),
    install_path: `~/.gemini/skills/${name}/SKILL.md`,
    skill_template: template,
    lint: lintSkillMarkdown(template, name),
  };
}

// ─── Two-Stage Hybrid Pipeline ───────────────────────────────────────

async function suggestSkills(manifest, opts = {}) {
  const {
    apiKey,
    project,
    location,
    useVertex,
    model,
    fetchImpl,
    tokenProvider,
    timeoutMs,
    maxRetries,
    baseDelayMs,
    includeDeterministic = true,
    quiet = false,
  } = opts;

  const log = (...args) => { if (!quiet) console.log(...args); };
  const deterministic = includeDeterministic ? generateDeterministicSuggestions(manifest) : [];
  const auth = resolveAuthConfig({ apiKey, project, location, useVertex });

  if (auth.mode === 'none') {
    if (deterministic.length > 0) {
      log(`  ℹ No API key set — generated ${deterministic.length} offline deterministic skill suggestion(s)`);
    } else {
      log('  ℹ No API key set — no offline deterministic skill patterns matched (set GEMINI_API_KEY or GOOGLE_CLOUD_PROJECT for AI suggestions)');
    }
    return deterministic;
  }

  // Evidence gate — check pattern strength before spending API tokens
  const { allPrompts, allChains } = collectAllUsageData(manifest);
  const patterns = aggregatePromptPatterns(allPrompts);
  const chainPatterns = aggregateToolChains(allChains);
  const evidence = checkEvidenceThreshold(patterns, chainPatterns, allPrompts);

  if (!evidence.pass) {
    log(`  📊 Evidence gate: ${evidence.reason}`);
    const weakSuggestions = patterns.slice(0, 3).map(p => ({
      name: `pattern-${slugify(p.examples[0]?.split(/\s+/).slice(0, 3).join(' '), 'detected')}`,
      description: p.examples[0] || 'Detected repeating pattern',
      rationale: `Seen ${p.count} times across ${p.project_count || 1} project(s). Needs more repetition for confident extraction.`,
      evidence_strength: 'weak',
      source: 'pattern',
      skill_template: null,
    }));
    return [...deterministic, ...weakSuggestions];
  }

  log(`  📊 Evidence gate passed: ${evidence.reason}`);

  const client = createGeminiClient({
    apiKey,
    project,
    location,
    useVertex,
    fetchImpl,
    tokenProvider,
    timeoutMs,
    maxRetries,
    baseDelayMs,
  });

  const idModels = resolveModelChain(IDENTIFIER_MODELS, model);
  const wrModels = resolveModelChain(WRITER_MODELS, model);

  // Stage 1: Identify candidates (fast GA flash-lite chain)
  log(`  📋 Stage 1: Identifying skill candidates (${idModels[0]})...`);
  let stage1;
  try {
    stage1 = await generateWithFallback(
      client,
      idModels,
      {
        prompt: buildIdentifierPrompt(manifest),
        temperature: 0.3,
        maxOutputTokens: 2048,
        responseMimeType: 'application/json',
        responseSchema: IDENTIFIER_SCHEMA,
      },
      {
        parse: extractJSON,
        onAttempt: ({ phase, model: m, error, value }) => {
          if (phase === 'try') log(`    [identify] Trying ${m}...`);
          else if (phase === 'empty') log(`    [identify] ⚠ ${m} returned empty, trying next...`);
          else if (phase === 'error') log(`    [identify] ⚠ ${m}: ${(error?.message || '').slice(0, 100)}`);
          else if (phase === 'ok') log(`    [identify] ✓ ${m} — ${Array.isArray(value) ? value.length + ' items' : 'ok'}`);
        },
      }
    );
  } catch (err) {
    log(`  ⚠ AI skill identification aborted: ${err.message}`);
    return deterministic;
  }

  const candidates = Array.isArray(stage1?.value) ? stage1.value : [];
  if (!candidates.length) {
    log('  ⚠ No AI skill candidates identified');
    return deterministic;
  }

  // Stage 2: Write each skill with bounded concurrency (max 3)
  log(`  ✏️  Stage 2: Writing ${candidates.length} skill(s) (${wrModels[0]}, concurrency=3)...`);
  let completed = 0;
  const stage2Diagnostics = [];
  if (!quiet) progressBar(0, candidates.length, '✏️  Writing');

  let authFailed = false;
  const written = await mapWithConcurrency(candidates, 3, async (candidate) => {
    if (authFailed) {
      completed++;
      if (!quiet) progressBar(completed, candidates.length, '✏️  Writing');
      return buildFallbackSkill(candidate, 'Authentication error in sibling request');
    }

    let stage2;
    try {
      stage2 = await generateWithFallback(
        client,
        wrModels,
        {
          prompt: buildSingleSkillWriterPrompt(candidate, manifest),
          temperature: 0.4,
          maxOutputTokens: 4096,
          responseMimeType: 'application/json',
          responseSchema: WRITER_SCHEMA,
        },
        { parse: extractJSON }
      );
    } catch (err) {
      if (err?.isAuthError) authFailed = true;
      stage2Diagnostics.push(`${candidate.name}: ${err.message}`);
      completed++;
      if (!quiet) progressBar(completed, candidates.length, '✏️  Writing');
      return buildFallbackSkill(candidate, err.message);
    }

    completed++;
    if (!quiet) progressBar(completed, candidates.length, '✏️  Writing');

    const rawObj = Array.isArray(stage2?.value) ? stage2.value[0] : stage2?.value;
    if (rawObj && rawObj.skill_template) {
      const name = slugify(rawObj.name || candidate.name, 'suggested-skill');
      return {
        ...rawObj,
        name,
        rationale: rawObj.rationale || candidate.rationale || '',
        evidence_strength: candidate.evidence_strength || 'strong',
        source: 'ai',
        model_used: stage2.model,
        install_path: `~/.gemini/skills/${name}/SKILL.md`,
        lint: lintSkillMarkdown(rawObj.skill_template, name),
      };
    }

    const reason = stage2?.errors?.map(e => e.message).slice(-1)[0] || 'Model returned incomplete skill JSON';
    stage2Diagnostics.push(`${candidate.name}: ${reason}`);
    return buildFallbackSkill(candidate, reason);
  });

  if (stage2Diagnostics.length > 0) {
    log(`  ⚠ Stage 2 fallback used for ${stage2Diagnostics.length} skill(s): ${stage2Diagnostics.join('; ').slice(0, 200)}`);
  }

  const aiSkills = written.filter(s => s && s.name);
  const aiNames = new Set(aiSkills.map(s => s.name.toLowerCase()));
  const extraDeterministic = deterministic.filter(d => !aiNames.has(d.name.toLowerCase()));
  log(`  ✓ ${aiSkills.length}/${candidates.length} AI skills written${extraDeterministic.length ? ` (+${extraDeterministic.length} deterministic)` : ''}`);
  return [...aiSkills, ...extraDeterministic];
}

module.exports = {
  suggestSkills,
  generateDeterministicSuggestions,
  lintSkillMarkdown,
  IDENTIFIER_MODELS,
  WRITER_MODELS,
  // Exported for unit testing
  _testing: {
    aggregatePromptPatterns,
    aggregateToolChains,
    checkEvidenceThreshold,
    buildRepoContext,
    buildIdentifierPrompt,
    buildSingleSkillWriterPrompt,
    extractJSON,
    collectAllUsageData,
    generateDeterministicSuggestions,
    lintSkillMarkdown,
    slugify,
    mapWithConcurrency,
  },
};
