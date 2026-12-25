#!/usr/bin/env node
/**
 * Gemini CLI Environment Scanner — v4.0
 * Zero-dependency security, maturity, and ecosystem auditor for Gemini CLI,
 * Claude Code, Antigravity 2.0, Jetski, Cursor, Codex, Copilot, Windsurf,
 * Continue, JetBrains AI, Cline/Roo, OpenCode, Zed, and Aider.
 *
 * Auth (optional, for AI skill suggestions):
 *   GEMINI_API_KEY / GOOGLE_API_KEY or GOOGLE_CLOUD_PROJECT (Vertex AI ADC).
 */
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { parseArgs: nodeParseArgs } = require('node:util');

const {
  scanSettings, scanCommands, scanGeminiMd, scanSkills, scanAgents,
  scanExtensions, scanPolicies, scanClaude, scanConversations,
  scanProjectGeminiMds, scanRepos, scanAntigravityFlavor, scanJetski,
  scanAgentsHub, scanContinue, scanWindsurf, scanJetBrains,
  scanMemoryTiers, scanSkillExtraction, scanAdminPolicies, scanOpenCode,
  scanCursor, scanCodex, scanCopilot, scanClineRoo, scanZed, scanAider,
  detectDuplicateMcps, isDirOrSymlinkDir, expandHome,
} = require('./lib/scanners');
const { collapseForPrivacy } = require('./lib/privacy');
const { diffManifests, formatDiffSummary } = require('./lib/diff');
const { runDoctor, formatDoctorSummary } = require('./lib/doctor');
const { generateReport, computeScore: reportComputeScore } = require('./lib/report');
const advisorMod = require('./lib/advisor');

const VERSION = require('./package.json').version;
const GITHUB_REPO = 'pauldatta/gemini-cli-scanner';
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'vendor', '__pycache__', 'dist', 'build', '.next',
  '.venv', 'venv', '.cache', '.npm', '.yarn', 'coverage', '.terraform',
]);

const VALID_FORMATS = new Set(['md', 'json', 'sarif', 'html', 'all']);
const VALID_FAIL_ON = new Set(['critical', 'warning']);
const ALL_SCANNERS = new Set([
  'gemini', 'conversations', 'claude', 'antigravity', 'jetski', 'agents',
  'continue', 'windsurf', 'jetbrains', 'opencode', 'cursor', 'codex',
  'copilot', 'cline', 'zed', 'aider', 'memory', 'admin', 'repos',
]);

function getComputeScore() {
  try {
    const scoring = require('./lib/scoring');
    if (typeof scoring.computeScore === 'function') return scoring.computeScore;
  } catch {}
  return reportComputeScore;
}

/** Returns true if version a is strictly greater than version b (semver). */
function semverGt(a, b) {
  const pa = String(a || '').split('.').map(Number);
  const pb = String(b || '').split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return true;
    if ((pa[i] || 0) < (pb[i] || 0)) return false;
  }
  return false;
}

/**
 * Discover git repos under given paths. If a path itself has .git, it's a repo.
 * Otherwise, walk up to maxDepth levels to find child repos (follows symlinks safely).
 */
function discoverRepos(paths, maxDepth = 3, homeDir) {
  const repos = new Set();
  const visited = new Set();
  const depthLimit = Number.isInteger(maxDepth) && maxDepth > 0 ? maxDepth : 3;

  for (const rp of paths) {
    const p = path.resolve(expandHome(rp, homeDir));
    if (!fs.existsSync(p)) { console.error(`  ⚠ Path not found: ${p}`); continue; }
    let isDir = false;
    try { isDir = fs.statSync(p).isDirectory(); } catch { continue; }
    if (!isDir) { console.error(`  ⚠ Not a directory: ${p}`); continue; }
    if (fs.existsSync(path.join(p, '.git'))) { repos.add(p); continue; }
    walkForRepos(p, 0, depthLimit, repos, visited);
  }
  return [...repos];
}

function walkForRepos(dir, depth, maxDepth, repos, visited) {
  if (depth >= maxDepth) return;
  let real;
  try { real = fs.realpathSync(dir); } catch { return; }
  if (visited.has(real)) return;
  visited.add(real);

  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    if (ent.name.startsWith('.') || SKIP_DIRS.has(ent.name)) continue;
    const child = path.join(dir, ent.name);
    if (!isDirOrSymlinkDir(child, ent)) continue;
    if (fs.existsSync(path.join(child, '.git'))) {
      repos.add(child);
    } else {
      walkForRepos(child, depth + 1, maxDepth, repos, visited);
    }
  }
}

function checkForUpdates(log) {
  return new Promise(resolve => {
    const req = https.get(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
      headers: { 'Accept': 'application/vnd.github.v3+json', 'User-Agent': 'gemini-cli-scanner' },
      timeout: 3000,
    }, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const d = JSON.parse(data);
          const latest = (d.tag_name || '').replace(/^v/, '');
          if (latest && semverGt(latest, VERSION)) {
            const body = (d.body || '').split('\n')[0];
            log(`\n📦 Update available: v${VERSION} → v${latest}`);
            if (body) log(`   ${body}`);
            log(`   npx gemini-cli-scanner@latest`);
            log(`   # or: gemini extensions update gemini-cli-scanner\n`);
          }
        } catch {}
        resolve();
      });
    });
    req.on('error', () => resolve());
    req.on('timeout', () => { req.destroy(); resolve(); });
  });
}

function getHelpText() {
  return `gemini-cli-scanner v${VERSION} — Zero-dependency AI Coding Environment Auditor

Usage:
  gemini-cli-scanner [OPTIONS] [REPO_PATHS...]
  gemini-cli-scanner diff <baseline-manifest.json> [OPTIONS]
  gemini-cli-scanner doctor [--apply] [OPTIONS]
  gemini-cli-scanner dashboard [--source DIR] [--port PORT] [--host ADDR] [--no-open]

Core Options:
  -v, --version              Show version and exit
  -h, --help                 Show this help message and exit
  --gemini-dir PATH          Path to .gemini dir (default: <home-dir>/.gemini)
  --home-dir PATH            Home directory for ecosystem scans (default: ~)
  -o, --output, --output-dir PATH  Output directory (default: ./scan-results)
  --repos PATH [PATH..]      Code repo paths or parent directories to scan
  --repo-depth N             Max depth for recursive repo discovery (default: 3, 1-20)
  --chat-days N              Limit conversation history to last N days (>= 1)
  --only LIST                Comma-separated scanner filter (${[...ALL_SCANNERS].join(',')})
  --exclude LIST             Comma-separated scanners to skip

Output & Reporting:
  --format FMT               Output format: md | json | sarif | html | all (default: md)
  --json-only                Write JSON manifest only (alias for --format json)
  --json                     Emit JSON manifest to stdout (implies quiet stderr logs)
  -q, --quiet                Suppress progress output
  --diff PATH                Compare current scan against a baseline manifest JSON
  --include-prompts          Include raw prompts/content in JSON manifest (disables privacy collapse)

CI Gating & Remediation:
  --min-score N              Exit code 2 if maturity score < N (0-100)
  --fail-on LEVEL            Exit code 2 on findings: critical | warning
  --fix                      Run environment doctor checks (dry-run by default)
  --apply                    With doctor/--fix, apply safe non-destructive fixes (.bak backups)

AI Suggestions & Updates:
  --skip-suggestions         Skip skill suggestions (no API key needed)
  --model ID                 Override Gemini model ID for AI skill suggestions
  --skip-update-check        Skip remote version check
`;
}

function parseStrictInt(raw, flagName, { min, max }) {
  if (raw === undefined || raw === '') return null;
  if (!/^-?\d+$/.test(String(raw).trim())) {
    throw new Error(`Invalid integer for ${flagName}: "${raw}"`);
  }
  const n = parseInt(String(raw).trim(), 10);
  if (min !== undefined && n < min) {
    throw new Error(`${flagName} must be >= ${min} (got ${n})`);
  }
  if (max !== undefined && n > max) {
    throw new Error(`${flagName} must be <= ${max} (got ${n})`);
  }
  return n;
}

function parseListFlag(raw) {
  if (!raw) return null;
  const items = String(raw).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  return items.length ? new Set(items) : null;
}

/**
 * Parse and strictly validate CLI arguments.
 * Exported as `parseArgs` for unit tests and `tui.js` integration.
 */
function parseArgs(argv = process.argv.slice(2)) {
  const args = [...argv];
  let subcommand = null;
  if (args[0] === 'doctor' || args[0] === 'dashboard' || args[0] === 'scan' || args[0] === 'diff') {
    subcommand = args.shift();
  }

  const defaultHome = os.homedir() || process.env.HOME || '';
  const { values, positionals } = nodeParseArgs({
    args,
    options: {
      'version':           { type: 'boolean', short: 'v', default: false },
      'help':              { type: 'boolean', short: 'h', default: false },
      'gemini-dir':        { type: 'string' },
      'home-dir':          { type: 'string', default: defaultHome },
      'output-dir':        { type: 'string' },
      'output':            { type: 'string', short: 'o' },
      'skip-suggestions':  { type: 'boolean', default: false },
      'json-only':         { type: 'boolean', default: false },
      'json':              { type: 'boolean', default: false },
      'quiet':             { type: 'boolean', short: 'q', default: false },
      'skip-update-check': { type: 'boolean', default: false },
      'include-prompts':   { type: 'boolean', default: false },
      'repos':             { type: 'string', multiple: true, default: [] },
      'chat-days':         { type: 'string', default: '' },
      'repo-depth':        { type: 'string', default: '3' },
      'format':            { type: 'string', default: '' },
      'diff':              { type: 'string', default: '' },
      'min-score':         { type: 'string', default: '' },
      'fail-on':           { type: 'string', default: '' },
      'only':              { type: 'string', default: '' },
      'exclude':           { type: 'string', default: '' },
      'model':             { type: 'string', default: '' },
      'fix':               { type: 'boolean', default: false },
      'apply':             { type: 'boolean', default: false },
      // Dashboard flags (accepted cleanly when subcommand === 'dashboard')
      'source':            { type: 'string', default: '' },
      'port':              { type: 'string', default: '' },
      'host':              { type: 'string', default: '' },
      'no-open':           { type: 'boolean', default: false },
    },
    allowPositionals: true,
    strict: true,
  });

  // Derive default gemini-dir from home-dir when --gemini-dir wasn't explicitly passed
  const homeDir = values['home-dir'] || defaultHome;
  values['home-dir'] = homeDir;
  values['gemini-dir'] = values['gemini-dir'] || path.join(homeDir, '.gemini');
  values['output-dir'] = values['output-dir'] || values.output || './scan-results';

  const restPositionals = [...positionals];
  if (subcommand === 'diff' && !values.diff) {
    if (restPositionals.length > 0) {
      values.diff = restPositionals.shift();
    } else if (!values.help && !values.version) {
      throw new Error('diff subcommand requires a baseline manifest path (e.g. gemini-cli-scanner diff baseline.json)');
    }
  }

  const chatDays = parseStrictInt(values['chat-days'], '--chat-days', { min: 1, max: 36500 });
  const repoDepth = parseStrictInt(values['repo-depth'], '--repo-depth', { min: 1, max: 20 }) ?? 3;
  const minScore = parseStrictInt(values['min-score'], '--min-score', { min: 0, max: 100 });
  const port = parseStrictInt(values.port, '--port', { min: 0, max: 65535 });

  let format = values.format ? values.format.toLowerCase() : (values['json-only'] ? 'json' : 'md');
  if (!VALID_FORMATS.has(format)) {
    throw new Error(`Invalid --format "${values.format}". Expected one of: ${[...VALID_FORMATS].join(', ')}`);
  }

  let failOn = values['fail-on'] ? values['fail-on'].toLowerCase() : null;
  if (failOn && !VALID_FAIL_ON.has(failOn)) {
    throw new Error(`Invalid --fail-on "${values['fail-on']}". Expected one of: critical, warning`);
  }

  const only = parseListFlag(values.only);
  const exclude = parseListFlag(values.exclude);
  const isDoctor = subcommand === 'doctor' || values.fix;

  return {
    subcommand,
    values,
    positionals: restPositionals,
    chatDays,
    repoDepth,
    minScore,
    failOn,
    format,
    only,
    exclude,
    port,
    isDoctor,
    repoPaths: [...(values.repos || []), ...restPositionals],
  };
}

/**
 * Evaluate CI gate thresholds against a completed manifest.
 */
function evaluateCiGate(manifest, { minScore, failOn }) {
  if (minScore === null && !failOn) return null;
  const reasons = [];
  const scoreVal = manifest.sophistication_score?.score ?? manifest.sophistication_score?.total ?? 0;
  const criticals = manifest.advisory?.summary?.critical || 0;
  const warnings = manifest.advisory?.summary?.warnings ?? manifest.advisory?.summary?.warning ?? 0;

  if (minScore !== null && scoreVal < minScore) {
    reasons.push(`Maturity score ${scoreVal} is below --min-score ${minScore}`);
  }
  if (failOn === 'critical' && criticals > 0) {
    reasons.push(`Found ${criticals} critical finding(s) (--fail-on critical)`);
  } else if (failOn === 'warning' && (criticals > 0 || warnings > 0)) {
    reasons.push(`Found ${criticals} critical and ${warnings} warning finding(s) (--fail-on warning)`);
  }

  const passed = reasons.length === 0;
  return {
    min_score: minScore,
    fail_on: failOn,
    passed,
    exit_code: passed ? 0 : 2,
    reasons,
  };
}

/**
 * Execute the full scan pipeline programmatically and return `{ manifest, output, ciGate }`.
 */
async function runScan(parsed, opts = {}) {
  const { values, chatDays, repoDepth, minScore, failOn, only, exclude, repoPaths, isDoctor } = parsed;
  const quiet = !!(values.quiet || values.json || opts.quiet);
  const log = quiet ? () => {} : (msg) => console.log(msg);

  const shouldRun = (name) => {
    if (only && !only.has(name)) return false;
    if (exclude && exclude.has(name)) return false;
    return true;
  };

  const gdir = values['gemini-dir'];
  const home = values['home-dir'];
  const geminiDirExists = fs.existsSync(gdir);

  if (!geminiDirExists) {
    log(`⚠️  ${gdir} not found — Gemini CLI may not be installed or has never been run.`);
    log(`   Install it: https://github.com/google-gemini/gemini-cli`);
    log(`   Or point to a different directory: --gemini-dir /path/to/.gemini`);
    log(`   Continuing scan for other AI tools...\n`);
  }

  log(`🔍 Scanning${geminiDirExists ? ` ${gdir}` : ' (partial — no Gemini CLI directory)'}...`);
  if (!values['skip-update-check'] && !isDoctor && !opts.skipUpdateCheck) {
    await checkForUpdates(log);
  }

  const mcpInventory = [];
  const securityFindings = [];
  const instructionFiles = [];
  const collector = { mcpInventory, securityFindings, instructionFiles, homeDir: home, chatDays };

  const m = {
    scan_timestamp: new Date().toISOString(),
    gemini_dir: gdir,
    home_dir: home,
    scanner_version: VERSION,
    gemini_cli_installed: geminiDirExists,
  };

  // Core Gemini CLI scans
  if (geminiDirExists && shouldRun('gemini')) {
    log('  → Settings & MCP servers...');   m.settings = scanSettings(gdir, collector);
    log('  → Custom commands...');          m.commands = scanCommands(gdir);
    log('  → Global GEMINI.md...');         m.global_gemini_md = scanGeminiMd(gdir, collector);
    log('  → Gemini skills...');            m.skills = scanSkills(gdir, collector);
    log('  → Custom agents...');            m.agents = scanAgents(gdir);
    log('  → Extensions...');               m.extensions = scanExtensions(gdir, collector);
    log('  → Policies...');                 m.policies = scanPolicies(gdir);
  } else {
    if (!geminiDirExists) log('  ⏭  Skipping Gemini CLI scans (directory not found)');
    m.settings = { found: false };
    m.commands = { found: false, count: 0, names: [] };
    m.global_gemini_md = { found: false };
    m.skills = [];
    m.agents = [];
    m.extensions = { found: false, extensions: [] };
    m.policies = { found: false };
  }

  // Claude Code
  if (shouldRun('claude')) {
    log('  → Claude Code (~/.claude)...');
    m.claude = scanClaude(home, collector);
  } else {
    m.claude = { found: false };
  }

  // Conversations & Project GEMINI.md
  if (geminiDirExists && shouldRun('conversations')) {
    if (chatDays) log(`  → Conversations (last ${chatDays} days)...`);
    else log('  → Conversations (all history)...');
    m.conversations = scanConversations(gdir, { chatDays });
    log('  → Project GEMINI.md files...');
    m.project_gemini_mds = scanProjectGeminiMds(gdir, collector);
  } else {
    m.conversations = { found: false };
    m.project_gemini_mds = [];
  }

  // Antigravity 2.0 flavors
  if (geminiDirExists && shouldRun('antigravity')) {
    log('  → Antigravity Desktop (brain, skills, MCP)...'); m.antigravity = scanAntigravityFlavor(gdir, 'antigravity', collector);
    log('  → Antigravity CLI (brain, plugins, history)...'); m.antigravity_cli = scanAntigravityFlavor(gdir, 'antigravity-cli', collector);
    log('  → Antigravity IDE (brain, skills, MCP)...');     m.antigravity_ide = scanAntigravityFlavor(gdir, 'antigravity-ide', collector);
  } else {
    m.antigravity = { found: false };
    m.antigravity_cli = { found: false };
    m.antigravity_ide = { found: false };
  }

  // Jetski & ~/.agents/skills hub
  if (geminiDirExists && shouldRun('jetski')) {
    log('  → Jetski (~/.gemini/jetski)...');
    m.jetski = scanJetski(gdir, collector);
  } else {
    m.jetski = { found: false };
  }
  if (shouldRun('agents')) {
    m.agents_hub = scanAgentsHub(home, collector);
  } else {
    m.agents_hub = { found: false, skills: [] };
  }

  // Ecosystem tools
  m.continue_dev = shouldRun('continue') ? (log('  → Continue (.continue)...'), scanContinue(home, collector)) : { found: false };
  m.windsurf = shouldRun('windsurf') ? (log('  → Windsurf (.codeium)...'), scanWindsurf(home, collector)) : { found: false };
  m.jetbrains = shouldRun('jetbrains') ? (log('  → JetBrains AI & Junie...'), scanJetBrains(home, collector)) : { found: false };
  m.opencode = shouldRun('opencode') ? (log('  → OpenCode (.opencode)...'), scanOpenCode(home, collector)) : { found: false };
  m.cursor = shouldRun('cursor') ? (log('  → Cursor (~/.cursor)...'), scanCursor(home, collector)) : { found: false };
  m.codex = shouldRun('codex') ? (log('  → OpenAI Codex CLI (~/.codex)...'), scanCodex(home, collector)) : { found: false };
  m.copilot = shouldRun('copilot') ? (log('  → GitHub Copilot / VS Code...'), scanCopilot(home, collector)) : { found: false };
  m.cline_roo = shouldRun('cline') ? (log('  → Cline / Roo Code...'), scanClineRoo(home, collector)) : { found: false };
  m.zed = shouldRun('zed') ? (log('  → Zed AI...'), scanZed(home, collector)) : { found: false };
  m.aider = shouldRun('aider') ? (log('  → Aider...'), scanAider(home)) : { found: false };

  // Memory tiers, skill extraction, admin policies
  if (geminiDirExists && shouldRun('memory')) {
    log('  → Memory tiers (4-tier hierarchy)...'); m.memory_tiers = scanMemoryTiers(gdir, collector);
    log('  → Skill extraction state...');          m.skill_extraction = scanSkillExtraction(gdir);
  } else {
    m.memory_tiers = null;
    m.skill_extraction = null;
  }
  m.admin_policies = shouldRun('admin') ? (log('  → Admin policies (system-level)...'), scanAdminPolicies()) : { found: false, files: [], rule_count: 0 };

  // Repos
  if (repoPaths.length && shouldRun('repos')) {
    const discovered = discoverRepos(repoPaths, repoDepth, home);
    log(`  → Discovered ${discovered.length} repos:`);
    for (const rp of discovered) {
      log(`    📁 ${path.basename(rp)}  \x1b[2m${rp}\x1b[0m`);
    }
    log('  → Scanning repo configs...');
    m.repos = scanRepos(discovered, collector);
  } else {
    m.repos = [];
  }

  // Cross-tool duplicate MCP analysis
  detectDuplicateMcps(mcpInventory, securityFindings);

  m.instruction_files = instructionFiles;
  m.mcp_inventory = mcpInventory;
  m.security_findings = securityFindings;

  // v4.0 pipeline order (NEVER creates m._raw_settings):
  //   1. runAdvisory(m)
  //   2. computeScore(m, adv)
  //   3. computeMaturity(adv.recommendations, m.sophistication_score)
  log('  → Running best practices & security advisory...');
  const adv = advisorMod.runAdvisory(m);
  m.advisory = adv;
  const computeScoreFn = getComputeScore();
  m.sophistication_score = computeScoreFn(m, adv);
  if (typeof advisorMod.computeMaturity === 'function') {
    m.advisory.maturity = advisorMod.computeMaturity(adv.recommendations, m.sophistication_score);
  }

  // Skill suggestions (lazy-require lib/suggest so --skip-suggestions stays lightweight)
  if (!values['skip-suggestions'] && !isDoctor) {
    log('  → Suggesting skills...');
    const { suggestSkills } = require('./lib/suggest');
    m.suggested_skills = await suggestSkills(m, {
      apiKey: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY,
      project: process.env.GOOGLE_CLOUD_PROJECT,
      model: values.model || process.env.GEMINI_MODEL || undefined,
      quiet,
    });
  } else {
    m.suggested_skills = [];
  }

  // Optional diff against baseline manifest
  if (values.diff) {
    const diffPath = path.resolve(expandHome(values.diff, home));
    if (!fs.existsSync(diffPath)) {
      throw new Error(`Baseline manifest not found for --diff: ${diffPath}`);
    }
    const baseline = JSON.parse(fs.readFileSync(diffPath, 'utf8'));
    m.diff = diffManifests(baseline, m);
  }

  // Optional doctor checks / safe remediations
  if (isDoctor) {
    m.doctor = runDoctor(m, {
      apply: !!values.apply,
      homeDir: home,
      geminiDir: gdir,
      cwd: opts.cwd || process.cwd(),
    });
  }

  // Optional CI gate evaluation
  const ciGate = evaluateCiGate(m, { minScore, failOn });
  if (ciGate) m.ci_gate = ciGate;

  // Privacy: serialize counts-only manifest by default, full data with --include-prompts
  const output = values['include-prompts'] ? m : collapseForPrivacy(m, { homeDir: home });
  return { manifest: m, output, ciGate };
}

async function main(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    console.error(`Error: ${err.message}\nRun with --help for usage.`);
    process.exit(1);
  }

  // Dashboard subcommand dispatch
  if (parsed.subcommand === 'dashboard') {
    const { startDashboard } = require('./lib/dashboard/server');
    const sourceDir = parsed.values.source || null;
    const port = parsed.port !== null ? parsed.port : 3847;
    const host = parsed.values.host || undefined;
    const noOpen = !!parsed.values['no-open'];
    // Support both legacy positional (sourceDir, port) and v4 options object
    if (host || noOpen) {
      startDashboard({ sourceDir, port, host, noOpen });
    } else {
      startDashboard(sourceDir, port);
    }
    return;
  }

  if (parsed.values.help) {
    console.log(getHelpText());
    return;
  }
  if (parsed.values.version) {
    console.log(`gemini-cli-scanner v${VERSION}`);
    return;
  }

  const { manifest: m, output, ciGate } = await runScan(parsed);
  const { values, format, isDoctor } = parsed;
  const quiet = !!(values.quiet || values.json);
  const log = quiet ? () => {} : (msg) => console.log(msg);

  // --json stdout mode
  if (values.json) {
    process.stdout.write(JSON.stringify(output, null, 2) + '\n');
  } else {
    const outdir = values['output-dir'];
    fs.mkdirSync(outdir, { recursive: true });

    const jp = path.join(outdir, 'gemini-env-manifest.json');
    fs.writeFileSync(jp, JSON.stringify(output, null, 2));
    if (!values['include-prompts']) {
      log('  🔒 Privacy mode: manifest contains counts only (use --include-prompts for raw data)');
    }
    log(`\n✅ JSON manifest: ${jp}`);

    if (format === 'md' || format === 'all') {
      const mp = path.join(outdir, 'gemini-env-report.md');
      fs.writeFileSync(mp, generateReport(m));
      log(`✅ Markdown report: ${mp}`);
    }

    if (format === 'sarif' || format === 'all') {
      const { generateSarif } = require('./lib/reporters/sarif');
      const sp = path.join(outdir, 'gemini-env-report.sarif');
      fs.writeFileSync(sp, JSON.stringify(generateSarif(m), null, 2));
      log(`✅ SARIF report: ${sp}`);
    }

    if (format === 'html' || format === 'all') {
      const { generateHtmlReport } = require('./lib/reporters/html');
      const hp = path.join(outdir, 'gemini-env-report.html');
      fs.writeFileSync(hp, generateHtmlReport(m));
      log(`✅ HTML report: ${hp}`);
    }

    const scoreVal = m.sophistication_score?.score ?? m.sophistication_score?.total ?? 0;
    const scoreMax = m.sophistication_score?.max ?? 100;
    const mat = m.advisory?.maturity || {};
    log(`\n📊 Maturity Score: ${scoreVal}/${scoreMax}`);
    log(`🩺 Maturity: ${mat.emoji || ''} ${mat.label || 'N/A'} (${m.advisory?.summary?.total || 0} recommendations)`);

    if (m.diff) {
      log('\n' + formatDiffSummary(m.diff));
    }
    if (isDoctor && m.doctor) {
      log(formatDoctorSummary(m.doctor));
    }
  }

  if (ciGate && !ciGate.passed) {
    if (!values.json) {
      console.error(`\n❌ CI Gate Failed:`);
      for (const r of ciGate.reasons) console.error(`   • ${r}`);
    }
    process.exit(2);
  }
}

if (require.main === module) {
  main().catch(e => { console.error('Fatal error:', e.message); process.exit(1); });
}

module.exports = {
  main,
  parseArgs,
  runScan,
  discoverRepos,
  semverGt,
  collapseForPrivacy,
  evaluateCiGate,
  getHelpText,
  VERSION,
};
