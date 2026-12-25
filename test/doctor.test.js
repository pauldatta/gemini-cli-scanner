/** Tests for lib/doctor.js AND scanner.js CLI parsing, CI gating, and end-to-end runScan */
'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runDoctor, formatDoctorSummary } = require('../lib/doctor');
const { parseArgs, runScan, evaluateCiGate, VERSION } = require('../scanner');

let tmpDir;

function mkdirp(p) { fs.mkdirSync(p, { recursive: true }); }
function writeFile(p, txt) { mkdirp(path.dirname(p)); fs.writeFileSync(p, txt); }

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-scanner-test-'));
});

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('runDoctor (dry-run vs --apply)', () => {
  it('reports actionable issues in dry-run without modifying files', () => {
    const home = path.join(tmpDir, 'doc-dry');
    const gdir = path.join(home, '.gemini');
    const repo = path.join(home, 'repo');
    mkdirp(gdir);
    mkdirp(path.join(repo, '.git'));
    const lockPath = path.join(gdir, 'tmp', 'p1', 'memory', '.extraction.lock');
    writeFile(lockPath, 'stale');

    const manifest = {
      gemini_cli_installed: true,
      gemini_dir: gdir,
      home_dir: home,
      policies: { found: false },
      global_gemini_md: { found: false },
      settings: { found: true, security_flags: { disable_yolo_mode: false } },
      skill_extraction: { stale_lock: true, stale_lock_paths: [lockPath] },
      mcp_inventory: [
        { name: 'leaky', tool: 'gemini', has_hardcoded_secret: true, secret_fields: [{ field: 'env.KEY', secret_type: 'google_api_key' }], pinned: false, path_valid: false, broken_path: '/no/such/file' },
      ],
      security_findings: [{ rule_id: 'GCS-SKL-014', detail: 'Dangling symlink foo' }],
    };

    const res = runDoctor(manifest, { apply: false, homeDir: home, geminiDir: gdir, cwd: repo });
    assert.equal(res.applied, false);
    assert.ok(fs.existsSync(lockPath)); // untouched in dry-run!
    assert.equal(fs.existsSync(path.join(gdir, 'policies', 'safety.toml')), false);
    assert.equal(fs.existsSync(path.join(repo, '.geminiignore')), false);

    const byId = Object.fromEntries(res.checks.map(c => [c.id, c]));
    assert.equal(byId['stale-extraction-lock'].status, 'warn');
    assert.equal(byId['missing-safety-policy'].status, 'fail');
    assert.equal(byId['missing-geminiignore'].status, 'warn');
    assert.equal(byId['hardcoded-mcp-secrets'].auto_fixable, false);
    assert.equal(byId['hardcoded-mcp-secrets'].status, 'fail');
    assert.equal(byId['unpinned-mcp-servers'].status, 'warn');
    assert.equal(byId['broken-mcp-paths'].status, 'warn');
    assert.equal(byId['dangling-symlinks'].status, 'warn');

    const summary = formatDoctorSummary(res);
    assert.ok(summary.includes('DRY-RUN'));
  });

  it('applies safe fixes with .bak backups and never overwrites existing files', () => {
    const home = path.join(tmpDir, 'doc-apply');
    const gdir = path.join(home, '.gemini');
    const repo = path.join(home, 'repo');
    mkdirp(gdir);
    mkdirp(path.join(repo, '.git'));
    const lockPath = path.join(gdir, 'tmp', 'p1', 'memory', '.extraction.lock');
    writeFile(lockPath, 'stale-lock-data');

    const manifest = {
      gemini_cli_installed: true,
      gemini_dir: gdir,
      home_dir: home,
      policies: { found: false },
      global_gemini_md: { found: false },
      settings: { found: true, security_flags: { disable_yolo_mode: true } },
      skill_extraction: { stale_lock: true, stale_lock_paths: [lockPath] },
      mcp_inventory: [],
      security_findings: [],
    };

    const res = runDoctor(manifest, { apply: true, homeDir: home, geminiDir: gdir, cwd: repo });
    assert.equal(res.applied, true);
    // Lock cleared AND backed up
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(`${lockPath}.bak`), true);
    assert.equal(fs.readFileSync(`${lockPath}.bak`, 'utf8'), 'stale-lock-data');
    // Starter files scaffolded
    assert.ok(fs.existsSync(path.join(gdir, 'policies', 'safety.toml')));
    assert.ok(fs.existsSync(path.join(gdir, 'GEMINI.md')));
    assert.ok(fs.existsSync(path.join(repo, '.geminiignore')));
  });

  it('refuses to delete lock paths outside geminiDir (path traversal defense)', () => {
    const home = path.join(tmpDir, 'doc-traversal');
    const gdir = path.join(home, '.gemini');
    const outsideFile = path.join(home, 'important.txt');
    mkdirp(gdir);
    writeFile(outsideFile, 'keep me');

    const res = runDoctor({
      gemini_cli_installed: true,
      policies: { found: true, parsed_rules: [{}] },
      global_gemini_md: { found: true },
      skill_extraction: { stale_lock: true, stale_lock_paths: [outsideFile] },
    }, { apply: true, homeDir: home, geminiDir: gdir, cwd: home });

    assert.equal(fs.existsSync(outsideFile), true);
    const lockCheck = res.checks.find(c => c.id === 'stale-extraction-lock');
    assert.equal(lockCheck.status, 'fail');
  });
});

describe('scanner.js CLI parseArgs, CI gates, and runScan', () => {
  it('reads VERSION dynamically from package.json (4.0.0)', () => {
    assert.equal(VERSION, '4.0.0');
  });

  it('strictly validates numeric flags and rejects invalid formats/fail-on', () => {
    assert.throws(() => parseArgs(['--chat-days', 'abc']), /Invalid integer/);
    assert.throws(() => parseArgs(['--chat-days=-5']), /must be >= 1/);
    assert.throws(() => parseArgs(['--chat-days', '0']), /must be >= 1/);
    assert.throws(() => parseArgs(['--repo-depth', '0']), /must be >= 1/);
    assert.throws(() => parseArgs(['--min-score', '105']), /must be <= 100/);
    assert.throws(() => parseArgs(['--format', 'xml']), /Invalid --format/);
    assert.throws(() => parseArgs(['--fail-on', 'info']), /Invalid --fail-on/);
    assert.throws(() => parseArgs(['--unknown-typo-flag']));
  });

  it('parses subcommands, filters, formats, and CI gate options', () => {
    const p = parseArgs([
      'doctor', '--apply', '--only', 'gemini,claude', '--exclude', 'conversations',
      '--format', 'all', '--min-score', '70', '--fail-on', 'critical', '--model', 'gemini-3.5-flash-lite',
    ]);
    assert.equal(p.subcommand, 'doctor');
    assert.equal(p.isDoctor, true);
    assert.equal(p.values.apply, true);
    assert.equal(p.only.has('gemini'), true);
    assert.equal(p.exclude.has('conversations'), true);
    assert.equal(p.format, 'all');
    assert.equal(p.minScore, 70);
    assert.equal(p.failOn, 'critical');
    assert.equal(p.values.model, 'gemini-3.5-flash-lite');
  });

  it('derives default gemini-dir from --home-dir, supports --output/-o, and handles diff subcommand', () => {
    // --home-dir without --gemini-dir derives <home-dir>/.gemini
    const pHome = parseArgs(['--home-dir', '/tmp/custom-home']);
    assert.equal(pHome.values['gemini-dir'], path.join('/tmp/custom-home', '.gemini'));

    // Explicit --gemini-dir still overrides derived path
    const pExplicit = parseArgs(['--home-dir', '/tmp/custom-home', '--gemini-dir', '/opt/g']);
    assert.equal(pExplicit.values['gemini-dir'], '/opt/g');

    // --output and -o aliases
    assert.equal(parseArgs(['--output', '/tmp/out-a']).values['output-dir'], '/tmp/out-a');
    assert.equal(parseArgs(['-o', '/tmp/out-b']).values['output-dir'], '/tmp/out-b');

    // diff subcommand maps first positional to values.diff (not repoPaths!)
    const pDiff = parseArgs(['diff', '/tmp/baseline.json', '--skip-suggestions']);
    assert.equal(pDiff.subcommand, 'diff');
    assert.equal(pDiff.values.diff, '/tmp/baseline.json');
    assert.deepEqual(pDiff.repoPaths, []);

    assert.throws(() => parseArgs(['diff']), /requires a baseline manifest path/);
  });

  it('evaluateCiGate returns exit_code 2 on score or severity failure', () => {
    const m = {
      sophistication_score: { score: 55, max: 100 },
      advisory: { summary: { critical: 1, warnings: 2 } },
    };
    const gate = evaluateCiGate(m, { minScore: 70, failOn: 'critical' });
    assert.equal(gate.passed, false);
    assert.equal(gate.exit_code, 2);
    assert.equal(gate.reasons.length, 2);

    const passGate = evaluateCiGate({
      sophistication_score: { score: 85, max: 100 },
      advisory: { summary: { critical: 0, warnings: 0 } },
    }, { minScore: 70, failOn: 'warning' });
    assert.equal(passGate.passed, true);
    assert.equal(passGate.exit_code, 0);
  });

  it('runs end-to-end runScan with zero _raw_settings and produces clean privacy output', async () => {
    const home = path.join(tmpDir, 'e2e-home');
    const gdir = path.join(home, '.gemini');
    const fakeKey = 'AIza' + 'SyDabc123xyz789_ABCDEFGHIJKLMNOPQRS';
    writeFile(path.join(gdir, 'settings.json'), JSON.stringify({
      mcpServers: { test: { command: 'npx', args: ['-y', 'pkg@1.0.0'], env: { API_KEY: fakeKey } } },
    }));
    writeFile(path.join(gdir, 'GEMINI.md'), '# Global\nSecret note');

    const parsed = parseArgs([
      '--gemini-dir', gdir,
      '--home-dir', home,
      '--skip-suggestions',
      '--skip-update-check',
      '--quiet',
    ]);
    const { manifest, output } = await runScan(parsed, { skipUpdateCheck: true, quiet: true });
    assert.equal('_raw_settings' in manifest, false);
    assert.equal('_raw' in manifest.settings, false);
    assert.equal(JSON.stringify(output).includes(fakeKey), false);
    assert.equal(output._privacy.mode, 'counts-only');
  });

  it('subprocess --version, --help, and --min-score exit code 2 work with zero dependencies', () => {
    const scannerBin = path.join(__dirname, '..', 'scanner.js');
    const verOut = execFileSync(process.execPath, [scannerBin, '--version'], { encoding: 'utf8' });
    assert.match(verOut, /gemini-cli-scanner v4\.0\.0/);

    const helpOut = execFileSync(process.execPath, [scannerBin, '--help'], { encoding: 'utf8' });
    assert.ok(helpOut.includes('--min-score'));
    assert.ok(helpOut.includes('--format'));

    // Trigger exit code 2 via --min-score 100 on an empty home dir
    const emptyHome = path.join(tmpDir, 'ci-gate-empty');
    mkdirp(emptyHome);
    let exitCode = 0;
    try {
      execFileSync(process.execPath, [
        scannerBin,
        '--gemini-dir', path.join(emptyHome, '.gemini'),
        '--home-dir', emptyHome,
        '--output-dir', path.join(emptyHome, 'out'),
        '--skip-suggestions',
        '--skip-update-check',
        '--json-only',
        '--min-score', '100',
      ], { encoding: 'utf8', stdio: 'pipe' });
    } catch (e) {
      exitCode = e.status;
    }
    assert.equal(exitCode, 2);
  });
});
