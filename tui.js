#!/usr/bin/env node
/**
 * gemini-cli-scanner TUI & CLI entry point
 * Run: node tui.js  |  npx gemini-cli-scanner
 * Uses Node built-ins only (readline, child_process, https, fs, path).
 */
'use strict';
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// ─── Colors & Constants ──────────────────────────────────────────────
const C = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  cyan: '\x1b[36m', green: '\x1b[32m', yellow: '\x1b[33m',
  magenta: '\x1b[35m', red: '\x1b[31m', white: '\x1b[97m',
  bgDark: '\x1b[48;5;235m', underline: '\x1b[4m',
};

const SCANNER = path.join(__dirname, 'scanner.js');
const DEFAULT_OUT = './scan-results';
const PKG_VERSION = require('./package.json').version;
const ANSI_RE = /\x1b\[[0-9;]*m/g;

// Snapshot env credentials at startup so users can switch back without re-entering
const ENV_SNAPSHOT = {
  GOOGLE_API_KEY: process.env.GOOGLE_API_KEY || null,
  GEMINI_API_KEY: process.env.GEMINI_API_KEY || null,
  GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT || null,
};

// ─── CLI Argument Routing ────────────────────────────────────────────

const HEADLESS_SUBCOMMANDS = new Set(['scan', 'doctor', 'diff']);

/**
 * Determine how CLI arguments should be routed.
 * Returns { mode: 'dashboard' | 'version' | 'help' | 'scanner' | 'tui', ... }
 */
function resolveCliRoute(argv, isTTY = Boolean(process.stdin.isTTY)) {
  const args = Array.isArray(argv) ? argv : [];
  const first = args[0];

  if (first === 'dashboard') {
    const opts = parseDashboardArgs(args.slice(1));
    return { mode: 'dashboard', ...opts };
  }

  if (first === '--version' || first === '-v') {
    return { mode: 'version' };
  }

  if (first === '--help' || first === '-h') {
    return { mode: 'help' };
  }

  // Any headless flag (--* / -*) or subcommand (scan, doctor, diff) routes to scanner.js
  if (first && (first.startsWith('-') || HEADLESS_SUBCOMMANDS.has(first))) {
    const forwarded = first === 'scan' ? args.slice(1) : args;
    return { mode: 'scanner', args: forwarded };
  }

  // Non-TTY invocations without interactive terminal route directly to scanner.js
  if (!isTTY) {
    return { mode: 'scanner', args };
  }

  return { mode: 'tui', args };
}

function parseDashboardArgs(args) {
  let sourceDir = null;
  let port = 3847;
  let host = '127.0.0.1';
  let noOpen = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--source' && i + 1 < args.length) {
      sourceDir = args[++i];
    } else if (a.startsWith('--source=')) {
      sourceDir = a.slice('--source='.length);
    } else if (a === '--port' && i + 1 < args.length) {
      const parsed = Number.parseInt(args[++i], 10);
      port = Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535 ? parsed : NaN;
    } else if (a.startsWith('--port=')) {
      const parsed = Number.parseInt(a.slice('--port='.length), 10);
      port = Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535 ? parsed : NaN;
    } else if (a === '--host' && i + 1 < args.length) {
      host = args[++i];
    } else if (a.startsWith('--host=')) {
      host = a.slice('--host='.length);
    } else if (a === '--no-open') {
      noOpen = true;
    }
  }
  return { sourceDir, port, host, noOpen };
}

function printCliHelp() {
  console.log(`
gemini-cli-scanner v${PKG_VERSION} — AI Coding Environment Scanner

Usage:
  gemini-cli-scanner                         Launch interactive TUI (TTY) or run scan (non-TTY)
  gemini-cli-scanner [scan] [OPTIONS]        Run headless environment scan
  gemini-cli-scanner dashboard [OPTIONS]     Launch local Team Scanner Dashboard
  gemini-cli-scanner doctor [--apply]        Diagnose & fix environment hygiene issues

Common Scan Options:
  -v, --version            Show version and exit
  -h, --help               Show this help message
  --skip-suggestions       Skip skill suggestions (no API key needed)
  --repos PATH [PATH...]   Code repo paths or parent directories to scan
  --repo-depth N           Max depth for recursive repo discovery (default: 3)
  --chat-days N            Only include conversation data from the last N days
  --output-dir PATH        Output directory (default: ./scan-results)
  --format FMT             Report format: md, json, sarif, html, all
  --diff FILE              Compare current scan against a baseline manifest JSON
  --min-score N            CI gate: exit 2 if score < N
  --fail-on LEVEL          CI gate: exit 2 on critical or warning findings
  --include-prompts        Include raw prompts/topics in manifest (privacy mode default)
  --skip-update-check      Disable update notifications

Dashboard Options:
  --source PATH            Folder containing team manifest JSON files
  --port N                 Port to listen on (default: 3847)
  --host ADDR              Bind address (default: 127.0.0.1)
  --no-open                Do not automatically open browser
`);
}

function forwardToScanner(args) {
  const child = spawn(process.execPath, [SCANNER, ...args], {
    stdio: 'inherit',
    env: { ...process.env },
  });
  child.on('error', (err) => {
    console.error(`Failed to launch scanner: ${err.message}`);
    process.exit(1);
  });
  child.on('close', (code) => {
    process.exit(code ?? 1);
  });
}

// ─── Update Checker (lazy, interactive TTY only) ─────────────────────
let _updateInfo = null; // { latest, current, updateAvailable }

function checkForUpdate(onReady) {
  const https = require('node:https');
  const url = 'https://registry.npmjs.org/gemini-cli-scanner/latest';
  const req = https.get(url, { timeout: 3000 }, (res) => {
    if (res.statusCode !== 200) {
      res.resume();
      return;
    }
    let body = '';
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => {
      try {
        const data = JSON.parse(body);
        const latest = data.version;
        if (latest && latest !== PKG_VERSION) {
          const cur = PKG_VERSION.split('.').map(Number);
          const lat = latest.split('.').map(Number);
          const isNewer = lat[0] > cur[0] || (lat[0] === cur[0] && lat[1] > cur[1]) ||
            (lat[0] === cur[0] && lat[1] === cur[1] && lat[2] > cur[2]);
          _updateInfo = { latest, current: PKG_VERSION, updateAvailable: isNewer };
        } else {
          _updateInfo = { latest: PKG_VERSION, current: PKG_VERSION, updateAvailable: false };
        }
        if (typeof onReady === 'function') onReady(_updateInfo);
      } catch { _updateInfo = null; }
    });
  });
  req.on('error', () => { /* silently ignore network errors */ });
  req.on('timeout', () => { req.destroy(); });
  if (typeof req.unref === 'function') req.unref();
}

// ─── Terminal Hygiene (Alt Screen + Clean Restore) ───────────────────

let _altScreenActive = false;

function enterAltScreen() {
  if (!process.stdout.isTTY || _altScreenActive) return;
  process.stdout.write('\x1b[?1049h\x1b[?25l');
  _altScreenActive = true;
}

function leaveAltScreen() {
  if (!process.stdout.isTTY) return;
  if (_altScreenActive) {
    process.stdout.write('\x1b[?25h\x1b[?1049l');
    _altScreenActive = false;
  } else {
    process.stdout.write('\x1b[?25h');
  }
}

function setRawModeSafe(enabled) {
  if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
    try { process.stdin.setRawMode(enabled); } catch { /* ignore */ }
  }
}

function restoreTerminal() {
  setRawModeSafe(false);
  leaveAltScreen();
}

function clear() {
  process.stdout.write('\x1b[2J\x1b[H');
}

// ─── ANSI-Aware Line Wrapping ────────────────────────────────────────

function stripAnsi(str) {
  return String(str || '').replace(ANSI_RE, '');
}

/**
 * Wrap lines containing ANSI SGR codes to fit within `maxCols` visible columns.
 * Preserves active color codes across wrapped visual rows.
 */
function wrapAnsiLines(lines, maxCols = 80) {
  const width = Math.max(20, Number(maxCols) || 80);
  const out = [];

  for (const raw of lines) {
    const line = String(raw ?? '');
    if (stripAnsi(line).length <= width) {
      out.push(line);
      continue;
    }

    let current = '';
    let visLen = 0;
    let activeCodes = '';
    let i = 0;

    while (i < line.length) {
      if (line[i] === '\x1b' && line[i + 1] === '[') {
        const end = line.indexOf('m', i);
        if (end !== -1) {
          const seq = line.slice(i, end + 1);
          current += seq;
          activeCodes = seq === C.reset ? '' : activeCodes + seq;
          i = end + 1;
          continue;
        }
      }

      if (visLen >= width) {
        out.push(current + (activeCodes ? C.reset : ''));
        current = '  ' + activeCodes;
        visLen = 2;
      }

      current += line[i];
      visLen++;
      i++;
    }

    out.push(current);
  }

  return out;
}

// ─── Auth Helpers (Supports GEMINI_API_KEY, GOOGLE_API_KEY, Vertex AI) ─

function getActiveApiKey() {
  return process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || null;
}

function hasAICredentials() {
  return Boolean(process.env.GOOGLE_CLOUD_PROJECT || process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY);
}

function getAuthTag() {
  const hasProject = Boolean(process.env.GOOGLE_CLOUD_PROJECT);
  const hasKey = Boolean(getActiveApiKey());
  if (hasProject && hasKey) return `${C.dim}[Vertex AI + API Key]${C.reset}`;
  if (hasProject) return `${C.dim}[Vertex AI]${C.reset}`;
  if (hasKey) return `${C.dim}[API Key]${C.reset}`;
  return `${C.dim}[none]${C.reset}`;
}

function getAuthStatus() {
  const hasProject = Boolean(process.env.GOOGLE_CLOUD_PROJECT);
  const hasKey = Boolean(getActiveApiKey());
  if (hasProject) return `${C.green}✓ Vertex AI${C.reset} ${C.dim}(${process.env.GOOGLE_CLOUD_PROJECT})${C.reset}`;
  if (hasKey) {
    const src = process.env.GEMINI_API_KEY && !process.env.GOOGLE_API_KEY ? 'GEMINI_API_KEY' : 'configured';
    return `${C.green}✓ API Key${C.reset} ${C.dim}(${src})${C.reset}`;
  }
  return `${C.yellow}⚠ No AI credentials${C.reset} ${C.dim}— Full Scan will prompt you${C.reset}`;
}

// ─── Prompt Helpers (One-Shot Readline + Masked Secret Input) ────────

function createPromptRL() {
  return readline.createInterface({ input: process.stdin, output: process.stdout });
}

function askLine(promptText, existingRl) {
  if (existingRl) {
    return new Promise((resolve) => existingRl.question(promptText, resolve));
  }
  return new Promise((resolve) => {
    setRawModeSafe(false);
    if (process.stdout.isTTY) process.stdout.write('\x1b[?25h');
    const rl = createPromptRL();
    rl.question(promptText, (answer) => {
      rl.close();
      process.stdin.resume();
      if (process.stdout.isTTY) process.stdout.write('\x1b[?25l');
      resolve(answer);
    });
  });
}

/**
 * Read a secret string (e.g. API key) while masking characters with `*`.
 * Never echoes raw characters to terminal or scrollback.
 */
function askMasked(promptText, existingRl) {
  if (existingRl || !process.stdin.isTTY) {
    return askLine(promptText, existingRl);
  }
  return new Promise((resolve) => {
    process.stdout.write('\x1b[?25h' + promptText);
    setRawModeSafe(true);
    process.stdin.resume();

    let buf = '';
    const onData = (chunk) => {
      const str = chunk.toString('utf8');
      for (const ch of str) {
        if (ch === '\u0003') { // Ctrl+C
          process.stdin.removeListener('data', onData);
          restoreTerminal();
          process.exit(0);
        }
        if (ch === '\r' || ch === '\n') {
          process.stdin.removeListener('data', onData);
          process.stdout.write('\n\x1b[?25l');
          resolve(buf);
          return;
        }
        if (ch === '\u007f' || ch === '\b') { // Backspace
          if (buf.length > 0) {
            buf = buf.slice(0, -1);
            process.stdout.write('\b \b');
          }
          continue;
        }
        if (ch >= ' ' && ch <= '~') {
          buf += ch;
          process.stdout.write('*');
        }
      }
    };

    process.stdin.on('data', onData);
  });
}

/**
 * Quote-aware repo path parser.
 * Supports single/double quoted paths with spaces AND comma/space separated paths.
 */
function parseRepoPaths(input) {
  const val = String(input || '').trim();
  const lower = val.toLowerCase();
  if (lower === 'b' || lower === 'back') return 'BACK';
  if (!val || lower === 'n' || lower === 'no') return [];

  const paths = [];
  let current = '';
  let quote = null;

  for (let i = 0; i < val.length; i++) {
    const ch = val[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ',' || /\s/.test(ch)) {
      if (current) {
        paths.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current) paths.push(current);
  return paths;
}

async function promptRepos(rl) {
  const answer = await askLine(
    `\n  ${C.cyan}Include code repos?${C.reset} ${C.dim}(paths separated by space/comma, quote paths with spaces — ${C.reset}n${C.dim} skip, ${C.reset}b${C.dim} back)${C.reset}\n  > `,
    rl
  );
  return parseRepoPaths(answer);
}

async function promptChatDays(rl) {
  const answer = await askLine(
    `\n  ${C.cyan}Filter chat history?${C.reset} ${C.dim}(number of days, or ${C.reset}Enter${C.dim} for all history, ${C.reset}b${C.dim} for menu)${C.reset}\n  > `,
    rl
  );
  const val = String(answer || '').trim();
  if (val.toLowerCase() === 'b' || val.toLowerCase() === 'back') return 'BACK';
  const parsed = Number.parseInt(val, 10);
  return val && Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

async function promptCredentials(rl) {
  console.log(`\n  ${C.bold}${C.cyan}🔑 AI Credentials Required${C.reset}`);
  console.log(`  ${C.dim}Needed for AI-powered skill suggestions (offline suggestions still run without keys).${C.reset}\n`);

  const choice = await askLine(
    `  ${C.cyan}[1]${C.reset} Enter Gemini / Google API Key (masked input)\n  ${C.cyan}[2]${C.reset} Enter GCP Project (Vertex AI)\n  ${C.cyan}[s]${C.reset} Skip (offline deterministic suggestions only)\n\n  > `,
    rl
  );

  if (choice.trim() === '1') {
    const key = await askMasked(`\n  ${C.cyan}API Key:${C.reset} `, rl);
    const cleaned = key.trim().replace(/[^\x20-\x7E]/g, '');
    if (cleaned.length >= 10) {
      process.env.GEMINI_API_KEY = cleaned;
      process.env.GOOGLE_API_KEY = cleaned;
      delete process.env.GOOGLE_CLOUD_PROJECT;
      console.log(`  ${C.green}✓ API Key set for this session (${cleaned.length} chars, masked).${C.reset}`);
      return true;
    } else if (cleaned.length > 0) {
      console.log(`  ${C.red}✗ API key too short${C.reset} ${C.dim}(got ${cleaned.length} chars — expected >= 10)${C.reset}`);
      return false;
    }
  } else if (choice.trim() === '2') {
    const project = await askLine(`\n  ${C.cyan}GCP Project ID:${C.reset} `, rl);
    const cleaned = project.trim().replace(/[^\x20-\x7E]/g, '');
    if (/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(cleaned)) {
      process.env.GOOGLE_CLOUD_PROJECT = cleaned;
      console.log(`  ${C.green}✓ Valid project set for this session: ${cleaned}${C.reset}`);
      return true;
    } else if (cleaned.length > 0) {
      console.log(`  ${C.red}✗ Invalid project ID format${C.reset} ${C.dim}(expected: lowercase, 6-30 chars, e.g. my-project-123)${C.reset}`);
      return false;
    }
  }
  return false;
}

function runScanner(args, label) {
  return new Promise((resolve) => {
    leaveAltScreen();
    setRawModeSafe(false);
    console.log(`\n  ${C.yellow}⏳ ${label}...${C.reset}\n`);
    const child = spawn(process.execPath, [SCANNER, ...args], {
      stdio: 'inherit',
      env: { ...process.env },
    });
    child.on('error', (err) => {
      console.log(`\n  ${C.red}✖ Failed to launch scanner: ${err.message}${C.reset}`);
      resolve(1);
    });
    child.on('close', (code) => {
      if (code === 0) console.log(`\n  ${C.green}✅ Done!${C.reset}`);
      else console.log(`\n  ${C.red}✖ Scanner exited with code ${code}${C.reset}`);
      resolve(code ?? 1);
    });
  });
}

// ─── Header & Main Menu Rendering ────────────────────────────────────

function printHeader(statusBanner) {
  console.log(`${C.cyan}`);
  console.log('   ██████╗ ███████╗███╗   ███╗██╗███╗   ██╗██╗');
  console.log('  ██╔════╝ ██╔════╝████╗ ████║██║████╗  ██║██║');
  console.log('  ██║  ███╗█████╗  ██╔████╔██║██║██╔██╗ ██║██║');
  console.log('  ██║   ██║██╔══╝  ██║╚██╔╝██║██║██║╚██╗██║██║');
  console.log('  ╚██████╔╝███████╗██║ ╚═╝ ██║██║██║ ╚████║██║');
  console.log('   ╚═════╝ ╚══════╝╚═╝     ╚═╝╚═╝╚═╝  ╚═══╝╚═╝');
  console.log(`  ${C.dim}${C.white}───── CLI Scanner ─────────── v${PKG_VERSION} ──${C.reset}`);
  console.log('');
  console.log(`  ${C.dim}Discover patterns in your AI coding environment${C.reset}`);
  console.log(`  ${getAuthStatus()}`);
  if (_updateInfo && _updateInfo.updateAvailable) {
    console.log(`  ${C.yellow}⬆ Update available: ${C.bold}v${_updateInfo.latest}${C.reset}${C.yellow} (current: v${_updateInfo.current})${C.reset}`);
    console.log(`  ${C.dim}Run: npm i -g gemini-cli-scanner${C.reset}`);
  }
  if (statusBanner) {
    console.log(`\n  ${statusBanner}`);
  }
  console.log('');
}

const MENU_ITEMS = [
  { key: '1', label: 'Quick Scan', desc: 'Fast environment audit without skill suggestions (no API key)' },
  { key: '2', label: 'Full Scan', desc: 'Scan + AI skill suggestions (needs API key or GCP project)' },
  { key: '3', label: 'View Report', desc: 'Scrollable markdown report with TOC & /search' },
  { key: '4', label: 'Maturity Dashboard', desc: 'Score breakdown, security/MCP hygiene & recommendations' },
  { key: '5', label: 'Team Dashboard', desc: 'Launch local web dashboard on 127.0.0.1' },
  { key: '6', label: 'Auth Settings', desc: 'Switch between API Key / Vertex AI, or clear credentials' },
  { key: 'q', label: 'Quit', desc: '' },
];

function printMenu(selected) {
  const authTag = getAuthTag();
  for (let i = 0; i < MENU_ITEMS.length; i++) {
    const item = MENU_ITEMS[i];
    const isSelected = i === selected;
    const pointer = isSelected ? `${C.cyan}▸ ` : '  ';
    const highlight = isSelected ? `${C.bold}${C.white}` : C.dim;
    const labelText = item.key === '6' ? `${item.label} ${authTag}` : item.label;
    const desc = item.desc ? `  ${C.dim}${item.desc}${C.reset}` : '';
    console.log(`${pointer}${highlight}[${item.key}] ${labelText}${C.reset}${desc}`);
  }
  console.log(`\n  ${C.dim}↑/↓ or j/k to navigate, Enter to select, or press shortcut key${C.reset}`);
}

// ─── Reusable Full-Screen Scrollable Viewer (Resize + Wrap + /Search) ─

function scrollableView(linesOrBuilder, sections = [], opts = {}) {
  let scrollOffset = 0;
  let tocMode = false;
  let tocSelected = 0;
  let searchMode = false;
  let searchInput = '';
  let searchQuery = '';
  let matchIndices = [];
  let currentMatchIdx = -1;
  let filterState = opts.initialFilter || 'all';

  let wrappedLines = [];
  let mappedSections = [];

  function rebuildWrapped() {
    const rawLines = typeof linesOrBuilder === 'function'
      ? linesOrBuilder(filterState)
      : linesOrBuilder;
    const cols = Math.max(30, (process.stdout.columns || 80) - 1);

    wrappedLines = [];
    mappedSections = [];

    const secByRawLine = new Map();
    for (const s of (sections || [])) {
      secByRawLine.set(s.line, s.label);
    }

    for (let idx = 0; idx < rawLines.length; idx++) {
      if (secByRawLine.has(idx)) {
        mappedSections.push({ label: secByRawLine.get(idx), line: wrappedLines.length });
      }
      const pieces = wrapAnsiLines([rawLines[idx]], cols);
      for (const p of pieces) wrappedLines.push(p);
    }

    recomputeMatches();
  }

  function recomputeMatches() {
    matchIndices = [];
    currentMatchIdx = -1;
    if (!searchQuery) return;
    const q = searchQuery.toLowerCase();
    for (let i = 0; i < wrappedLines.length; i++) {
      if (stripAnsi(wrappedLines[i]).toLowerCase().includes(q)) {
        matchIndices.push(i);
      }
    }
    if (matchIndices.length > 0) {
      currentMatchIdx = 0;
    }
  }

  function renderView() {
    clear();
    const termH = Math.max(6, process.stdout.rows || 24);
    const viewH = Math.max(1, termH - 3);
    const maxOffset = Math.max(0, wrappedLines.length - viewH);
    scrollOffset = Math.max(0, Math.min(scrollOffset, maxOffset));

    const visible = wrappedLines.slice(scrollOffset, scrollOffset + viewH);
    for (let i = 0; i < visible.length; i++) {
      const absIdx = scrollOffset + i;
      const isMatch = searchQuery && matchIndices.includes(absIdx);
      const prefix = isMatch ? `${C.yellow}▸${C.reset}` : ' ';
      process.stdout.write(prefix + visible[i] + '\n');
    }

    const canScroll = wrappedLines.length > viewH && maxOffset > 0;
    const scrollPct = canScroll ? Math.round((scrollOffset / maxOffset) * 100) : 100;
    const scrollHint = canScroll
      ? `${C.dim}${scrollOffset > 0 ? '↑' : ' '} ${scrollPct}% ${scrollOffset < maxOffset ? '↓' : ' '}${C.reset}`
      : '';

    if (searchMode) {
      process.stdout.write(`\n  ${C.cyan}/${C.reset}${searchInput}${C.dim}  (Enter to search, Esc to cancel)${C.reset}`);
      return;
    }

    const hasToc = mappedSections.length > 0;
    const tocHint = hasToc ? '  t=sections' : '';
    const filterHint = opts.onFilterHint ? `  ${opts.onFilterHint(filterState)}` : '';
    const searchStatus = searchQuery
      ? (matchIndices.length
          ? `  ${C.yellow}/${searchQuery} (${currentMatchIdx + 1}/${matchIndices.length}, n/N)${C.reset}`
          : `  ${C.red}/${searchQuery} (0 matches)${C.reset}`)
      : '  /=search';

    process.stdout.write(`\n  ${C.dim}Esc/q back │ ↑/↓ j/k PgUp/Dn${tocHint}${searchStatus}${filterHint}${C.reset}  ${scrollHint}`);
  }

  function renderToc() {
    clear();
    const termH = Math.max(8, process.stdout.rows || 24);
    console.log(`  ${C.bold}${C.cyan}${'─'.repeat(50)}${C.reset}`);
    console.log(`  ${C.bold}${C.cyan}📑 Sections${C.reset}  ${C.dim}(↑/↓ or j/k to select, Enter to jump, Esc to close)${C.reset}`);
    console.log(`  ${C.bold}${C.cyan}${'─'.repeat(50)}${C.reset}\n`);

    const tocViewH = Math.max(1, termH - 7);
    const tocStart = Math.max(0, tocSelected - tocViewH + 2);
    const tocEnd = Math.min(mappedSections.length, tocStart + tocViewH);

    for (let i = tocStart; i < tocEnd; i++) {
      const s = mappedSections[i];
      const marker = i === tocSelected ? `${C.cyan}▸${C.reset}` : ' ';
      const label = i === tocSelected ? `${C.bold}${C.cyan}${s.label}${C.reset}` : `  ${s.label}`;
      console.log(`  ${marker} ${label}`);
    }

    if (tocEnd < mappedSections.length) {
      console.log(`\n  ${C.dim}... ${mappedSections.length - tocEnd} more below${C.reset}`);
    }
  }

  return new Promise((resolve) => {
    rebuildWrapped();
    renderView();
    setRawModeSafe(true);

    const onResize = () => {
      rebuildWrapped();
      if (tocMode) renderToc();
      else renderView();
    };
    process.stdout.on('resize', onResize);

    const cleanup = () => {
      process.stdin.removeListener('keypress', handler);
      process.stdout.removeListener('resize', onResize);
    };

    const handler = (str, key) => {
      if (!key && !str) return;
      if (key && key.ctrl && key.name === 'c') {
        cleanup();
        restoreTerminal();
        process.exit(0);
      }

      // ── Search input mode ──────────────────────────────────────
      if (searchMode) {
        if (key && key.name === 'escape') {
          searchMode = false;
          searchInput = '';
          renderView();
          return;
        }
        if (key && key.name === 'return') {
          searchMode = false;
          searchQuery = searchInput.trim();
          recomputeMatches();
          if (matchIndices.length > 0) {
            scrollOffset = matchIndices[0];
          }
          renderView();
          return;
        }
        if (key && key.name === 'backspace') {
          searchInput = searchInput.slice(0, -1);
          renderView();
          return;
        }
        if (typeof str === 'string' && str.length === 1 && str >= ' ' && str <= '~') {
          searchInput += str;
          renderView();
        }
        return;
      }

      // ── TOC mode ───────────────────────────────────────────────
      if (tocMode) {
        if ((key && key.name === 'escape') || str === 't') {
          tocMode = false;
          renderView();
          return;
        }
        if (key && (key.name === 'up' || key.name === 'k')) {
          tocSelected = Math.max(0, tocSelected - 1);
          renderToc();
        } else if (key && (key.name === 'down' || key.name === 'j')) {
          tocSelected = Math.min(mappedSections.length - 1, tocSelected + 1);
          renderToc();
        } else if (key && key.name === 'return' && mappedSections[tocSelected]) {
          scrollOffset = mappedSections[tocSelected].line;
          tocMode = false;
          renderView();
        }
        return;
      }

      // ── Normal scroll mode ─────────────────────────────────────
      if (key && key.name === 'escape') {
        if (searchQuery) {
          searchQuery = '';
          recomputeMatches();
          renderView();
          return;
        }
        cleanup();
        resolve(true);
        return;
      }

      if ((key && key.name === 'q') || str === 'q') {
        cleanup();
        resolve(true);
        return;
      }

      if (str === '/') {
        searchMode = true;
        searchInput = searchQuery;
        renderView();
        return;
      }

      if (str === 'n' && matchIndices.length > 0) {
        currentMatchIdx = (currentMatchIdx + 1) % matchIndices.length;
        scrollOffset = matchIndices[currentMatchIdx];
        renderView();
        return;
      }
      if (str === 'N' && matchIndices.length > 0) {
        currentMatchIdx = (currentMatchIdx - 1 + matchIndices.length) % matchIndices.length;
        scrollOffset = matchIndices[currentMatchIdx];
        renderView();
        return;
      }

      if (mappedSections.length > 0 && str === 't') {
        tocMode = true;
        renderToc();
        return;
      }

      // Optional severity filter hotkeys (a = all, c = critical, w = warning+critical)
      if (opts.filterKeys && typeof str === 'string' && opts.filterKeys[str]) {
        filterState = opts.filterKeys[str];
        scrollOffset = 0;
        rebuildWrapped();
        renderView();
        return;
      }

      const termH = Math.max(6, process.stdout.rows || 24);
      const viewH = Math.max(1, termH - 3);
      const pageSize = Math.max(1, viewH - 2);
      const kname = key?.name;

      if (kname === 'up' || kname === 'k') { scrollOffset = Math.max(0, scrollOffset - 1); renderView(); }
      else if (kname === 'down' || kname === 'j') { scrollOffset += 1; renderView(); }
      else if (kname === 'pageup' || str === 'b') { scrollOffset = Math.max(0, scrollOffset - pageSize); renderView(); }
      else if (kname === 'pagedown' || str === 'f' || str === ' ') { scrollOffset += pageSize; renderView(); }
      else if (kname === 'home' || str === 'g') { scrollOffset = 0; renderView(); }
      else if (kname === 'end' || str === 'G') { scrollOffset = Math.max(0, wrappedLines.length - viewH); renderView(); }
    };

    process.stdin.on('keypress', handler);
  });
}

// ─── Report Viewer ───────────────────────────────────────────────────

async function viewReport() {
  const reportPath = path.join(DEFAULT_OUT, 'gemini-env-report.md');
  if (!fs.existsSync(reportPath)) {
    return `${C.yellow}⚠ No report found at ${reportPath}. Run a scan first.${C.reset}`;
  }

  let content;
  try {
    content = fs.readFileSync(reportPath, 'utf8');
  } catch (err) {
    return `${C.red}✖ Failed to read report: ${err.message}${C.reset}`;
  }

  const rawLines = content.split('\n');
  const L = [];
  const sections = [];
  L.push(`  ${C.bold}${C.cyan}${'─'.repeat(50)}${C.reset}`);
  L.push(`  ${C.bold}${C.cyan}📄 Scan Report${C.reset}  ${C.dim}(${rawLines.length} lines)${C.reset}`);
  L.push(`  ${C.bold}${C.cyan}${'─'.repeat(50)}${C.reset}`);
  L.push('');

  for (const line of rawLines) {
    if (line.startsWith('# ')) {
      sections.push({ label: line.replace(/^#+ /, ''), line: L.length });
      L.push(`  ${C.bold}${C.cyan}${line}${C.reset}`);
    } else if (line.startsWith('## ')) {
      sections.push({ label: line.replace(/^#+ /, ''), line: L.length });
      L.push(`  ${C.bold}${C.magenta}${line}${C.reset}`);
    } else if (line.startsWith('### ')) {
      L.push(`  ${C.bold}${C.yellow}${line}${C.reset}`);
    } else if (line.startsWith('- **')) { L.push(`  ${C.green}${line}${C.reset}`); }
    else if (line.startsWith('|')) { L.push(`  ${C.dim}${line}${C.reset}`); }
    else if (line.startsWith('```')) { L.push(`  ${C.dim}${line}${C.reset}`); }
    else if (line.includes('✅')) { L.push(`  ${C.green}${line}${C.reset}`); }
    else if (line.includes('❌')) { L.push(`  ${C.red}${line}${C.reset}`); }
    else { L.push(`  ${line}`); }
  }

  await scrollableView(L, sections);
  return null;
}

// ─── Maturity Dashboard Builder (v4 0-100 + v3 0-67 + Security/MCP) ──

function buildScoreLines(data, severityFilter = 'all') {
  const score = data.sophistication_score || {};
  const rawMax = Number(score.max);
  const max = Number.isFinite(rawMax) && rawMax > 0 ? rawMax : (score.version === '4.0' || score.score !== undefined ? 100 : 67);
  const total = Number(score.score ?? score.total) || 0;
  const pct = Number.isFinite(Number(score.percentage))
    ? Math.max(0, Math.min(100, Math.round(Number(score.percentage))))
    : Math.max(0, Math.min(100, Math.round((total / max) * 100)));

  const advisory = data.advisory || {};
  const mat = advisory.maturity || {};
  const L = [];
  const barLen = 40;
  const filled = Math.round((pct / 100) * barLen);
  const tierColor = pct >= 90 ? C.green : pct >= 70 ? C.cyan : pct >= 50 ? C.yellow : C.red;
  const catBarColor = (ratio) => (ratio >= 0.7 ? C.green : ratio >= 0.4 ? C.yellow : C.red);

  // ── Header ──────────────────────────────────────────────────────
  L.push('');
  L.push(`  ${tierColor}${'━'.repeat(50)}${C.reset}`);
  L.push(`  ${C.bold}📊 Maturity Dashboard${C.reset}  ${C.dim}(filter: ${severityFilter})${C.reset}`);
  L.push('');
  L.push(`  ${mat.emoji || '◆'} ${C.bold}${mat.label || 'Unknown'}${C.reset}${' '.repeat(8)}${C.bold}${tierColor}${total}/${max}${C.reset}  ${C.dim}(${pct}% capability coverage)${C.reset}`);
  L.push(`  ${tierColor}${'█'.repeat(filled)}${C.dim}${'░'.repeat(Math.max(0, barLen - filled))}${C.reset}`);
  L.push(`  ${tierColor}${'━'.repeat(50)}${C.reset}`);

  // ── Score Breakdown: v4 (6-dimension objects) vs v3 (flat numbers) ──
  const breakdown = score.breakdown || {};
  const firstVal = Object.values(breakdown)[0];
  const isV4Breakdown = Boolean(firstVal && typeof firstVal === 'object' && 'earned' in firstVal);

  if (isV4Breakdown) {
    L.push('');
    L.push(`  ${C.bold}${C.white}🎯 Governance Dimensions (v4.0 Rubric)${C.reset}`);
    L.push(`  ${C.dim}${'┄'.repeat(48)}${C.reset}`);
    for (const [key, dim] of Object.entries(breakdown)) {
      const earned = Number(dim.earned) || 0;
      const dMax = Number(dim.max) > 0 ? Number(dim.max) : 10;
      const ratio = Math.min(earned / dMax, 1);
      const bColor = catBarColor(ratio);
      const bFill = Math.round(ratio * 14);
      const miniBar = `${bColor}${'█'.repeat(bFill)}${C.dim}${'░'.repeat(14 - bFill)}${C.reset}`;
      const indicator = ratio >= 1 ? `${C.green}✓${C.reset}` : ratio === 0 ? `${C.red}✗${C.reset}` : ' ';
      const label = (dim.label || key).slice(0, 22);
      L.push(`  ${indicator} ${label.padEnd(22)} ${miniBar}  ${bColor}${String(earned).padStart(2)}${C.reset}${C.dim}/${dMax}${C.reset}`);
    }
    if (Array.isArray(score.top_lift_actions) && score.top_lift_actions.length) {
      L.push('');
      L.push(`  ${C.bold}${C.white}🚀 Top Score-Lift Actions${C.reset}`);
      L.push(`  ${C.dim}${'┄'.repeat(48)}${C.reset}`);
      for (const act of score.top_lift_actions.slice(0, 5)) {
        L.push(`  ${C.green}+${act.potential_points || 0}pt${C.reset}  ${act.title}${act.rule_id ? ` ${C.dim}[${act.rule_id}]${C.reset}` : ''}`);
      }
    }
  } else {
    const categories = {
      infra: { title: '⚡ Infrastructure', keys: ['mcp_servers', 'extensions', 'tool_diversity', 'ecosystem_tools'] },
      knowledge: { title: '🧠 Knowledge & Skills', keys: ['skills', 'global_context', 'project_context', 'claude_skills', 'cross_tool_skills'] },
      governance: { title: '🛡️  Governance & Activity', keys: ['policies', 'session_volume'] },
    };
    const labels = {
      mcp_servers: 'MCP Servers', skills: 'Skills', extensions: 'Extensions',
      global_context: 'Global Context', project_context: 'Project Context',
      policies: 'Policies', tool_diversity: 'Tool Diversity',
      session_volume: 'Session Volume', claude_skills: 'Claude Skills',
      ecosystem_tools: 'Ecosystem', cross_tool_skills: 'Cross-tool',
    };
    const maxes = {
      mcp_servers: 20, skills: 15, extensions: 15, global_context: 10,
      project_context: 10, policies: 5, tool_diversity: 15, session_volume: 10,
      claude_skills: 5, ecosystem_tools: 5, cross_tool_skills: 5,
    };

    for (const group of Object.values(categories)) {
      L.push('');
      L.push(`  ${C.bold}${C.white}${group.title}${C.reset}`);
      L.push(`  ${C.dim}${'┄'.repeat(48)}${C.reset}`);
      for (const key of group.keys) {
        const val = breakdown[key];
        if (val === undefined) continue;
        const label = labels[key] || key;
        const mVal = maxes[key] || 10;
        const ratio = Math.min(val / mVal, 1);
        const bColor = catBarColor(ratio);
        const bFill = Math.round(ratio * 14);
        const miniBar = `${bColor}${'█'.repeat(bFill)}${C.dim}${'░'.repeat(14 - bFill)}${C.reset}`;
        const indicator = ratio >= 1 ? `${C.green}✓${C.reset}` : ratio === 0 ? `${C.red}✗${C.reset}` : ' ';
        L.push(`  ${indicator} ${label.padEnd(20)} ${miniBar}  ${bColor}${String(val).padStart(2)}${C.reset}${C.dim}/${mVal}${C.reset}`);
      }
    }
    L.push(`  ${C.dim}(Legacy v3 breakdown sums to 115 raw pts, normalized to ${max})${C.reset}`);
  }

  // ── Security & MCP Hygiene Summary Panel ───────────────────────
  const mcpInv = Array.isArray(data.mcp_inventory) ? data.mcp_inventory : [];
  const secFindings = Array.isArray(data.security_findings) ? data.security_findings : [];
  const instrFiles = Array.isArray(data.instruction_files) ? data.instruction_files : [];
  const rawSkills = Array.isArray(data.skills) ? data.skills : [];
  const secFlags = data.settings?.security_flags || {};
  const hooksSummary = data.settings?.hooks_summary || {};
  const mcpCount = mcpInv.length || Object.keys(data.settings?.mcp_servers || {}).length;
  const mcpSecrets = mcpInv.filter(m => m?.has_hardcoded_secret).length;
  const instrSecrets = instrFiles.reduce((sum, f) => sum + (Array.isArray(f?.secret_hits) ? f.secret_hits.length : 0), 0);
  const skillSecrets = rawSkills.reduce((sum, s) => sum + (Array.isArray(s?.secret_hits) ? s.secret_hits.length : 0), 0);
  const secFindingSecrets = secFindings.filter(f => f?.secret_type || f?.category === 'secret' || f?.category === 'secrets').length;
  const secretsCount = Math.max(mcpSecrets + instrSecrets + skillSecrets, secFindingSecrets);
  const unpinnedCount = mcpInv.filter(m => m && m.pinned === false).length;
  const brokenPaths = mcpInv.filter(m => m && m.path_valid === false).length;
  const hooksCount = Number(hooksSummary.hook_count) || 0;
  const hooksDisabled = hooksSummary.disabled === true || hooksSummary.enabled === false;
  const hooksText = hooksDisabled
    ? `${C.yellow}disabled${hooksCount ? ` (${hooksCount})` : ''}${C.reset}`
    : (hooksCount ? `${C.green}${hooksCount} configured${C.reset}` : `${C.dim}none${C.reset}`);

  L.push('');
  L.push(`  ${C.bold}${C.white}🔒 Security & MCP Hygiene${C.reset}`);
  L.push(`  ${C.dim}${'┄'.repeat(48)}${C.reset}`);
  L.push(`  🔌 MCP Servers:      ${C.bold}${mcpCount}${C.reset}  ${unpinnedCount ? `${C.yellow}(${unpinnedCount} unpinned)${C.reset}` : `${C.green}(all pinned)${C.reset}`}`);
  L.push(`  🔑 Hardcoded Secrets:${secretsCount ? ` ${C.red}${C.bold}${secretsCount} detected${C.reset}` : ` ${C.green}0 detected${C.reset}`}`);
  L.push(`  📂 Broken MCP Paths: ${brokenPaths ? `${C.yellow}${brokenPaths}${C.reset}` : `${C.green}0${C.reset}`}`);
  L.push(`  🪝 Lifecycle Hooks:  ${hooksText}  │  Sandbox: ${secFlags.sandbox_enabled ? `${C.green}on${C.reset}` : `${C.dim}off${C.reset}`}`);

  // ── Quick Stats ────────────────────────────────────────────────
  const convos = data.conversations || {};
  if (convos.found) {
    L.push('');
    L.push(`  ${C.bold}${C.white}📈 Activity${C.reset}`);
    L.push(`  ${C.dim}${'┄'.repeat(48)}${C.reset}`);
    const tok = convos.total_tokens || {};
    const totalTok = Object.values(tok).reduce((a, b) => a + (Number(b) || 0), 0);
    const sessions = convos.total_sessions || 0;
    const topTool = Object.entries(convos.tool_usage_top_20 || {}).sort((a, b) => b[1] - a[1])[0];
    const models = Object.entries(convos.models_used || {}).sort((a, b) => b[1] - a[1]);

    L.push(`  💬 ${'Sessions'.padEnd(14)} ${C.bold}${sessions}${C.reset}`);
    L.push(`  🔤 ${'Tokens'.padEnd(14)} ${C.bold}${totalTok.toLocaleString()}${C.reset}`);
    if (topTool) L.push(`  🏆 ${'Top tool'.padEnd(14)} ${C.bold}${topTool[0]} ${C.dim}(${topTool[1]}×)${C.reset}`);
    if (models.length) L.push(`  🧠 ${'Top model'.padEnd(14)} ${C.bold}${models[0][0]} ${C.dim}(${models[0][1]} turns)${C.reset}`);
  }

  // ── Advisory Recommendations (with severity filter!) ───────────
  const allRecs = Array.isArray(advisory.recommendations) ? advisory.recommendations : [];
  if (allRecs.length) {
    const SICON = {
      critical: `${C.red}● CRITICAL${C.reset}`,
      warning: `${C.yellow}▲ WARNING${C.reset}`,
      info: `${C.dim}ℹ INFO${C.reset}`,
    };
    const CAT_LABEL = {
      security_hygiene: '🔒 Security Hygiene',
      policy_hygiene: '🛡️  Policy Hygiene',
      mcp_governance: '🔌 MCP Governance',
      gemini_md_quality: '📝 GEMINI.md Quality',
      memory_architecture: '🧠 Memory Architecture',
      skills_optimization: '🎯 Skills',
      settings_optimization: '⚙️  Settings',
      hooks_utilization: '🪝 Hooks',
      extension_health: '📦 Extensions',
      context_architecture: '📁 Context',
      ops_readiness: '🛠️  Ops Readiness',
    };

    const critCount = Number(advisory.summary?.critical) || 0;
    const warnCount = Number(advisory.summary?.warnings ?? advisory.summary?.warning) || 0;
    const infoCount = Number(advisory.summary?.info) || 0;

    L.push('');
    L.push(`  ${C.bold}${C.white}🩺 Recommendations${C.reset}  ${critCount ? `${C.red}${critCount} critical${C.reset}  ` : ''}${warnCount ? `${C.yellow}${warnCount} warnings${C.reset}  ` : ''}${C.dim}${infoCount} info${C.reset}`);
    L.push(`  ${C.dim}${'┄'.repeat(48)}${C.reset}`);

    const filteredRecs = allRecs.filter(r => {
      if (severityFilter === 'critical') return r.severity === 'critical';
      if (severityFilter === 'warning') return r.severity === 'critical' || r.severity === 'warning';
      return true;
    });

    if (!filteredRecs.length) {
      L.push(`  ${C.green}✓ No recommendations matching filter "${severityFilter}".${C.reset}`);
    } else {
      const grouped = new Map();
      for (const r of filteredRecs) {
        const cat = r.category || 'general';
        if (!grouped.has(cat)) grouped.set(cat, []);
        grouped.get(cat).push(r);
      }
      for (const [category, recs] of grouped.entries()) {
        L.push('');
        L.push(`  ${C.bold}${CAT_LABEL[category] || category}${C.reset}`);
        for (const r of recs) {
          const icon = SICON[r.severity] || `${C.dim}·${C.reset}`;
          const idTag = r.rule_id ? ` ${C.dim}[${r.rule_id}]${C.reset}` : '';
          L.push(`    ${icon}  ${r.title}${idTag}`);
          if (r.remediation) L.push(`           ${C.cyan}Fix: ${r.remediation}${C.reset}`);
          if (r.reference || r.doc_url) L.push(`           ${C.dim}→ ${r.reference || r.doc_url}${C.reset}`);
        }
      }
    }
  }

  L.push('');
  return L;
}

async function viewScore() {
  const jsonPath = path.join(DEFAULT_OUT, 'gemini-env-manifest.json');
  if (!fs.existsSync(jsonPath)) {
    return `${C.yellow}⚠ No manifest found at ${jsonPath}. Run a scan first.${C.reset}`;
  }

  let data;
  try {
    data = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  } catch (err) {
    return `${C.red}✖ Failed to parse manifest JSON: ${err.message}${C.reset}`;
  }

  if (!data || typeof data !== 'object' || !data.sophistication_score) {
    return `${C.yellow}⚠ No score data found in manifest.${C.reset}`;
  }

  await scrollableView(
    (filterState) => buildScoreLines(data, filterState),
    [],
    {
      initialFilter: 'all',
      filterKeys: { a: 'all', c: 'critical', w: 'warning' },
      onFilterHint: (f) => `filter[${f}]: a=all c=crit w=warn+`,
    }
  );
  return null;
}

// ─── Interactive Team Dashboard Launcher ─────────────────────────────

async function launchDashboardFromTui() {
  const sourceAns = await askLine(
    `\n  ${C.cyan}Manifests directory${C.reset} ${C.dim}(Enter to auto-discover, or path e.g. ./scan-results, ${C.reset}b${C.dim} back)${C.reset}\n  > `
  );
  const val = String(sourceAns || '').trim();
  if (val.toLowerCase() === 'b' || val.toLowerCase() === 'back') return null;

  const sourceDir = val ? val.replace(/^~/, process.env.HOME || '') : null;
  const { startDashboard } = require('./lib/dashboard/server');

  let handle;
  try {
    handle = startDashboard({
      sourceDir,
      port: 3847,
      host: '127.0.0.1',
      noOpen: false,
      silent: true,
      throwOnMissing: true,
      throwOnError: true,
    });
    await handle.ready;
  } catch (err) {
    return `${C.yellow}⚠ Could not start Team Dashboard: ${err.message}${C.reset}`;
  }

  clear();
  printHeader();
  console.log(`  ${C.bold}${C.green}🏢 Team Scanner Dashboard Running${C.reset}\n`);
  console.log(`  ${C.cyan}URL:${C.reset}    ${C.bold}${handle.url}${C.reset}`);
  console.log(`  ${C.cyan}Bound:${C.reset}  127.0.0.1 (loopback only)\n`);
  console.log(`  ${C.dim}Press Esc or q to stop the dashboard and return to the menu...${C.reset}`);

  setRawModeSafe(true);
  await new Promise((resolve) => {
    const onKey = (str, key) => {
      if (key && key.ctrl && key.name === 'c') {
        process.stdin.removeListener('keypress', onKey);
        handle.close().finally(() => { restoreTerminal(); process.exit(0); });
        return;
      }
      if ((key && key.name === 'escape') || str === 'q') {
        process.stdin.removeListener('keypress', onKey);
        resolve();
      }
    };
    process.stdin.on('keypress', onKey);
  });

  await handle.close();
  return `${C.dim}Dashboard stopped.${C.reset}`;
}

// ─── Auth Settings Screen ────────────────────────────────────────────

async function manageAuth() {
  return new Promise((resolve) => {
    let authSelected = 0;
    let authMsg = null;

    function buildAuthItems() {
      const items = [];
      const activeKey = getActiveApiKey();
      const activeProject = process.env.GOOGLE_CLOUD_PROJECT;

      const detectedKeys = new Set();
      for (const envName of ['GEMINI_API_KEY', 'GOOGLE_API_KEY']) {
        const val = ENV_SNAPSHOT[envName];
        if (val && val.length >= 10 && !detectedKeys.has(val)) {
          detectedKeys.add(val);
          const masked = val.slice(0, 6) + '...' + val.slice(-4);
          const isActive = activeKey === val;
          items.push({
            label: isActive ? `✓ API Key (${masked})` : `  API Key (${masked})`,
            desc: isActive ? 'currently active' : `from $${envName}`,
            action: 'switch-key', value: val, active: isActive,
          });
        }
      }

      if (ENV_SNAPSHOT.GOOGLE_CLOUD_PROJECT) {
        const proj = ENV_SNAPSHOT.GOOGLE_CLOUD_PROJECT;
        const isActive = activeProject === proj;
        items.push({
          label: isActive ? `✓ Vertex AI (${proj})` : `  Vertex AI (${proj})`,
          desc: isActive ? 'currently active' : 'from $GOOGLE_CLOUD_PROJECT',
          action: 'switch-project', value: proj, active: isActive,
        });
      }

      if (items.length > 0) {
        items.push({ label: '─', desc: '', action: 'separator' });
      }

      items.push({ label: 'Enter new API Key', desc: 'Masked input — paste from aistudio.google.com', action: 'enter-key' });
      items.push({ label: 'Enter new GCP Project', desc: 'Use ADC with a project ID', action: 'enter-project' });
      items.push({ label: 'Clear all credentials', desc: 'Reset for this session', action: 'clear-all' });
      items.push({ label: '← Back to menu', desc: '', action: 'back' });

      return items;
    }

    let AUTH_ITEMS = buildAuthItems();

    function renderAuthScreen() {
      clear();
      printHeader(authMsg);
      console.log(`  ${C.bold}${C.cyan}🔑 Auth Settings${C.reset}\n`);

      const activeKey = getActiveApiKey();
      const activeProject = process.env.GOOGLE_CLOUD_PROJECT;
      if (activeProject) {
        console.log(`  ${C.green}Active: Vertex AI${C.reset} ${C.dim}(${activeProject})${C.reset}`);
      } else if (activeKey) {
        const masked = activeKey.slice(0, 6) + '...' + activeKey.slice(-4);
        console.log(`  ${C.green}Active: API Key${C.reset} ${C.dim}(${masked})${C.reset}`);
      } else {
        console.log(`  ${C.yellow}No credentials active${C.reset}`);
      }
      console.log('');

      for (let i = 0; i < AUTH_ITEMS.length; i++) {
        const item = AUTH_ITEMS[i];
        if (item.action === 'separator') {
          console.log(`  ${C.dim}${'─'.repeat(44)}${C.reset}`);
          continue;
        }
        const isSelected = i === authSelected;
        const pointer = isSelected ? `${C.cyan}▸ ` : '  ';
        const highlight = isSelected ? `${C.bold}${C.white}` : (item.active ? C.green : C.dim);
        const desc = item.desc ? `  ${C.dim}${item.desc}${C.reset}` : '';
        console.log(`${pointer}${highlight}${item.label}${C.reset}${desc}`);
      }

      console.log(`\n  ${C.dim}↑/↓ or j/k navigate, Enter to select, Esc to go back${C.reset}`);
    }

    async function handleAuthAction(idx) {
      const item = AUTH_ITEMS[idx];
      if (!item || item.action === 'separator') return false;
      if (item.action === 'back') return true;

      if (item.action === 'switch-key') {
        process.env.GEMINI_API_KEY = item.value;
        process.env.GOOGLE_API_KEY = item.value;
        delete process.env.GOOGLE_CLOUD_PROJECT;
        AUTH_ITEMS = buildAuthItems();
        return true;
      }
      if (item.action === 'switch-project') {
        process.env.GOOGLE_CLOUD_PROJECT = item.value;
        delete process.env.GOOGLE_API_KEY;
        delete process.env.GEMINI_API_KEY;
        AUTH_ITEMS = buildAuthItems();
        return true;
      }
      if (item.action === 'enter-key') {
        const key = await askMasked(`\n  ${C.cyan}API Key:${C.reset} `);
        const cleaned = key.trim().replace(/[^\x20-\x7E]/g, '');
        if (cleaned.length >= 10) {
          process.env.GEMINI_API_KEY = cleaned;
          process.env.GOOGLE_API_KEY = cleaned;
          delete process.env.GOOGLE_CLOUD_PROJECT;
          if (!ENV_SNAPSHOT.GEMINI_API_KEY) ENV_SNAPSHOT.GEMINI_API_KEY = cleaned;
          AUTH_ITEMS = buildAuthItems();
          authMsg = `${C.green}✓ API Key set for this session (to persist: export GEMINI_API_KEY="<your-key>")${C.reset}`;
          renderAuthScreen();
          setRawModeSafe(true);
          return false;
        }
        authMsg = cleaned.length > 0
          ? `${C.red}✗ API key too short (${cleaned.length} chars — expected >= 10).${C.reset}`
          : `${C.dim}Cancelled.${C.reset}`;
        renderAuthScreen();
        setRawModeSafe(true);
        return false;
      }
      if (item.action === 'enter-project') {
        const project = await askLine(`\n  ${C.cyan}GCP Project ID:${C.reset} `);
        const cleaned = project.trim().replace(/[^\x20-\x7E]/g, '');
        if (/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(cleaned)) {
          process.env.GOOGLE_CLOUD_PROJECT = cleaned;
          delete process.env.GOOGLE_API_KEY;
          delete process.env.GEMINI_API_KEY;
          if (!ENV_SNAPSHOT.GOOGLE_CLOUD_PROJECT) ENV_SNAPSHOT.GOOGLE_CLOUD_PROJECT = cleaned;
          AUTH_ITEMS = buildAuthItems();
          authMsg = `${C.green}✓ GCP Project set: ${cleaned} (persist: export GOOGLE_CLOUD_PROJECT="${cleaned}")${C.reset}`;
          renderAuthScreen();
          setRawModeSafe(true);
          return false;
        }
        authMsg = cleaned.length > 0
          ? `${C.red}✗ Invalid GCP Project ID "${cleaned}" (expected lowercase 6-30 chars).${C.reset}`
          : `${C.dim}Cancelled.${C.reset}`;
        renderAuthScreen();
        setRawModeSafe(true);
        return false;
      }
      if (item.action === 'clear-all') {
        delete process.env.GOOGLE_API_KEY;
        delete process.env.GEMINI_API_KEY;
        delete process.env.GOOGLE_CLOUD_PROJECT;
        AUTH_ITEMS = buildAuthItems();
        authMsg = `${C.yellow}Credentials cleared for this session.${C.reset}`;
        renderAuthScreen();
        return false;
      }
      return false;
    }

    renderAuthScreen();
    setRawModeSafe(true);

    const onResize = () => renderAuthScreen();
    process.stdout.on('resize', onResize);

    const cleanup = () => {
      process.stdin.removeListener('keypress', authKeyHandler);
      process.stdout.removeListener('resize', onResize);
    };

    const authKeyHandler = async (str, key) => {
      if (!key) return;
      if (key.ctrl && key.name === 'c') { cleanup(); restoreTerminal(); process.exit(0); }
      if (key.name === 'escape' || str === 'q') {
        cleanup();
        resolve();
        return;
      }
      if (key.name === 'up' || key.name === 'k') {
        do { authSelected = (authSelected - 1 + AUTH_ITEMS.length) % AUTH_ITEMS.length; }
        while (AUTH_ITEMS[authSelected].action === 'separator');
        renderAuthScreen();
      } else if (key.name === 'down' || key.name === 'j') {
        do { authSelected = (authSelected + 1) % AUTH_ITEMS.length; }
        while (AUTH_ITEMS[authSelected].action === 'separator');
        renderAuthScreen();
      } else if (key.name === 'return') {
        process.stdin.removeListener('keypress', authKeyHandler);
        const done = await handleAuthAction(authSelected);
        if (done) {
          process.stdout.removeListener('resize', onResize);
          resolve();
        } else {
          process.stdin.on('keypress', authKeyHandler);
        }
      }
    };

    process.stdin.on('keypress', authKeyHandler);
  });
}

// ─── Interactive TUI Main Loop ───────────────────────────────────────

async function main() {
  enterAltScreen();
  const onSignal = () => { restoreTerminal(); process.exit(0); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  process.once('exit', restoreTerminal);

  readline.emitKeypressEvents(process.stdin);

  let selected = 0;
  let statusBanner = null;
  let inAction = false;
  const ITEM_COUNT = MENU_ITEMS.length;

  function render() {
    clear();
    printHeader(statusBanner);
    printMenu(selected);
  }

  // Lazy non-blocking update check ONLY in interactive TTY unless disabled
  if (!process.argv.includes('--skip-update-check')) {
    checkForUpdate((info) => {
      if (info && info.updateAvailable && !inAction) render();
    });
  }

  process.stdout.on('resize', () => {
    if (!inAction) render();
  });

  async function handleAction(idx) {
    statusBanner = null;
    switch (idx) {
      case 0: { // Quick scan
        const repos = await promptRepos();
        if (repos === 'BACK') { render(); return; }
        const days = await promptChatDays();
        if (days === 'BACK') { render(); return; }
        const args = ['--skip-suggestions', '--output-dir', DEFAULT_OUT];
        if (repos.length) args.push('--repos', ...repos);
        if (days) args.push('--chat-days', String(days));
        const label = repos.length ? `Quick scan + ${repos.length > 1 ? repos.length + ' repo paths' : repos[0]}` : 'Quick scan';
        await runScanner(args, label);
        break;
      }
      case 1: { // Full scan
        if (!hasAICredentials()) {
          const set = await promptCredentials();
          if (!set) {
            console.log(`  ${C.dim}Running without API credentials (offline deterministic suggestions enabled).${C.reset}`);
          }
        }
        const repos = await promptRepos();
        if (repos === 'BACK') { render(); return; }
        const days = await promptChatDays();
        if (days === 'BACK') { render(); return; }
        const args = ['--output-dir', DEFAULT_OUT];
        if (repos.length) args.push('--repos', ...repos);
        if (days) args.push('--chat-days', String(days));
        const label = repos.length ? `Full scan + ${repos.length > 1 ? repos.length + ' repo paths' : repos[0]}` : 'Full scan';
        await runScanner(args, label);
        break;
      }
      case 2: // View report
        statusBanner = await viewReport();
        render();
        return;
      case 3: // Maturity Dashboard
        statusBanner = await viewScore();
        render();
        return;
      case 4: // Team Dashboard
        statusBanner = await launchDashboardFromTui();
        render();
        return;
      case 5: // Auth settings
        await manageAuth();
        render();
        return;
      case 6: // Quit
        restoreTerminal();
        console.log(`  ${C.dim}Goodbye! 👋${C.reset}\n`);
        process.exit(0);
    }

    console.log(`  ${C.dim}${'─'.repeat(50)}${C.reset}`);
    console.log(`  ${C.dim}Press any key to return to menu...${C.reset}`);
    setRawModeSafe(true);
    await new Promise((resolve) => { process.stdin.once('keypress', resolve); });
    enterAltScreen();
    render();
  }

  render();
  setRawModeSafe(true);
  process.stdin.resume();

  process.stdin.on('keypress', async (str, key) => {
    if (!key && !str) return;
    if (key && key.ctrl && key.name === 'c') { restoreTerminal(); process.exit(0); }
    if (inAction) return;
    if (key && key.name === 'escape') return;

    if (key && (key.name === 'up' || key.name === 'k')) {
      selected = (selected - 1 + ITEM_COUNT) % ITEM_COUNT;
      render();
    } else if (key && (key.name === 'down' || key.name === 'j')) {
      selected = (selected + 1) % ITEM_COUNT;
      render();
    } else if (key && key.name === 'return') {
      inAction = true;
      setRawModeSafe(false);
      await handleAction(selected);
      setRawModeSafe(true);
      inAction = false;
    } else if (str === 'q') {
      restoreTerminal();
      console.log(`  ${C.dim}Goodbye! 👋${C.reset}\n`);
      process.exit(0);
    } else if (typeof str === 'string' && str >= '1' && str <= '6') {
      selected = Number.parseInt(str, 10) - 1;
      render();
      inAction = true;
      setRawModeSafe(false);
      await handleAction(selected);
      setRawModeSafe(true);
      inAction = false;
    }
  });
}

// ─── Entry Point ─────────────────────────────────────────────────────

if (require.main === module) {
  const route = resolveCliRoute(process.argv.slice(2), Boolean(process.stdin.isTTY));

  if (route.mode === 'version') {
    console.log(`gemini-cli-scanner v${PKG_VERSION}`);
    process.exit(0);
  } else if (route.mode === 'help') {
    printCliHelp();
    process.exit(0);
  } else if (route.mode === 'dashboard') {
    if (Number.isNaN(route.port)) {
      console.error('Error: --port must be a valid integer between 0 and 65535.');
      process.exit(1);
    }
    const { startDashboard } = require('./lib/dashboard/server');
    startDashboard({
      sourceDir: route.sourceDir,
      port: route.port,
      host: route.host,
      noOpen: route.noOpen,
    });
  } else if (route.mode === 'scanner') {
    forwardToScanner(route.args);
  } else {
    main().catch((e) => {
      restoreTerminal();
      console.error('Fatal:', e.message);
      process.exit(1);
    });
  }
}

module.exports = {
  getAuthStatus,
  getAuthTag,
  hasAICredentials,
  C,
  DEFAULT_OUT,
  PKG_VERSION,
  promptRepos,
  promptChatDays,
  parseRepoPaths,
  resolveCliRoute,
  parseDashboardArgs,
  wrapAnsiLines,
  stripAnsi,
  buildScoreLines,
};
