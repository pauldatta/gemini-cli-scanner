/**
 * All scan functions — reads filesystem, returns plain objects.
 * Zero external dependencies — Node.js >=18 built-ins only.
 */
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { redact, redactDict, detectSecrets, isSensitiveKey, isEnvVarRef, looksLikePlaceholder } = require('./redact');
const { parsePolicyToml, parseTomlDocument } = require('./toml-lite');

const DEFAULT_SKIP_DIRS = new Set([
  'node_modules', '.git', 'vendor', '__pycache__', 'dist', 'build', '.next',
  '.venv', 'venv', '.cache', '.npm', '.yarn', 'coverage', '.terraform',
]);

const MAX_TRANSCRIPT_BYTES = 25 * 1024 * 1024; // 25 MB safety cap for transcript reads

// ─── Filesystem & Text Helpers ───────────────────────────────────────

function expandHome(p, homeDir) {
  if (typeof p !== 'string') return '';
  const home = homeDir || os.homedir() || process.env.HOME || '';
  return p.replace(/^~(?=[/\\]|$)/, home);
}

function isDirOrSymlinkDir(fullPath, dirent) {
  if (dirent && dirent.isDirectory()) return true;
  if (dirent && !dirent.isSymbolicLink()) return false;
  try { return fs.statSync(fullPath).isDirectory(); } catch { return false; }
}

function isFileOrSymlinkFile(fullPath, dirent) {
  if (dirent && dirent.isFile()) return true;
  if (dirent && !dirent.isSymbolicLink()) return false;
  try { return fs.statSync(fullPath).isFile(); } catch { return false; }
}

function isBrokenSymlink(fullPath, dirent) {
  if (dirent && !dirent.isSymbolicLink()) return false;
  try {
    const lstat = fs.lstatSync(fullPath);
    if (!lstat.isSymbolicLink()) return false;
    fs.statSync(fullPath);
    return false;
  } catch {
    return true;
  }
}

function dirEntries(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

function tryRead(p, maxBytes) {
  try {
    if (maxBytes) {
      const st = fs.statSync(p);
      if (st.size > maxBytes) {
        // Read trailing window of huge JSONL transcripts so recent entries are captured safely
        const fd = fs.openSync(p, 'r');
        try {
          const buf = Buffer.allocUnsafe(maxBytes);
          const offset = Math.max(0, st.size - maxBytes);
          const bytesRead = fs.readSync(fd, buf, 0, maxBytes, offset);
          const chunk = buf.slice(0, bytesRead).toString('utf8');
          const firstNl = chunk.indexOf('\n');
          return offset > 0 && firstNl >= 0 ? chunk.slice(firstNl + 1) : chunk;
        } finally {
          fs.closeSync(fd);
        }
      }
    }
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Strip `//` and `/* ... *\/` comments AND trailing commas before `}` / `]`
 * in a single string-aware pass (never corrupts URLs or `,}` inside JSON strings).
 */
function stripJsonc(text) {
  let noComments = '';
  let inString = false;
  let escape = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (escape) { noComments += ch; escape = false; continue; }
    if (inString) {
      if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      noComments += ch;
      continue;
    }
    if (ch === '"') { inString = true; noComments += ch; continue; }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      if (i < text.length) noComments += '\n';
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
      continue;
    }
    noComments += ch;
  }

  // Second string-aware pass to remove trailing commas before `}` or `]`
  let result = '';
  inString = false;
  escape = false;
  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i];
    if (escape) { result += ch; escape = false; continue; }
    if (inString) {
      if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      result += ch;
      continue;
    }
    if (ch === '"') { inString = true; result += ch; continue; }
    if (ch === ',') {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j])) j++;
      if (noComments[j] === '}' || noComments[j] === ']') continue;
    }
    result += ch;
  }
  return result;
}

function tryReadJSON(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function tryReadJSONC(p) {
  const raw = tryRead(p);
  if (raw === null) return null;
  try { return JSON.parse(raw); } catch {}
  try { return JSON.parse(stripJsonc(raw)); } catch { return null; }
}

function wordCount(text) {
  if (typeof text !== 'string') return 0;
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

function estTokens(text) {
  if (typeof text !== 'string' || !text) return 0;
  return Math.ceil(text.length / 4);
}

function getMtimeIso(filePath) {
  try { return fs.statSync(filePath).mtime.toISOString(); } catch { return null; }
}

function mdSections(text) {
  return [...(text || '').matchAll(/^#+\s+(.+)$/gm)].map(m => m[1].trim());
}

/**
 * Parse YAML frontmatter cleanly:
 * - Handles CRLF, quoted strings, folded/literal blocks (`>` / `|`), simple lists (`- item`)
 * - Prevents nested indented keys from overwriting top-level keys
 */
function parseFrontmatterDetailed(text) {
  if (typeof text !== 'string') return { valid: false, data: {}, raw_name: null };
  const m = text.match(/^---\s*\r?\n([\s\S]+?)\r?\n---(?:\s*\r?\n|$)/);
  if (!m) return { valid: false, data: {}, raw_name: null };

  const data = {};
  const lines = m[1].split(/\r?\n/);
  let currentKey = null;
  let blockMode = null; // '>' | '|' | 'list'
  let blockLines = [];

  function flushBlock() {
    if (!currentKey || !blockMode) return;
    if (blockMode === 'list') {
      data[currentKey] = blockLines.join(', ');
    } else if (blockMode === '>') {
      data[currentKey] = blockLines.map(l => l.trim()).filter(Boolean).join(' ');
    } else {
      data[currentKey] = blockLines.join('\n').trim();
    }
    currentKey = null;
    blockMode = null;
    blockLines = [];
  }

  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith('#')) {
      if (blockMode === '|') blockLines.push('');
      continue;
    }
    const isIndented = /^[ \t]+/.test(line);
    if (isIndented) {
      if (blockMode === 'list') {
        const lm = line.trim().match(/^-\s+(.+)$/);
        if (lm) blockLines.push(stripYamlQuotes(lm[1].trim()));
      } else if (blockMode) {
        blockLines.push(line.replace(/^[ \t]+/, ''));
      }
      continue;
    }

    flushBlock();
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const rawVal = line.slice(idx + 1).trim();

    if (rawVal === '>' || rawVal === '>-' || rawVal === '|' || rawVal === '|-') {
      currentKey = key;
      blockMode = rawVal.startsWith('>') ? '>' : '|';
      blockLines = [];
    } else if (rawVal === '') {
      currentKey = key;
      blockMode = 'list';
      blockLines = [];
    } else {
      data[key] = stripYamlQuotes(rawVal);
    }
  }
  flushBlock();

  const hasCoreField = Boolean(data.name || data.description || Object.keys(data).length > 0);
  return { valid: hasCoreField, data, raw_name: data.name || null };
}

function stripYamlQuotes(s) {
  if ((s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
      (s.startsWith("'") && s.endsWith("'") && s.length >= 2)) {
    return s.slice(1, -1);
  }
  return s;
}

function parseFrontmatter(text) {
  return parseFrontmatterDetailed(text).data;
}

/** Bounded recursive glob with cycle protection & skipDirs. */
function boundedRglob(dir, pattern, opts = {}) {
  const maxDepth = opts.maxDepth ?? 4;
  const maxFiles = opts.maxFiles ?? 500;
  const skipDirs = opts.skipDirs || DEFAULT_SKIP_DIRS;
  const results = [];
  const visited = new Set();

  function walk(d, depth) {
    if (depth > maxDepth || results.length >= maxFiles) return;
    let real;
    try { real = fs.realpathSync(d); } catch { return; }
    if (visited.has(real)) return;
    visited.add(real);

    for (const ent of dirEntries(d)) {
      if (results.length >= maxFiles) break;
      const full = path.join(d, ent.name);
      if (isDirOrSymlinkDir(full, ent)) {
        if (skipDirs.has(ent.name)) continue;
        walk(full, depth + 1);
      } else if (isFileOrSymlinkFile(full, ent)) {
        const match = typeof pattern === 'string' ? ent.name === pattern : pattern.test(ent.name);
        if (match) results.push(full);
      }
    }
  }

  walk(dir, 0);
  return results;
}

function countFiles(dir, maxDepth = 5) {
  let n = 0;
  const visited = new Set();
  function walk(d, depth) {
    if (depth > maxDepth || n > 2000) return;
    let real;
    try { real = fs.realpathSync(d); } catch { return; }
    if (visited.has(real)) return;
    visited.add(real);
    for (const e of dirEntries(d)) {
      if (DEFAULT_SKIP_DIRS.has(e.name)) continue;
      const f = path.join(d, e.name);
      if (isDirOrSymlinkDir(f, e)) walk(f, depth + 1);
      else if (isFileOrSymlinkFile(f, e)) n++;
    }
  }
  walk(dir, 0);
  return n;
}

// ─── Instruction File & Skill Analysis Helpers ───────────────────────

const PKG_MANAGER_RES = [
  ['npm', /\bnpm\b/i], ['yarn', /\byarn\b/i], ['pnpm', /\bpnpm\b/i], ['bun', /\bbun\b/i],
  ['uv', /\buv\s+(?:run|pip|sync|add|venv)\b/i], ['pip', /\bpip3?\b/i], ['poetry', /\bpoetry\b/i],
  ['cargo', /\bcargo\b/i], ['go', /\bgo\s+(?:get|mod|build|test)\b/i],
  ['blaze', /\b(?:blaze|bazel)\b/i], ['maven', /\bmvn\b/i], ['gradle', /\bgradle\b/i],
];

const TEST_RUNNER_RES = [
  ['node --test', /\bnode\s+--test\b/i], ['vitest', /\bvitest\b/i], ['jest', /\bjest\b/i],
  ['mocha', /\bmocha\b/i], ['pytest', /\bpytest\b/i], ['unittest', /\bunittest\b/i],
  ['go test', /\bgo\s+test\b/i], ['cargo test', /\bcargo\s+test\b/i],
  ['playwright', /\bplaywright\b/i], ['cypress', /\bcypress\b/i], ['rspec', /\brspec\b/i],
];

const LANGUAGE_RES = [
  ['typescript', /\btypescript\b/i], ['javascript', /\bjavascript\b|\bnode\.?js\b/i],
  ['python', /\bpython3?\b/i], ['go', /\bgolang\b|\bgo\s+\d/i], ['rust', /\brust\b/i],
  ['java', /\bjava\b/i], ['kotlin', /\bkotlin\b/i], ['swift', /\bswift\b/i],
  ['terraform', /\bterraform\b/i], ['sql', /\bsql\b/i],
];

const TOOL_LOCKIN_RE = /\b(Bash|Read|Edit|Write|MultiEdit|TodoWrite|WebFetch|Glob|Grep|run_command|view_file|replace_file_content|write_to_file|grep_search|find_by_name|ShellTool|ReadFileTool|WriteFileTool|EditFileTool|run_shell_command)\b/g;

function extractDirectives(text) {
  const s = text || '';
  const pick = (pairs) => pairs.filter(([, rx]) => rx.test(s)).map(([name]) => name);
  return {
    pkg_managers: pick(PKG_MANAGER_RES),
    test_runners: pick(TEST_RUNNER_RES),
    languages: pick(LANGUAGE_RES),
  };
}

/**
 * Strip fenced code blocks (``` / ~~~) and inline code spans (`...`) from Markdown
 * so example snippets do not generate false-positive broken link warnings.
 */
function stripMarkdownCode(text) {
  if (typeof text !== 'string' || !text) return '';

  // 1. Line-by-line fenced code block removal (handles 3+ ` or ~, including list-indented fences)
  const lines = text.split(/\r?\n/);
  const noFences = [];
  let fenceChar = null;
  let fenceLen = 0;

  for (const line of lines) {
    if (!fenceChar) {
      const open = line.match(/^[ \t]*(`{3,}|~{3,})(.*)$/);
      if (open) {
        const ch = open[1][0];
        const len = open[1].length;
        const rest = open[2] || '';
        // CommonMark: backtick fence info strings cannot contain backticks (inline code span instead)
        if (ch === '`' && rest.includes('`')) {
          noFences.push(line);
        } else {
          fenceChar = ch;
          fenceLen = len;
          noFences.push('');
        }
        continue;
      }
      noFences.push(line);
    } else {
      const close = line.match(/^[ \t]*(`{3,}|~{3,})[ \t]*$/);
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      noFences.push('');
    }
  }

  // 2. Strip inline code spans (`...`, ``...``, etc.) within paragraphs
  const joined = noFences.join('\n');
  let out = '';
  let i = 0;
  while (i < joined.length) {
    if (joined[i] !== '`') {
      out += joined[i++];
      continue;
    }
    let tickLen = 0;
    while (i + tickLen < joined.length && joined[i + tickLen] === '`') tickLen++;
    const paraEnd = joined.indexOf('\n\n', i + tickLen);
    const limit = paraEnd === -1 ? joined.length : paraEnd;
    let j = i + tickLen;
    let closePos = -1;
    while (j < limit) {
      if (joined[j] === '`') {
        let runLen = 0;
        while (j + runLen < limit && joined[j + runLen] === '`') runLen++;
        if (runLen === tickLen) {
          closePos = j;
          break;
        }
        j += runLen;
      } else {
        j++;
      }
    }
    if (closePos !== -1) {
      out += ' ';
      i = closePos + tickLen;
    } else {
      out += joined.slice(i, i + tickLen);
      i += tickLen;
    }
  }
  return out;
}

function isRelativeLocalFileRef(rawTarget) {
  if (!rawTarget || typeof rawTarget !== 'string') return false;
  const trimmed = rawTarget.trim();
  if (!trimmed || trimmed.startsWith('#')) return false;
  // Ignore ANY URI scheme (http:, https:, mailto:, customization://, vscode://, file:, etc.)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return false;
  // Ignore template placeholders (<...>, {...}, ${...}) and globs (*)
  if (/[<>{}$*]/.test(trimmed)) return false;

  const ref = trimmed.split('#')[0].split('?')[0].trim();
  if (!ref) return false;
  // Ignore absolute, protocol-relative, home-dir, and Google3/Piper depot monorepo paths
  if (ref.startsWith('/') || ref.startsWith('~')) return false;
  if (/^(?:\.\/)?(?:google3|depot)\//i.test(ref)) return false;

  // Only check genuine relative local file references:
  // - paths with a slash (./..., ../..., references/..., scripts/..., assets/...)
  // - bare filenames with a file extension (foo.md, bar.py, baz.sh)
  // Ignore bare single-word placeholder identifiers (url, URL, image_path, link, path)
  const hasSlash = ref.includes('/');
  const hasFileExt = /^[^/\s]+\.[a-zA-Z][a-zA-Z0-9]{0,9}$/.test(ref);
  return hasSlash || hasFileExt;
}

function extractBrokenRefs(text, baseDir) {
  if (!text || !baseDir) return [];
  const broken = new Set();
  // Strip fenced code blocks (``` / ~~~) and inline code spans (`...`) first
  const cleaned = stripMarkdownCode(text);

  // 1. Markdown links: [label](relative/path)
  for (const m of cleaned.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\)/g)) {
    const rawTarget = m[1].trim();
    if (!isRelativeLocalFileRef(rawTarget)) continue;
    const ref = rawTarget.split('#')[0].split('?')[0].trim();
    const candidate = path.resolve(baseDir, ref);
    if (!fs.existsSync(candidate)) broken.add(ref);
  }

  // 2. Gemini/Claude `@path/to/file.md` imports (must start at line start or whitespace, contain `/` or `.md`/`.txt`/`.json`)
  for (const m of cleaned.matchAll(/(?:^|\s)@((?:\.\.?\/)?[A-Za-z0-9_.\-/]+\.(?:md|txt|json|toml|ya?ml|sh|py|js|ts))\b/gm)) {
    const ref = m[1].trim();
    if (!ref || ref.includes('*') || /^(?:\.\/)?(?:google3|depot)\//i.test(ref)) continue;
    const candidate = path.resolve(baseDir, ref);
    if (!fs.existsSync(candidate)) broken.add(`@${ref}`);
  }

  return [...broken].slice(0, 20);
}

function extractBlockHashes(text) {
  if (!text) return [];
  const hashes = new Set();
  const blocks = text.split(/\r?\n\s*\r?\n/);
  for (const block of blocks) {
    const norm = block.replace(/\s+/g, ' ').trim().toLowerCase();
    if (norm.length < 40) continue;
    hashes.add(crypto.createHash('sha256').update(norm).digest('hex').slice(0, 12));
  }
  return [...hashes].slice(0, 50);
}

function extractToolRefs(text) {
  if (!text) return [];
  const found = new Set();
  for (const m of text.matchAll(TOOL_LOCKIN_RE)) {
    found.add(m[1]);
  }
  return [...found].sort();
}

function buildInstructionFile({ kind, scope, tool, repo, filePath, baseDir, content }) {
  const relPath = baseDir
    ? (path.relative(baseDir, filePath) || path.basename(filePath))
    : path.basename(filePath);
  return {
    kind,
    scope,
    tool,
    ...(repo ? { repo } : {}),
    rel_path: relPath,
    bytes: Buffer.byteLength(content, 'utf8'),
    line_count: content ? content.split(/\r?\n/).length : 0,
    word_count: wordCount(content),
    est_tokens: estTokens(content),
    mtime_iso: getMtimeIso(filePath),
    sections: mdSections(content),
    broken_refs: extractBrokenRefs(content, path.dirname(filePath)),
    secret_hits: detectSecrets(content), // [{ type, line }] — NEVER raw values
    directives: extractDirectives(content),
    block_hashes: extractBlockHashes(content),
  };
}

function recordInstructionFile(opts, info, localList) {
  if (!info) return;
  if (Array.isArray(localList)) localList.push(info);
  if (Array.isArray(opts?.instructionFiles)) opts.instructionFiles.push(info);
  if (info.secret_hits?.length && Array.isArray(opts?.securityFindings)) {
    for (const hit of info.secret_hits) {
      opts.securityFindings.push({
        rule_id: 'GCS-SEC-002',
        severity: 'critical',
        category: 'security_hygiene',
        title: `Secret detected in ${info.kind}`,
        tool: info.tool,
        source: info.scope === 'repo' && info.repo ? `repo:${info.repo}` : info.scope,
        target_path: info.rel_path,
        secret_type: hit.type,
        detail: `Potential ${hit.type} secret detected in ${info.kind} at line ${hit.line}.`,
        remediation: `Remove the literal secret from ${info.rel_path} (line ${hit.line}), rotate the credential, and reference it via environment variables instead.`,
      });
    }
  }
}

// ─── MCP Security & Inventory Analysis (PRE-REDACTION) ───────────────

let _pathDirsCache = null;
function commandExistsOnPath(cmd) {
  if (!cmd || typeof cmd !== 'string') return null;
  if (_pathDirsCache === null) {
    _pathDirsCache = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  }
  const isWin = process.platform === 'win32';
  const exts = isWin ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';') : [''];
  for (const dir of _pathDirsCache) {
    for (const ext of exts) {
      try {
        const full = path.join(dir, cmd + ext);
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return true;
      } catch {}
    }
  }
  return false;
}

function checkPinning(command, args) {
  const cmdBase = path.basename(command || '').toLowerCase();
  const argList = Array.isArray(args) ? args.map(String) : [];

  if (cmdBase === 'npx' || cmdBase === 'npx.cmd') {
    // Find the package specifier (skip flags like -y, --yes, -p, --package, -q)
    let pkg = null;
    for (let i = 0; i < argList.length; i++) {
      const a = argList[i];
      if (a === '-p' || a === '--package') { pkg = argList[i + 1]; break; }
      if (a.startsWith('--package=')) { pkg = a.slice('--package='.length); break; }
      if (a.startsWith('-')) continue;
      pkg = a;
      break;
    }
    if (!pkg) return { pinned: true };
    // Scoped pkg: @scope/name@1.2.3 ; unscoped: name@1.2.3
    const versionPart = pkg.startsWith('@') ? pkg.slice(pkg.indexOf('/') + 1) : pkg;
    const atIdx = versionPart.indexOf('@');
    if (atIdx === -1) return { pinned: false, unpinned_reason: 'unpinned_npx' };
    const ver = versionPart.slice(atIdx + 1);
    if (!ver || ver === 'latest' || ver === 'next') {
      return { pinned: false, unpinned_reason: 'unpinned_npx_latest' };
    }
    return { pinned: true };
  }

  if (cmdBase === 'uvx' || cmdBase === 'uvx.exe') {
    const pkg = argList.find(a => !a.startsWith('-'));
    if (!pkg) return { pinned: true };
    if (!pkg.includes('==') && !pkg.includes('@')) {
      return { pinned: false, unpinned_reason: 'unpinned_uvx' };
    }
    return { pinned: true };
  }

  if (cmdBase === 'docker' && argList[0] === 'run') {
    // Find image arg (first non-flag after `run` that isn't a flag value)
    const valueFlags = new Set(['-e', '--env', '-v', '--volume', '-p', '--publish', '--name', '--network', '-w', '--workdir', '-u', '--user', '--entrypoint', '--env-file']);
    let img = null;
    for (let i = 1; i < argList.length; i++) {
      const a = argList[i];
      if (valueFlags.has(a)) { i++; continue; }
      if (a.startsWith('-')) continue;
      img = a;
      break;
    }
    if (img && (img.endsWith(':latest') || (!img.includes(':') && !img.includes('@sha256:')))) {
      return { pinned: false, unpinned_reason: 'unpinned_docker' };
    }
  }

  return { pinned: true };
}

function checkMcpPathValidity(command, args, baseDir, homeDir) {
  if (!command) return { path_valid: null };
  const isLocalPath = (s) => /^(?:\/|\.\.?\/|~(?:\/|\\|$)|[A-Za-z]:\\)/.test(s);

  // 1. Check command itself if it is a filesystem path
  if (isLocalPath(command)) {
    const resolved = path.isAbsolute(expandHome(command, homeDir))
      ? expandHome(command, homeDir)
      : (baseDir ? path.resolve(baseDir, command) : path.resolve(command));
    if (!fs.existsSync(resolved)) {
      return { path_valid: false, broken_path: command };
    }
  }

  // 2. Check script file arguments (e.g. `node /path/to/server.js`, `python3 ~/mcp.py`)
  const argList = Array.isArray(args) ? args.map(String) : [];
  for (const a of argList) {
    if (a.startsWith('-')) continue;
    if (isLocalPath(a) && /\.(?:js|mjs|cjs|ts|py|sh|rb|go|bin|exe)$/i.test(a)) {
      const expanded = expandHome(a, homeDir);
      const resolved = path.isAbsolute(expanded)
        ? expanded
        : (baseDir ? path.resolve(baseDir, expanded) : null);
      if (resolved && !fs.existsSync(resolved)) {
        return { path_valid: false, broken_path: a };
      }
    }
  }

  // 3. If bare command name (not a path), check PATH
  if (!isLocalPath(command) && !command.includes('/') && !command.includes('\\')) {
    const exists = commandExistsOnPath(command);
    if (exists === false) {
      return { path_valid: false, broken_path: command };
    }
    if (exists === true) return { path_valid: true };
  }

  return { path_valid: true };
}

/**
 * Inspect raw MCP server definitions BEFORE redaction.
 * Populates opts.mcpInventory and opts.securityFindings without ever storing secret values.
 */
function analyzeMcpServers(rawServers, { tool, scope, repo, sourcePath, baseDir, homeDir }, opts) {
  if (!rawServers || typeof rawServers !== 'object') return [];
  const entries = [];

  for (const [name, cfg] of Object.entries(rawServers)) {
    if (!cfg || typeof cfg !== 'object') continue;

    // Normalize command & args (OpenCode uses command: string[])
    let command = '';
    let args = [];
    if (Array.isArray(cfg.command)) {
      command = String(cfg.command[0] || '');
      args = cfg.command.slice(1).map(String);
    } else if (typeof cfg.command === 'string') {
      command = cfg.command;
      args = Array.isArray(cfg.args) ? cfg.args.map(String) : [];
    }

    const url = cfg.httpUrl || cfg.url || cfg.serverUrl || '';
    let transport = 'unknown';
    if (cfg.type === 'sse' || (typeof url === 'string' && /\/sse(?:$|\?)/i.test(url))) {
      transport = 'sse';
    } else if (cfg.httpUrl || cfg.type === 'http' || cfg.type === 'streamable-http' || url) {
      transport = 'http';
    } else if (command || cfg.type === 'stdio' || cfg.type === 'local') {
      transport = 'stdio';
    }

    // Pre-redaction hardcoded secret detection (NEVER emit values!)
    const secretFields = [];
    const inspectMap = (mapObj, prefix) => {
      if (!mapObj || typeof mapObj !== 'object') return;
      for (const [k, v] of Object.entries(mapObj)) {
        if (typeof v !== 'string' || !v.trim()) continue;
        if (isEnvVarRef(v) || looksLikePlaceholder(v)) continue;
        const hits = detectSecrets(v);
        if (hits.length > 0) {
          secretFields.push({ field: `${prefix}.${k}`, secret_type: hits[0].type });
        } else if (isSensitiveKey(k) && v.trim().length >= 6) {
          secretFields.push({ field: `${prefix}.${k}`, secret_type: 'sensitive_key_literal' });
        }
      }
    };
    inspectMap(cfg.env, 'env');
    inspectMap(cfg.headers, 'headers');
    inspectMap(cfg.environment, 'env');

    // Inspect CLI args for inline secrets
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (isEnvVarRef(a)) continue;
      const hits = detectSecrets(a);
      if (hits.length > 0) {
        secretFields.push({ field: `args[${i}]`, secret_type: hits[0].type });
        continue;
      }
      const flagVal = a.match(/^--?(?:api[-_]?key|token|secret|password|auth[-_]?token)=(.+)$/i);
      if (flagVal && !isEnvVarRef(flagVal[1]) && !looksLikePlaceholder(flagVal[1]) && flagVal[1].length >= 6) {
        secretFields.push({ field: `args[${i}]`, secret_type: 'cli_arg_secret' });
      }
    }

    // Inspect URL for embedded credentials or query token
    if (typeof url === 'string' && url) {
      const urlHits = detectSecrets(url);
      if (urlHits.length > 0) {
        secretFields.push({ field: 'url', secret_type: urlHits[0].type });
      } else if (/[?&](?:api_?key|token|secret|key)=([^&]+)/i.test(url)) {
        const qm = url.match(/[?&](?:api_?key|token|secret|key)=([^&]+)/i);
        if (qm && !isEnvVarRef(qm[1]) && !looksLikePlaceholder(qm[1]) && qm[1].length >= 6) {
          secretFields.push({ field: 'url', secret_type: 'url_query_secret' });
        }
      }
    }

    const pinInfo = transport === 'stdio' ? checkPinning(command, args) : { pinned: true };
    const pathInfo = transport === 'stdio'
      ? checkMcpPathValidity(command, args, baseDir, homeDir)
      : { path_valid: null };

    const argsSummary = args.length ? redact(args.slice(0, 6).join(' ')).slice(0, 120) : '';

    const item = {
      name,
      tool,
      scope,
      ...(repo ? { repo } : {}),
      transport,
      ...(command ? { command } : {}),
      ...(argsSummary ? { args_summary: argsSummary } : {}),
      pinned: pinInfo.pinned,
      ...(pinInfo.unpinned_reason ? { unpinned_reason: pinInfo.unpinned_reason } : {}),
      has_hardcoded_secret: secretFields.length > 0,
      secret_fields: secretFields,
      path_valid: pathInfo.path_valid,
      ...(pathInfo.broken_path ? { broken_path: pathInfo.broken_path } : {}),
    };

    entries.push(item);
    if (Array.isArray(opts?.mcpInventory)) opts.mcpInventory.push(item);

    // Emit structured security findings
    if (Array.isArray(opts?.securityFindings)) {
      const srcLabel = scope === 'repo' && repo ? `repo:${repo}` : scope;
      for (const sf of secretFields) {
        opts.securityFindings.push({
          rule_id: 'GCS-SEC-001',
          severity: 'critical',
          category: 'security_hygiene',
          tool,
          source: srcLabel,
          ...(sourcePath ? { target_path: sourcePath } : {}),
          server: name,
          field: sf.field,
          secret_type: sf.secret_type,
          detail: `MCP server "${name}" (${tool}) has a hardcoded secret (${sf.secret_type}) in ${sf.field}.`,
          remediation: `Replace the literal value in ${sf.field} with an environment variable reference (e.g. "\${MY_SECRET_VAR}") and rotate the exposed credential.`,
        });
      }
      if (!pinInfo.pinned) {
        opts.securityFindings.push({
          rule_id: 'GCS-SEC-004',
          severity: 'warning',
          category: 'security_hygiene',
          title: `Unpinned MCP package: ${name}`,
          tool,
          source: srcLabel,
          ...(sourcePath ? { target_path: sourcePath } : {}),
          server: name,
          detail: `MCP server "${name}" (${tool}) executes an unpinned package (${pinInfo.unpinned_reason}: ${command} ${argsSummary}).`,
          remediation: `Pin an explicit package version (e.g. @scope/pkg@1.2.3 or digest) to prevent supply-chain drift.`,
        });
      }
      if (pathInfo.path_valid === false) {
        opts.securityFindings.push({
          rule_id: 'GCS-SEC-005',
          severity: 'warning',
          category: 'security_hygiene',
          title: `Broken MCP server path: ${name}`,
          tool,
          source: srcLabel,
          ...(sourcePath ? { target_path: sourcePath } : {}),
          server: name,
          detail: `MCP server "${name}" (${tool}) references a missing path or binary: ${pathInfo.broken_path}.`,
          remediation: `Verify that "${pathInfo.broken_path}" is installed or remove the stale MCP server entry.`,
        });
      }
    }
  }
  return entries;
}

/** Detect duplicate/conflicting MCP server definitions across tools or scopes. */
function detectDuplicateMcps(mcpInventory, securityFindings) {
  if (!Array.isArray(mcpInventory) || !Array.isArray(securityFindings)) return;
  const byName = new Map();
  for (const item of mcpInventory) {
    if (!byName.has(item.name)) byName.set(item.name, []);
    byName.get(item.name).push(item);
  }
  for (const [name, list] of byName.entries()) {
    if (list.length < 2) continue;
    const signatures = new Set(list.map(i => `${i.transport}:${i.command || ''}:${i.args_summary || ''}`));
    if (signatures.size > 1) {
      const locations = [...new Set(list.map(i => i.repo ? `${i.tool}(${i.repo})` : `${i.tool}(${i.scope})`))];
      securityFindings.push({
        rule_id: 'GCS-MCP-005',
        severity: 'info',
        category: 'mcp_governance',
        title: `Conflicting MCP server configuration: ${name}`,
        tool: 'multi-tool',
        source: 'cross-tool',
        server: name,
        detail: `MCP server "${name}" has conflicting configurations across ${locations.join(', ')}.`,
        remediation: `Align the command/arguments for "${name}" across tools to prevent inconsistent behavior.`,
      });
    }
  }
}

// ─── Core Gemini CLI Scanners ────────────────────────────────────────

function scanSettings(gdir, opts = {}) {
  const settingsPath = path.join(gdir, 'settings.json');
  const raw = tryReadJSONC(settingsPath);
  if (!raw || typeof raw !== 'object') return { found: false };

  // Pre-redaction MCP inventory & security analysis
  analyzeMcpServers(raw.mcpServers, {
    tool: 'gemini',
    scope: 'global',
    sourcePath: settingsPath,
    baseDir: gdir,
    homeDir: opts.homeDir,
  }, opts);

  const hooksObj = (raw.hooks && typeof raw.hooks === 'object' && !Array.isArray(raw.hooks)) ? raw.hooks : {};
  const hookEvents = Object.keys(hooksObj).filter(k => {
    const v = hooksObj[k];
    return Array.isArray(v) ? v.length > 0 : !!v;
  }).sort();
  const hookCount = hookEvents.reduce((acc, k) => acc + (Array.isArray(hooksObj[k]) ? hooksObj[k].length : 1), 0);

  const mcpAllowed = Array.isArray(raw.mcp?.allowed) ? [...raw.mcp.allowed] : [];
  const mcpExcluded = Array.isArray(raw.mcp?.excluded) ? [...raw.mcp.excluded] : [];
  const toolsExclude = Array.isArray(raw.tools?.exclude) ? [...raw.tools.exclude] : [];
  const excludeToolsLegacy = Array.isArray(raw.excludeTools) ? [...raw.excludeTools] : [];
  const disableYolo = !!raw.security?.disableYoloMode;
  const approvalMode = raw.approvalMode || raw.security?.approvalMode || (disableYolo ? 'default' : null);

  return {
    found: true,
    mcp_servers: redactDict(raw.mcpServers || {}),
    model: raw.model || {},
    experimental: redactDict(raw.experimental || {}),
    auth_type: (raw.security?.auth?.selectedType) || null,
    agents_config: redactDict(raw.agents || {}),
    context_config: {
      fileName: raw.context?.fileName || null,
      includeDirectories: Array.isArray(raw.context?.includeDirectories) ? raw.context.includeDirectories.length : 0,
    },
    auto_memory: raw.autoMemory !== undefined ? !!raw.autoMemory : null,
    security_flags: {
      yolo_mode: !disableYolo && (approvalMode === 'yolo' || raw.security?.yolo === true || raw.general?.yolo === true || raw.yolo === true),
      disable_yolo_mode: disableYolo,
      approval_mode: approvalMode,
      sandbox_enabled: !!(raw.sandbox || raw.tools?.sandbox),
      telemetry_enabled: raw.telemetry?.enabled !== undefined ? !!raw.telemetry.enabled : null,
      auto_accept: !!(raw.autoAccept || raw.tools?.autoAccept || raw.security?.enablePermanentToolApproval),
      has_mcp_allowlist: mcpAllowed.length > 0,
      has_mcp_denylist: mcpExcluded.length > 0,
      mcp_allowed_count: mcpAllowed.length,
      mcp_excluded_count: mcpExcluded.length,
      has_tools_exclude: toolsExclude.length > 0,
      tools_exclude_count: toolsExclude.length,
      has_exclude_tools_legacy: excludeToolsLegacy.length > 0,
      tools_exclude: toolsExclude,
    },
    hooks_summary: {
      total_events: hookEvents.length,
      events: hookEvents,
      hook_count: hookCount,
      enabled: raw.hooksConfig?.enabled !== false,
      disabled: raw.hooksConfig?.enabled === false,
    },
    mcp_governance: {
      allowed: mcpAllowed,
      excluded: mcpExcluded,
      has_allowlist: mcpAllowed.length > 0,
    },
  };
}

function scanCommands(gdir) {
  const cdir = path.join(gdir, 'commands');
  if (!isDirOrSymlinkDir(cdir)) return { found: false, count: 0, names: [] };
  const files = boundedRglob(cdir, /\.toml$/i, { maxDepth: 3 });
  const names = files.map(f => {
    const rel = path.relative(cdir, f).replace(/\.toml$/i, '');
    return rel.split(path.sep).join(':');
  }).sort();
  return { found: names.length > 0, count: names.length, names };
}

function scanGeminiMd(gdir, opts = {}) {
  const filePath = path.join(gdir, 'GEMINI.md');
  const content = tryRead(filePath);
  if (!content) return { found: false };
  const info = buildInstructionFile({
    kind: 'GEMINI.md',
    scope: 'global',
    tool: 'gemini',
    filePath,
    baseDir: gdir,
    content,
  });
  recordInstructionFile(opts, info);
  return { found: true, word_count: info.word_count, sections: info.sections, content };
}

/** Reusable skill directory parser — shared across all tools & repos. */
function parseSkillsDir(sdir, source, opts = {}) {
  const skills = [];
  for (const ent of dirEntries(sdir)) {
    if (ent.name.startsWith('.')) continue;
    const d = path.join(sdir, ent.name);
    if (isBrokenSymlink(d, ent)) {
      if (Array.isArray(opts?.securityFindings)) {
        opts.securityFindings.push({
          rule_id: 'GCS-SKL-014',
          severity: 'warning',
          category: 'skill_workflow',
          title: `Dangling skill symlink: ${ent.name}`,
          tool: source,
          source: opts.repo ? `repo:${opts.repo}` : 'global',
          target_path: d,
          detail: `Dangling skill symlink "${ent.name}" in ${source} skills directory.`,
          remediation: `Remove or relink the broken symlink "${d}".`,
        });
      }
      continue;
    }
    if (!isDirOrSymlinkDir(d, ent)) continue;

    const smPath = path.join(d, 'SKILL.md');
    const hasMd = isFileOrSymlinkFile(smPath);
    const hasRefsDir = isDirOrSymlinkDir(path.join(d, 'references')) || isDirOrSymlinkDir(path.join(d, 'reference'));
    const hasScriptsDir = isDirOrSymlinkDir(path.join(d, 'scripts'));

    const info = {
      name: ent.name,
      source,
      source_tool: source,
      rel_path: path.join(ent.name, 'SKILL.md'),
      has_skill_md: hasMd,
      has_references_dir: hasRefsDir,
      has_scripts_dir: hasScriptsDir,
      line_count: 0,
      word_count: 0,
      est_tokens: 0,
      frontmatter_valid: false,
      frontmatter_name: null,
      broken_local_refs: [],
      secret_hits: [],
      tool_refs: [],
    };

    if (hasMd) {
      const content = tryRead(smPath) || '';
      const fm = parseFrontmatterDetailed(content);
      Object.assign(info, fm.data);
      // Preserve directory name if frontmatter didn't supply name, or keep frontmatter name
      if (!info.name) info.name = ent.name;
      info.file_count = countFiles(d);
      info.line_count = content ? content.split(/\r?\n/).length : 0;
      info.word_count = wordCount(content);
      info.est_tokens = estTokens(content);
      info.frontmatter_valid = fm.valid;
      info.frontmatter_name = fm.raw_name;
      info.broken_local_refs = extractBrokenRefs(content, d);
      info.secret_hits = detectSecrets(content);
      info.tool_refs = extractToolRefs(content);
      // Advisory: check for best-practice sections
      info._has_gotchas = /^##\s+gotchas/im.test(content);
      info._has_validation = /^##\s+validation/im.test(content);

      if (info.secret_hits.length && Array.isArray(opts?.securityFindings)) {
        for (const hit of info.secret_hits) {
          opts.securityFindings.push({
            rule_id: 'GCS-SEC-003',
            severity: 'critical',
            category: 'security_hygiene',
            tool: source,
            source: opts.repo ? `repo:${opts.repo}` : 'global',
            target_path: smPath,
            secret_type: hit.type,
            detail: `Potential ${hit.type} secret in skill "${info.name}" (${source}) at line ${hit.line}.`,
            remediation: `Remove the literal secret from ${info.name}/SKILL.md (line ${hit.line}) and rotate the credential.`,
          });
        }
      }
    }
    skills.push(info);
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

function scanSkills(gdir, opts = {}) {
  return parseSkillsDir(path.join(gdir, 'skills'), 'gemini', opts);
}

function scanAgents(gdir) {
  const agents = [];
  const dirs = [path.join(gdir, 'agents')];
  const extDir = path.join(gdir, 'extensions');
  for (const ent of dirEntries(extDir)) {
    const full = path.join(extDir, ent.name);
    if (isDirOrSymlinkDir(full, ent)) dirs.push(path.join(full, 'agents'));
  }
  for (const dir of dirs) {
    for (const ent of dirEntries(dir)) {
      if (!ent.name.endsWith('.md')) continue;
      const full = path.join(dir, ent.name);
      if (!isFileOrSymlinkFile(full, ent)) continue;
      const content = tryRead(full) || '';
      const info = { name: ent.name.replace(/\.md$/, ''), source: path.relative(gdir, dir), path: full };
      Object.assign(info, parseFrontmatter(content));
      agents.push(info);
    }
  }
  return agents;
}

function scanExtensions(gdir, opts = {}) {
  const edir = path.join(gdir, 'extensions');
  if (!isDirOrSymlinkDir(edir)) return { found: false, extensions: [] };
  const exts = [];
  for (const e of dirEntries(edir)) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(edir, e.name);
    if (isBrokenSymlink(full, e)) {
      if (Array.isArray(opts?.securityFindings)) {
        opts.securityFindings.push({
          rule_id: 'GCS-SKL-014',
          severity: 'warning',
          category: 'ops_readiness',
          title: `Dangling extension symlink: ${e.name}`,
          tool: 'gemini',
          source: 'global',
          target_path: full,
          detail: `Dangling extension symlink "${e.name}" in ~/.gemini/extensions.`,
          remediation: `Reinstall or unlink the broken extension "${e.name}".`,
        });
      }
      continue;
    }
    if (isDirOrSymlinkDir(full, e)) exts.push(e.name);
  }
  exts.sort();

  const enablement = {};
  const raw = tryReadJSON(path.join(edir, 'extension-enablement.json'));
  if (raw && typeof raw === 'object') {
    for (const [n, c] of Object.entries(raw)) {
      const overrides = c?.overrides || [];
      enablement[n] = { enabled: !overrides.some(o => typeof o === 'string' && o.startsWith('!')) };
    }
  }
  return { found: true, extensions: exts, enablement };
}

function scanPolicies(gdir) {
  const pdir = path.join(gdir, 'policies');
  if (!isDirOrSymlinkDir(pdir)) return { found: false };
  const files = {};
  const parsed_rules = [];
  for (const f of dirEntries(pdir)) {
    const full = path.join(pdir, f.name);
    if (f.name.endsWith('.toml') && isFileOrSymlinkFile(full, f)) {
      const content = tryRead(full) || '';
      files[f.name] = content;
      const rules = parsePolicyToml(content);
      for (const r of rules) {
        if (r._table === 'rule' || (typeof r._table === 'string' && r._table.endsWith('.rule'))) {
          parsed_rules.push({
            filename: f.name,
            toolName: r.toolName,
            decision: r.decision,
            commandPrefix: r.commandPrefix,
            priority: r.priority,
            modes: r.modes || null,
            mcpName: r.mcpName || null,
            argsPattern: r.argsPattern || null,
            denyMessage: r.denyMessage || null,
            interactive: r.interactive !== undefined ? r.interactive : null,
            commandRegex: r.commandRegex || null,
            subagent: r.subagent || null,
            allowRedirection: r.allowRedirection || null,
            toolAnnotations: r.toolAnnotations || null,
          });
        }
      }
    }
  }
  return { found: true, files, parsed_rules };
}

// ─── Behavioral Tool-Chain & Command Verb Helpers ────────────────────

/** Deduplicate consecutive identical tool calls and extract sliding 3-gram counts. */
function computeSlidingChainPatterns(toolChains, limit = 15) {
  const counts = {};
  for (const tc of toolChains) {
    const raw = tc.chain || [];
    const dedup = [];
    for (const tool of raw) {
      if (dedup.length === 0 || dedup[dedup.length - 1] !== tool) dedup.push(tool);
    }
    if (dedup.length < 3) continue;
    for (let i = 0; i <= dedup.length - 3; i++) {
      const fp = `${dedup[i]}→${dedup[i + 1]}→${dedup[i + 2]}`;
      counts[fp] = (counts[fp] || 0) + 1;
    }
  }
  const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, limit);
  return Object.fromEntries(sorted);
}

const SHELL_TOOL_NAMES = new Set(['ShellTool', 'run_shell_command', 'run_command', 'Bash', 'shell', 'execute_command']);

/** Extract ONLY the executable verb from a shell command string (zero args/secrets). */
function extractCommandVerb(cmdStr) {
  if (typeof cmdStr !== 'string') return null;
  // Take first command segment before pipe/and/semicolon
  const firstSeg = cmdStr.trim().split(/[|;&\n]/)[0].trim();
  if (!firstSeg) return null;
  const tokens = firstSeg.split(/\s+/);
  for (const tok of tokens) {
    // Skip env var assignments like NODE_ENV=test and wrappers like sudo/env/time
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue;
    if (tok === 'sudo' || tok === 'env' || tok === 'time' || tok === 'nohup') continue;
    const base = path.basename(tok).replace(/^['"]|['"]$/g, '');
    if (/^[A-Za-z0-9._-]{1,40}$/.test(base)) return base.toLowerCase();
    return null;
  }
  return null;
}

function scanConversations(gdir, opts = {}) {
  const tmp = path.join(gdir, 'tmp');
  if (!isDirOrSymlinkDir(tmp)) return { found: false };
  const toolUsage = {}, models = {}, topics = [], userPrompts = [], toolChains = [], commandVerbs = {};
  let totalSessions = 0;
  let earliest = null, earliestMs = Infinity;
  let latest = null, latestMs = -Infinity;
  const totalTokens = { input: 0, output: 0, cached: 0, thoughts: 0 };
  const projectActivity = {};

  const chatDays = (typeof opts.chatDays === 'number' && Number.isFinite(opts.chatDays) && opts.chatDays > 0)
    ? opts.chatDays
    : null;
  const cutoffMs = chatDays ? Date.now() - chatDays * 86400000 : null;

  for (const pent of dirEntries(tmp)) {
    const pdir = path.join(tmp, pent.name);
    if (!isDirOrSymlinkDir(pdir, pent) || pent.name.startsWith('.')) continue;
    const pname = pent.name;
    const ptool = {};
    let psess = 0;

    // logs.json — honor cutoffMs!
    const logs = tryReadJSON(path.join(pdir, 'logs.json'));
    if (Array.isArray(logs)) {
      for (const e of logs) {
        if (e.type === 'user' && e.message && !e.message.startsWith('/')) {
          if (cutoffMs && e.timestamp) {
            const ms = Date.parse(e.timestamp);
            if (!Number.isNaN(ms) && ms < cutoffMs) continue;
          }
          userPrompts.push({ project: pname, timestamp: e.timestamp || '', text: e.message.slice(0, 300) });
        }
      }
    }

    // chats/*.jsonl
    const chatsDir = path.join(pdir, 'chats');
    for (const ent of dirEntries(chatsDir)) {
      if (!ent.name.startsWith('session-') || !ent.name.endsWith('.jsonl')) continue;
      const sessionChain = [];
      let sessionMatched = !cutoffMs;
      const content = tryRead(path.join(chatsDir, ent.name), MAX_TRANSCRIPT_BYTES) || '';
      for (const line of content.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let d; try { d = JSON.parse(line); } catch { continue; }
        const ts = d.timestamp;
        if (ts) {
          const ms = Date.parse(ts);
          if (cutoffMs && !Number.isNaN(ms) && ms < cutoffMs) continue;
          sessionMatched = true;
          if (!Number.isNaN(ms)) {
            if (ms < earliestMs) { earliestMs = ms; earliest = ts; }
            if (ms > latestMs) { latestMs = ms; latest = ts; }
          }
        }
        for (const tc of (d.toolCalls || [])) {
          const n = tc.name || 'unknown';
          toolUsage[n] = (toolUsage[n] || 0) + 1;
          ptool[n] = (ptool[n] || 0) + 1;
          sessionChain.push(n);
          if (SHELL_TOOL_NAMES.has(n)) {
            const rawCmd = tc.args?.command || tc.args?.CommandLine || tc.args?.cmd || tc.input?.command;
            const verb = extractCommandVerb(rawCmd);
            if (verb) commandVerbs[verb] = (commandVerbs[verb] || 0) + 1;
          }
        }
        if (d.type === 'gemini' && d.model) models[d.model] = (models[d.model] || 0) + 1;
        for (const t of (d.thoughts || [])) { if (t.subject) topics.push(t.subject); }
        if (d.tokens) { for (const k of Object.keys(totalTokens)) totalTokens[k] += (d.tokens[k] || 0); }
      }
      if (sessionMatched) {
        totalSessions++;
        psess++;
      }
      if (sessionChain.length >= 3) {
        toolChains.push({ project: pname, session: ent.name, chain: sessionChain });
      }
    }
    const topTools = Object.entries(ptool).sort((a, b) => b[1] - a[1]).slice(0, 10);
    projectActivity[pname] = { sessions: psess, top_tools: Object.fromEntries(topTools) };
  }

  const topicCounts = {};
  for (const t of topics) topicCounts[t] = (topicCounts[t] || 0) + 1;
  const top20Tools = Object.entries(toolUsage).sort((a, b) => b[1] - a[1]).slice(0, 20);
  const top15Topics = Object.entries(topicCounts).sort((a, b) => b[1] - a[1]).slice(0, 15);
  const top20Verbs = Object.entries(commandVerbs).sort((a, b) => b[1] - a[1]).slice(0, 20);

  return {
    found: true,
    total_sessions: totalSessions,
    timespan: { earliest, latest },
    projects: projectActivity,
    tool_usage_top_20: Object.fromEntries(top20Tools),
    models_used: models,
    thought_topics_top_15: Object.fromEntries(top15Topics),
    total_tokens: totalTokens,
    user_prompt_count: userPrompts.length,
    user_prompts: userPrompts,
    chat_days_filter: chatDays,
    tool_chains: toolChains,
    chain_patterns: computeSlidingChainPatterns(toolChains, 15),
    command_verbs: Object.fromEntries(top20Verbs),
  };
}

function scanProjectGeminiMds(gdir, opts = {}) {
  const results = [];
  const seenFiles = new Set();
  const paths = new Set();
  const pj = tryReadJSON(path.join(gdir, 'projects.json'));
  if (Array.isArray(pj)) {
    for (const p of pj) paths.add(p.path || p.projectRoot || '');
  } else if (pj && typeof pj === 'object') {
    for (const v of Object.values(pj)) {
      if (v && typeof v === 'object') paths.add(v.path || v.projectRoot || '');
    }
  }
  // Bounded depth-1 check for tmp/<proj>/.project_root (never recursively walks tmp/)
  const tmpDir = path.join(gdir, 'tmp');
  for (const pent of dirEntries(tmpDir)) {
    const pdir = path.join(tmpDir, pent.name);
    if (!isDirOrSymlinkDir(pdir, pent) || pent.name.startsWith('.')) continue;
    const c = tryRead(path.join(pdir, '.project_root'));
    if (c) paths.add(c.trim());
  }

  for (const pp of paths) {
    if (!pp) continue;
    const candidates = [path.join(pp, 'GEMINI.md')];
    const gd = path.join(pp, '.gemini');
    if (isDirOrSymlinkDir(gd)) candidates.push(...boundedRglob(gd, 'GEMINI.md', { maxDepth: 3 }));
    for (const gmd of candidates) {
      const resolved = path.resolve(gmd);
      if (seenFiles.has(resolved)) continue;
      const c = tryRead(gmd);
      if (c) {
        seenFiles.add(resolved);
        const info = buildInstructionFile({
          kind: 'GEMINI.md',
          scope: 'repo',
          tool: 'gemini',
          repo: path.basename(pp),
          filePath: gmd,
          baseDir: pp,
          content: c,
        });
        recordInstructionFile(opts, info);
        results.push({ project: path.basename(pp), path: gmd, word_count: info.word_count, sections: info.sections });
      }
    }
  }
  return results;
}

// ─── Claude Code (~/.claude & ~/.claude.json) ────────────────────────

function scanClaude(home, opts = {}) {
  const cdir = path.join(home, '.claude');
  const claudeJsonPath = path.join(home, '.claude.json');
  const hasDir = isDirOrSymlinkDir(cdir);
  const hasJson = isFileOrSymlinkFile(claudeJsonPath);
  if (!hasDir && !hasJson) return { found: false };

  const result = {
    found: true,
    skills: hasDir ? parseSkillsDir(path.join(cdir, 'skills'), 'claude', opts) : [],
    claude_mds: [],
    agents: [],
    commands: [],
    rules: [],
    mcp_servers: [],
    hooks: { total_events: 0, events: [], hook_count: 0 },
    settings: null,
  };

  if (hasDir) {
    // Bounded check for ~/.claude/CLAUDE.md (avoids walking massive projects/debug/file-history trees)
    const rootClaudeMd = path.join(cdir, 'CLAUDE.md');
    const c = tryRead(rootClaudeMd);
    if (c) {
      const info = buildInstructionFile({
        kind: 'CLAUDE.md',
        scope: 'global',
        tool: 'claude',
        filePath: rootClaudeMd,
        baseDir: cdir,
        content: c,
      });
      recordInstructionFile(opts, info);
      result.claude_mds.push({ path: rootClaudeMd, word_count: info.word_count, sections: info.sections });
    }

    // ~/.claude/rules/*.md
    const rulesDir = path.join(cdir, 'rules');
    for (const f of boundedRglob(rulesDir, /\.md$/i, { maxDepth: 2 })) {
      const content = tryRead(f) || '';
      const info = buildInstructionFile({
        kind: 'claude_rule',
        scope: 'global',
        tool: 'claude',
        filePath: f,
        baseDir: cdir,
        content,
      });
      recordInstructionFile(opts, info);
      result.rules.push({ name: path.basename(f, '.md'), word_count: info.word_count });
    }

    // ~/.claude/agents/*.md
    const agentsDir = path.join(cdir, 'agents');
    for (const ent of dirEntries(agentsDir)) {
      if (!ent.name.endsWith('.md')) continue;
      const full = path.join(agentsDir, ent.name);
      if (!isFileOrSymlinkFile(full, ent)) continue;
      const fm = parseFrontmatter(tryRead(full) || '');
      result.agents.push({ name: fm.name || ent.name.replace(/\.md$/, ''), model: fm.model || null, description: fm.description || null });
    }

    // ~/.claude/commands/**/*.md
    const cmdsDir = path.join(cdir, 'commands');
    for (const f of boundedRglob(cmdsDir, /\.md$/i, { maxDepth: 3 })) {
      const rel = path.relative(cmdsDir, f).replace(/\.md$/i, '').split(path.sep).join(':');
      result.commands.push(rel);
    }
    result.commands.sort();

    // ~/.claude/settings.json
    const settingsPath = path.join(cdir, 'settings.json');
    const rawSettings = tryReadJSONC(settingsPath);
    if (rawSettings && typeof rawSettings === 'object') {
      const hooksObj = (rawSettings.hooks && typeof rawSettings.hooks === 'object') ? rawSettings.hooks : {};
      const hookEvents = Object.keys(hooksObj).filter(k => Array.isArray(hooksObj[k]) ? hooksObj[k].length > 0 : !!hooksObj[k]).sort();
      const hookCount = hookEvents.reduce((acc, k) => acc + (Array.isArray(hooksObj[k]) ? hooksObj[k].length : 1), 0);
      result.hooks = { total_events: hookEvents.length, events: hookEvents, hook_count: hookCount };

      const perms = rawSettings.permissions || {};
      const allowList = Array.isArray(perms.allow) ? perms.allow : [];
      const denyList = Array.isArray(perms.deny) ? perms.deny : [];
      const askList = Array.isArray(perms.ask) ? perms.ask : [];
      const hasBypass = perms.defaultMode === 'bypassPermissions';
      const hasWildcardBash = allowList.some(a => typeof a === 'string' && /^Bash\(\s*\*?\s*\)$/i.test(a.trim()));

      const enabledPlugins = rawSettings.enabledPlugins && typeof rawSettings.enabledPlugins === 'object'
        ? Object.entries(rawSettings.enabledPlugins).filter(([, v]) => !!v).map(([k]) => k).sort()
        : [];

      result.settings = {
        model: rawSettings.model || null,
        permissions: {
          default_mode: perms.defaultMode || null,
          allow_count: allowList.length,
          deny_count: denyList.length,
          ask_count: askList.length,
          has_bypass_permissions: hasBypass,
          has_wildcard_bash: hasWildcardBash,
        },
        enabled_plugins: enabledPlugins,
      };

      if (hasBypass && Array.isArray(opts?.securityFindings)) {
        opts.securityFindings.push({
          rule_id: 'GCS-SEC-006',
          severity: 'critical',
          category: 'security_hygiene',
          title: 'Claude Code bypassPermissions mode enabled',
          tool: 'claude',
          source: 'global',
          target_path: settingsPath,
          detail: 'Claude Code defaultMode is set to "bypassPermissions", disabling all approval prompts.',
          remediation: 'Change permissions.defaultMode to "default" or "acceptEdits" and add explicit deny rules.',
        });
      }
      if (hasWildcardBash && Array.isArray(opts?.securityFindings)) {
        opts.securityFindings.push({
          rule_id: 'GCS-SEC-006',
          severity: 'warning',
          category: 'security_hygiene',
          title: 'Claude Code wildcard Bash(*) permission allowed',
          tool: 'claude',
          source: 'global',
          target_path: settingsPath,
          detail: 'Claude Code permissions.allow contains wildcard Bash(*) allowing unrestricted shell execution.',
          remediation: 'Replace Bash(*) with scoped command prefixes and add deny rules for destructive commands.',
        });
      }
    }
  }

  // ~/.claude.json — global & per-project MCP servers
  if (hasJson) {
    const cjson = tryReadJSON(claudeJsonPath);
    if (cjson && typeof cjson === 'object') {
      if (cjson.mcpServers && typeof cjson.mcpServers === 'object') {
        analyzeMcpServers(cjson.mcpServers, {
          tool: 'claude',
          scope: 'global',
          sourcePath: claudeJsonPath,
          baseDir: home,
          homeDir: home,
        }, opts);
        result.mcp_servers = Object.keys(cjson.mcpServers).sort();
      }
      if (cjson.projects && typeof cjson.projects === 'object') {
        let projMcpCount = 0;
        for (const pcfg of Object.values(cjson.projects)) {
          if (pcfg?.mcpServers && typeof pcfg.mcpServers === 'object') {
            projMcpCount += Object.keys(pcfg.mcpServers).length;
          }
        }
        result.project_mcp_count = projMcpCount;
      }
    }
  }

  return result;
}

// ─── Antigravity 2.0 / Jetski / Agents Hub Scanners ──────────────────

function scanAntigravityFlavor(gdir, flavor = 'antigravity', opts = {}) {
  const agDir = path.join(gdir, flavor);
  if (!isDirOrSymlinkDir(agDir)) return { found: false };
  const result = { found: true, flavor };

  // Skills
  result.skills = parseSkillsDir(path.join(agDir, 'skills'), flavor, opts);

  // Reverse map conv_id -> project name from cache/projects.json if available
  const convProjectMap = new Map();
  const projectsCache = tryReadJSON(path.join(agDir, 'cache', 'projects.json'));
  if (projectsCache && typeof projectsCache === 'object') {
    result.cached_projects = Object.keys(projectsCache).length;
    for (const [projPath, val] of Object.entries(projectsCache)) {
      const projName = path.basename(projPath) || projPath;
      if (typeof val === 'string') convProjectMap.set(val, projName);
      else if (Array.isArray(val)) for (const id of val) convProjectMap.set(String(id), projName);
    }
  }

  // Brain conversations — honor --chat-days, extract project + tool_chains + chain_patterns
  const brainDir = path.join(agDir, 'brain');
  const chatDays = (typeof opts.chatDays === 'number' && Number.isFinite(opts.chatDays) && opts.chatDays > 0)
    ? opts.chatDays
    : null;
  const cutoffMs = chatDays ? Date.now() - chatDays * 86400000 : null;

  if (isDirOrSymlinkDir(brainDir)) {
    const convDirs = dirEntries(brainDir).filter(e => isDirOrSymlinkDir(path.join(brainDir, e.name), e) && !e.name.startsWith('.'));
    result.brain_conversations = convDirs.length;

    const toolUsage = {};
    const userPrompts = [];
    const toolChains = [];
    const commandVerbs = {};
    let totalSteps = 0;
    let earliest = null, earliestMs = Infinity;
    let latest = null, latestMs = -Infinity;
    let conversationsParsed = 0;
    const artifactCount = { md: 0, json: 0, other: 0 };

    for (const cdir of convDirs) {
      const logsDir = path.join(brainDir, cdir.name, '.system_generated', 'logs');
      const transcriptPath = path.join(logsDir, 'transcript.jsonl');
      const fullTranscriptPath = path.join(logsDir, 'transcript_full.jsonl');
      const content = tryRead(transcriptPath, MAX_TRANSCRIPT_BYTES) || tryRead(fullTranscriptPath, MAX_TRANSCRIPT_BYTES);
      if (!content) continue;

      const convProject = convProjectMap.get(cdir.name) || `${flavor}:${cdir.name.slice(0, 8)}`;
      const sessionChain = [];
      let convMatched = !cutoffMs;

      for (const f of dirEntries(path.join(brainDir, cdir.name))) {
        if (f.isFile() && !f.name.startsWith('.')) {
          if (f.name.endsWith('.md')) artifactCount.md++;
          else if (f.name.endsWith('.json')) artifactCount.json++;
          else artifactCount.other++;
        }
      }

      for (const line of content.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let d; try { d = JSON.parse(line); } catch { continue; }

        const ts = d.created_at;
        if (ts) {
          const ms = Date.parse(ts);
          if (cutoffMs && !Number.isNaN(ms) && ms < cutoffMs) continue;
          convMatched = true;
          if (!Number.isNaN(ms)) {
            if (ms < earliestMs) { earliestMs = ms; earliest = ts; }
            if (ms > latestMs) { latestMs = ms; latest = ts; }
          }
        }
        totalSteps++;

        for (const tc of (d.tool_calls || [])) {
          const n = tc.name || 'unknown';
          toolUsage[n] = (toolUsage[n] || 0) + 1;
          sessionChain.push(n);
          if (SHELL_TOOL_NAMES.has(n)) {
            const rawCmd = tc.args?.command || tc.args?.CommandLine || tc.args?.cmd || tc.input?.command;
            const verb = extractCommandVerb(rawCmd);
            if (verb) commandVerbs[verb] = (commandVerbs[verb] || 0) + 1;
          }
        }

        if (d.type === 'USER_INPUT' && d.content) {
          const start = d.content.indexOf('<USER_REQUEST>');
          const end = d.content.indexOf('</USER_REQUEST>');
          if (start >= 0 && end > start) {
            const req = d.content.slice(start + 14, end).trim().slice(0, 300);
            if (req.length > 5) {
              userPrompts.push({ conv: cdir.name.slice(0, 8), project: convProject, text: req });
            }
          }
        }
      }

      if (convMatched) conversationsParsed++;
      if (sessionChain.length >= 3) {
        toolChains.push({ project: convProject, session: cdir.name.slice(0, 8), chain: sessionChain });
      }
    }

    const topTools = Object.entries(toolUsage).sort((a, b) => b[1] - a[1]).slice(0, 20);
    const topVerbs = Object.entries(commandVerbs).sort((a, b) => b[1] - a[1]).slice(0, 20);
    result.brain_intelligence = {
      conversations_parsed: conversationsParsed,
      total_steps: totalSteps,
      timespan: { earliest, latest },
      tool_usage_top_20: Object.fromEntries(topTools),
      user_prompt_count: userPrompts.length,
      user_prompts: userPrompts.slice(0, 50),
      tool_chains: toolChains,
      chain_patterns: computeSlidingChainPatterns(toolChains, 15),
      command_verbs: Object.fromEntries(topVerbs),
      artifacts: artifactCount,
    };
  } else {
    result.brain_conversations = 0;
    result.brain_intelligence = null;
  }

  // MCP config — analyze pre-redaction & keep backward-compat string[] names
  const mcpPath = path.join(agDir, 'mcp_config.json');
  const mcpRaw = tryReadJSONC(mcpPath);
  if (mcpRaw && mcpRaw.mcpServers && typeof mcpRaw.mcpServers === 'object') {
    analyzeMcpServers(mcpRaw.mcpServers, {
      tool: flavor,
      scope: 'global',
      sourcePath: mcpPath,
      baseDir: agDir,
      homeDir: opts.homeDir,
    }, opts);
    result.mcp_servers = Object.keys(mcpRaw.mcpServers).sort();
  } else {
    result.mcp_servers = [];
  }

  // Knowledge items (exclude .lock and hidden files)
  const kDir = path.join(agDir, 'knowledge');
  if (isDirOrSymlinkDir(kDir)) {
    result.knowledge_items = dirEntries(kDir).filter(e => {
      if (e.name.startsWith('.') || e.name.endsWith('.lock')) return false;
      const full = path.join(kDir, e.name);
      return isDirOrSymlinkDir(full, e) || isFileOrSymlinkFile(full, e);
    }).length;
  } else {
    result.knowledge_items = 0;
  }

  // Plugins (sorted deterministically)
  const pluginsDir = path.join(agDir, 'plugins');
  if (isDirOrSymlinkDir(pluginsDir)) {
    result.plugins = dirEntries(pluginsDir)
      .filter(e => !e.name.startsWith('.') && isDirOrSymlinkDir(path.join(pluginsDir, e.name), e))
      .map(e => e.name)
      .sort();
  }

  // Settings
  const settingsJson = tryReadJSONC(path.join(agDir, 'settings.json'));
  if (settingsJson && typeof settingsJson === 'object') {
    result.settings = {
      model: settingsJson.model || null,
      colorScheme: settingsJson.colorScheme || null,
      trustedWorkspaces: (settingsJson.trustedWorkspaces || []).length,
      permissionRules: (settingsJson.permissions?.allow || []).length,
    };
  }

  // History
  const historyPath = path.join(agDir, 'history.jsonl');
  if (isFileOrSymlinkFile(historyPath)) {
    const histContent = tryRead(historyPath);
    result.history_entries = histContent ? histContent.split(/\r?\n/).filter(l => l.trim()).length : 0;
  }

  // Import manifest
  const importManifest = tryReadJSON(path.join(agDir, 'import_manifest.json'));
  if (importManifest) {
    result.import_manifest = importManifest;
  }

  return result;
}

/** Backward-compatible alias for scanning the Desktop flavor */
function scanAntigravity(gdir, opts) {
  return scanAntigravityFlavor(gdir, 'antigravity', opts);
}

/** Scan Jetski (~/.gemini/jetski & ~/.gemini/config/skills). */
function scanJetski(gdir, opts = {}) {
  const jetskiDir = path.join(gdir, 'jetski');
  const configSkillsDir = path.join(gdir, 'config', 'skills');
  const hasJetski = isDirOrSymlinkDir(jetskiDir);
  const hasConfigSkills = isDirOrSymlinkDir(configSkillsDir);
  if (!hasJetski && !hasConfigSkills) return { found: false };

  const base = hasJetski ? scanAntigravityFlavor(gdir, 'jetski', opts) : { found: true, flavor: 'jetski', skills: [], mcp_servers: [], brain_conversations: 0, brain_intelligence: null };
  // Merge builtin/skills & ~/.gemini/config/skills
  const seenNames = new Set((base.skills || []).map(s => s.name));
  for (const extraDir of [path.join(jetskiDir, 'builtin', 'skills'), configSkillsDir]) {
    if (!isDirOrSymlinkDir(extraDir)) continue;
    for (const sk of parseSkillsDir(extraDir, 'jetski', opts)) {
      if (!seenNames.has(sk.name)) {
        seenNames.add(sk.name);
        base.skills.push(sk);
      }
    }
  }
  base.skills.sort((a, b) => a.name.localeCompare(b.name));
  return base;
}

/** Scan ~/.agents/skills/ (cross-agent `npx skills add` hub). */
function scanAgentsHub(home, opts = {}) {
  const skillsDir = path.join(home, '.agents', 'skills');
  if (!isDirOrSymlinkDir(skillsDir)) return { found: false, skills: [] };
  return { found: true, skills: parseSkillsDir(skillsDir, 'agents-hub', opts) };
}

// ─── Deepened Ecosystem Scanners ─────────────────────────────────────

function scanContinue(home, opts = {}) {
  const cdir = path.join(home, '.continue');
  if (!isDirOrSymlinkDir(cdir)) return { found: false };
  const result = {
    found: true,
    skills: parseSkillsDir(path.join(cdir, 'skills'), 'continue', opts),
    rules: [],
    mcp_servers: [],
  };

  // Rules (~/.continue/rules/*.md)
  const rulesDir = path.join(cdir, 'rules');
  for (const f of boundedRglob(rulesDir, /\.md$/i, { maxDepth: 2 })) {
    const content = tryRead(f) || '';
    const info = buildInstructionFile({ kind: 'continue_rule', scope: 'global', tool: 'continue', filePath: f, baseDir: cdir, content });
    recordInstructionFile(opts, info);
    result.rules.push(path.basename(f));
  }
  result.rules.sort();

  // config.json
  const cfgJsonPath = path.join(cdir, 'config.json');
  const cfgJson = tryReadJSONC(cfgJsonPath);
  if (cfgJson && typeof cfgJson === 'object') {
    if (Array.isArray(cfgJson.models)) result.model_count = cfgJson.models.length;
    if (cfgJson.experimental?.modelContextProtocolServers) {
      const mcpMap = {};
      for (const srv of cfgJson.experimental.modelContextProtocolServers) {
        if (srv?.transport) mcpMap[srv.name || 'continue-mcp'] = srv.transport;
      }
      analyzeMcpServers(mcpMap, { tool: 'continue', scope: 'global', sourcePath: cfgJsonPath, baseDir: cdir, homeDir: home }, opts);
      result.mcp_servers.push(...Object.keys(mcpMap));
    }
  }
  // config.yaml presence
  const cfgYaml = tryRead(path.join(cdir, 'config.yaml'));
  if (cfgYaml) {
    result.has_config_yaml = true;
    const mcpMatches = [...cfgYaml.matchAll(/^\s*-\s*name:\s*["']?([^"'\n]+)["']?/gm)].map(m => m[1].trim());
    if (/mcpServers:/i.test(cfgYaml) && mcpMatches.length && !result.mcp_servers.length) {
      result.mcp_servers.push(...mcpMatches);
    }
  }
  result.mcp_servers = [...new Set(result.mcp_servers)].sort();
  return result;
}

function scanWindsurf(home, opts = {}) {
  const wdir = path.join(home, '.codeium', 'windsurf');
  if (!isDirOrSymlinkDir(wdir)) return { found: false };
  const result = {
    found: true,
    skills: parseSkillsDir(path.join(wdir, 'skills'), 'windsurf', opts),
    mcp_servers: [],
    global_rules: { found: false },
  };

  // mcp_config.json
  const mcpPath = path.join(wdir, 'mcp_config.json');
  const mcpRaw = tryReadJSONC(mcpPath);
  if (mcpRaw?.mcpServers && typeof mcpRaw.mcpServers === 'object') {
    analyzeMcpServers(mcpRaw.mcpServers, { tool: 'windsurf', scope: 'global', sourcePath: mcpPath, baseDir: wdir, homeDir: home }, opts);
    result.mcp_servers = Object.keys(mcpRaw.mcpServers).sort();
  }

  // memories/global_rules.md
  const grPath = path.join(wdir, 'memories', 'global_rules.md');
  const grContent = tryRead(grPath);
  if (grContent) {
    const info = buildInstructionFile({ kind: 'windsurf_global_rules', scope: 'global', tool: 'windsurf', filePath: grPath, baseDir: wdir, content: grContent });
    recordInstructionFile(opts, info);
    result.global_rules = { found: true, word_count: info.word_count, sections: info.sections };
  }

  return result;
}

function scanJetBrains(home, opts = {}) {
  const candidates = [
    path.join(home, 'Library', 'Application Support', 'JetBrains', 'Air'),
    path.join(home, '.config', 'JetBrains', 'Air'),
    path.join(home, '.local', 'share', 'JetBrains', 'Air'),
    path.join(home, 'AppData', 'Roaming', 'JetBrains', 'Air'),
  ];
  const jbDir = candidates.find(d => isDirOrSymlinkDir(d));
  const junieDir = path.join(home, '.junie');
  const hasJunie = isDirOrSymlinkDir(junieDir);
  if (!jbDir && !hasJunie) return { found: false };

  const result = { found: true, rules: [] };
  if (jbDir) {
    const rulesDir = path.join(jbDir, 'rules');
    result.rules = dirEntries(rulesDir)
      .filter(e => !e.name.startsWith('.') && isFileOrSymlinkFile(path.join(rulesDir, e.name), e))
      .map(e => e.name)
      .sort();
  }
  if (hasJunie) {
    result.junie = { found: true };
    const guidePath = path.join(junieDir, 'guidelines.md');
    const guide = tryRead(guidePath);
    if (guide) {
      const info = buildInstructionFile({ kind: 'junie_guidelines', scope: 'global', tool: 'jetbrains', filePath: guidePath, baseDir: junieDir, content: guide });
      recordInstructionFile(opts, info);
      result.junie.guidelines = { found: true, word_count: info.word_count };
    }
    const mcpPath = path.join(junieDir, 'mcp', 'mcp.json');
    const mcpRaw = tryReadJSONC(mcpPath);
    if (mcpRaw?.mcpServers && typeof mcpRaw.mcpServers === 'object') {
      analyzeMcpServers(mcpRaw.mcpServers, { tool: 'jetbrains', scope: 'global', sourcePath: mcpPath, baseDir: junieDir, homeDir: home }, opts);
      result.junie.mcp_servers = Object.keys(mcpRaw.mcpServers).sort();
    }
  }
  return result;
}

function scanOpenCode(home, opts = {}) {
  const candidates = [
    path.join(home, '.opencode'),
    path.join(home, '.config', 'opencode'),
  ];
  // Only check cwd if explicitly opted in (prevents homeDir test & CLI leakage)
  if (opts.includeCwd) {
    const cwdOC = path.join(process.cwd(), '.opencode');
    if (!candidates.includes(cwdOC)) candidates.push(cwdOC);
  }

  const ocDir = candidates.find(c => isDirOrSymlinkDir(c));
  if (!ocDir) return { found: false };

  const result = { found: true, config_dir: ocDir };

  // Support both opencode.jsonc and opencode.json
  const configPath = isFileOrSymlinkFile(path.join(ocDir, 'opencode.jsonc'))
    ? path.join(ocDir, 'opencode.jsonc')
    : path.join(ocDir, 'opencode.json');
  const configRaw = tryRead(configPath);
  if (configRaw !== null) {
    try {
      const config = JSON.parse(stripJsonc(configRaw));
      if (config.mcp && typeof config.mcp === 'object') {
        analyzeMcpServers(config.mcp, { tool: 'opencode', scope: 'global', sourcePath: configPath, baseDir: ocDir, homeDir: home }, opts);
      }
      result.config = {
        has_provider: !!(config.provider && Object.keys(config.provider).length),
        has_mcp: !!(config.mcp && Object.keys(config.mcp).length),
        mcp_servers: config.mcp ? Object.keys(config.mcp).sort() : [],
        tools_disabled: config.tools ? Object.entries(config.tools).filter(([, v]) => v === false).map(([k]) => k) : [],
        tools_enabled: config.tools ? Object.entries(config.tools).filter(([, v]) => v === true).map(([k]) => k) : [],
        permissions: config.permission ? redactDict(config.permission) : null,
      };
    } catch {
      result.config = { parse_error: true };
    }
  }

  // Agents (.opencode/agent/*.md)
  const agentDir = path.join(ocDir, 'agent');
  result.agents = dirEntries(agentDir)
    .filter(e => e.name.endsWith('.md') && isFileOrSymlinkFile(path.join(agentDir, e.name), e))
    .map(e => {
      const content = tryRead(path.join(agentDir, e.name)) || '';
      const fm = parseFrontmatter(content);
      return {
        name: e.name.replace(/\.md$/, ''),
        model: fm.model || null,
        mode: fm.mode || null,
        hidden: fm.hidden === 'true',
        has_tools: content.includes('tools:'),
      };
    });

  // Skills — use shared parseSkillsDir for symlink safety + lint metadata
  result.skills = parseSkillsDir(path.join(ocDir, 'skills'), 'opencode', opts);

  // Commands
  const cmdDir = path.join(ocDir, 'command');
  result.commands = dirEntries(cmdDir)
    .filter(e => e.name.endsWith('.md') && isFileOrSymlinkFile(path.join(cmdDir, e.name), e))
    .map(e => {
      const content = tryRead(path.join(cmdDir, e.name)) || '';
      const fm = parseFrontmatter(content);
      return {
        name: e.name.replace(/\.md$/, ''),
        description: fm.description || null,
        model: fm.model || null,
        subtask: fm.subtask === 'true',
      };
    });

  // Custom tools, plugins, themes, glossary, TUI config
  const toolDir = path.join(ocDir, 'tool');
  result.custom_tools = dirEntries(toolDir)
    .filter(e => e.name.endsWith('.ts') && isFileOrSymlinkFile(path.join(toolDir, e.name), e))
    .map(e => e.name.replace(/\.ts$/, ''))
    .sort();

  const pluginDir = path.join(ocDir, 'plugins');
  result.plugins = dirEntries(pluginDir)
    .filter(e => isFileOrSymlinkFile(path.join(pluginDir, e.name), e))
    .map(e => e.name)
    .sort();

  const themeDir = path.join(ocDir, 'themes');
  result.themes = dirEntries(themeDir)
    .filter(e => e.name.endsWith('.json') && isFileOrSymlinkFile(path.join(themeDir, e.name), e))
    .map(e => e.name.replace(/\.json$/, ''))
    .sort();

  const glossDir = path.join(ocDir, 'glossary');
  const glossFiles = dirEntries(glossDir).filter(e => e.name.endsWith('.md') && isFileOrSymlinkFile(path.join(glossDir, e.name), e));
  result.glossary = { count: glossFiles.length, languages: glossFiles.map(e => e.name.replace(/\.md$/, '')).sort() };

  const tuiConfig = tryReadJSON(path.join(ocDir, 'tui.json'));
  if (tuiConfig) {
    result.tui_config = {
      has_plugins: !!(tuiConfig.plugin && tuiConfig.plugin.length),
      plugin_count: tuiConfig.plugin ? tuiConfig.plugin.length : 0,
    };
  }

  // AGENTS.md alongside .opencode (parent dir)
  const agentsMdPath = path.join(path.dirname(ocDir), 'AGENTS.md');
  const agentsMd = tryRead(agentsMdPath);
  if (agentsMd) {
    const info = buildInstructionFile({ kind: 'AGENTS.md', scope: 'global', tool: 'opencode', filePath: agentsMdPath, baseDir: path.dirname(ocDir), content: agentsMd });
    recordInstructionFile(opts, info);
    result.agents_md = { size: agentsMd.length, word_count: info.word_count, sections: info.sections };
  }

  return result;
}

// ─── New Modern Ecosystem Scanners (Cursor, Codex, Copilot, Cline/Roo, Zed, Aider) ───

function scanCursor(home, opts = {}) {
  const cdir = path.join(home, '.cursor');
  if (!isDirOrSymlinkDir(cdir)) return { found: false };
  const result = {
    found: true,
    mcp_servers: [],
    skills: parseSkillsDir(path.join(cdir, 'skills'), 'cursor', opts),
    rules: [],
  };

  const mcpPath = path.join(cdir, 'mcp.json');
  const mcpRaw = tryReadJSONC(mcpPath);
  if (mcpRaw?.mcpServers && typeof mcpRaw.mcpServers === 'object') {
    analyzeMcpServers(mcpRaw.mcpServers, { tool: 'cursor', scope: 'global', sourcePath: mcpPath, baseDir: cdir, homeDir: home }, opts);
    result.mcp_servers = Object.keys(mcpRaw.mcpServers).sort();
  }

  const rulesDir = path.join(cdir, 'rules');
  for (const f of boundedRglob(rulesDir, /\.(?:mdc|md)$/i, { maxDepth: 2 })) {
    const content = tryRead(f) || '';
    const fm = parseFrontmatter(content);
    const info = buildInstructionFile({ kind: 'cursor_rule', scope: 'global', tool: 'cursor', filePath: f, baseDir: cdir, content });
    recordInstructionFile(opts, info);
    result.rules.push({ name: path.basename(f), always_apply: fm.alwaysApply === 'true', globs: fm.globs || null });
  }
  return result;
}

function scanCodex(home, opts = {}) {
  const cdir = path.join(home, '.codex');
  if (!isDirOrSymlinkDir(cdir)) return { found: false };
  const result = {
    found: true,
    model: null,
    approval_policy: null,
    sandbox_mode: null,
    mcp_servers: [],
    skills: parseSkillsDir(path.join(cdir, 'skills'), 'codex', opts),
    agents_md: { found: false },
  };

  const cfgPath = path.join(cdir, 'config.toml');
  const cfgText = tryRead(cfgPath);
  if (cfgText) {
    const doc = parseTomlDocument(cfgText);
    result.model = doc.model || null;
    result.approval_policy = doc.approval_policy || null;
    result.sandbox_mode = doc.sandbox_mode || null;
    if (doc.mcp_servers && typeof doc.mcp_servers === 'object') {
      analyzeMcpServers(doc.mcp_servers, { tool: 'codex', scope: 'global', sourcePath: cfgPath, baseDir: cdir, homeDir: home }, opts);
      result.mcp_servers = Object.keys(doc.mcp_servers).sort();
    }
    if (result.approval_policy === 'never' && result.sandbox_mode === 'danger-full-access' && Array.isArray(opts?.securityFindings)) {
      opts.securityFindings.push({
        rule_id: 'GCS-SEC-006',
        severity: 'critical',
        category: 'security_hygiene',
        title: 'Codex CLI unrestricted approval and sandbox mode',
        tool: 'codex',
        source: 'global',
        target_path: cfgPath,
        detail: 'Codex CLI is configured with approval_policy = "never" and sandbox_mode = "danger-full-access".',
        remediation: 'Use approval_policy = "on-request" or sandbox_mode = "workspace-write" in ~/.codex/config.toml.',
      });
    }
  }

  const agentsPath = path.join(cdir, 'AGENTS.md');
  const agentsContent = tryRead(agentsPath);
  if (agentsContent) {
    const info = buildInstructionFile({ kind: 'AGENTS.md', scope: 'global', tool: 'codex', filePath: agentsPath, baseDir: cdir, content: agentsContent });
    recordInstructionFile(opts, info);
    result.agents_md = { found: true, word_count: info.word_count, sections: info.sections };
  }

  return result;
}

function scanCopilot(home, opts = {}) {
  const copilotDir = path.join(home, '.copilot');
  const vscodeUserDirs = [
    path.join(home, 'Library', 'Application Support', 'Code', 'User'),
    path.join(home, '.config', 'Code', 'User'),
    path.join(home, 'AppData', 'Roaming', 'Code', 'User'),
  ];
  const vscodeMcpPath = vscodeUserDirs.map(d => path.join(d, 'mcp.json')).find(p => isFileOrSymlinkFile(p));
  const hasCopilotDir = isDirOrSymlinkDir(copilotDir);
  if (!hasCopilotDir && !vscodeMcpPath) return { found: false };

  const result = {
    found: true,
    skills: hasCopilotDir ? parseSkillsDir(path.join(copilotDir, 'skills'), 'copilot', opts) : [],
    mcp_servers: [],
  };

  if (hasCopilotDir) {
    const mcpPath = path.join(copilotDir, 'mcp-config.json');
    const mcpRaw = tryReadJSONC(mcpPath);
    const servers = mcpRaw?.mcpServers || mcpRaw?.servers;
    if (servers && typeof servers === 'object') {
      analyzeMcpServers(servers, { tool: 'copilot', scope: 'global', sourcePath: mcpPath, baseDir: copilotDir, homeDir: home }, opts);
      result.mcp_servers.push(...Object.keys(servers));
    }
  }
  if (vscodeMcpPath) {
    const vRaw = tryReadJSONC(vscodeMcpPath);
    const servers = vRaw?.servers || vRaw?.mcpServers;
    if (servers && typeof servers === 'object') {
      analyzeMcpServers(servers, { tool: 'copilot', scope: 'global', sourcePath: vscodeMcpPath, baseDir: path.dirname(vscodeMcpPath), homeDir: home }, opts);
      result.mcp_servers.push(...Object.keys(servers));
    }
  }
  result.mcp_servers = [...new Set(result.mcp_servers)].sort();
  return result;
}

function scanClineRoo(home, opts = {}) {
  const clineDir = path.join(home, '.cline');
  const rooDir = path.join(home, '.roo');
  const globalStorageRoots = [
    path.join(home, 'Library', 'Application Support', 'Code', 'User', 'globalStorage'),
    path.join(home, '.config', 'Code', 'User', 'globalStorage'),
    path.join(home, 'AppData', 'Roaming', 'Code', 'User', 'globalStorage'),
  ];
  const mcpPaths = [];
  for (const root of globalStorageRoots) {
    for (const rel of [
      path.join('saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json'),
      path.join('rooveterinaryinc.roo-cline', 'settings', 'mcp_settings.json'),
    ]) {
      const full = path.join(root, rel);
      if (isFileOrSymlinkFile(full)) mcpPaths.push(full);
    }
  }

  const hasCline = isDirOrSymlinkDir(clineDir);
  const hasRoo = isDirOrSymlinkDir(rooDir);
  if (!hasCline && !hasRoo && !mcpPaths.length) return { found: false };

  const result = {
    found: true,
    has_cline: hasCline || mcpPaths.some(p => p.includes('claude-dev')),
    has_roo: hasRoo || mcpPaths.some(p => p.includes('roo-cline')),
    mcp_servers: [],
    skills: [
      ...(hasCline ? parseSkillsDir(path.join(clineDir, 'skills'), 'cline', opts) : []),
      ...(hasRoo ? parseSkillsDir(path.join(rooDir, 'skills'), 'roo', opts) : []),
    ],
  };

  for (const mp of mcpPaths) {
    const raw = tryReadJSONC(mp);
    if (raw?.mcpServers && typeof raw.mcpServers === 'object') {
      const toolName = mp.includes('roo-cline') ? 'roo' : 'cline';
      analyzeMcpServers(raw.mcpServers, { tool: toolName, scope: 'global', sourcePath: mp, baseDir: path.dirname(mp), homeDir: home }, opts);
      result.mcp_servers.push(...Object.keys(raw.mcpServers));
    }
  }
  result.mcp_servers = [...new Set(result.mcp_servers)].sort();
  return result;
}

function scanZed(home, opts = {}) {
  const candidates = [
    path.join(home, '.config', 'zed', 'settings.json'),
    path.join(home, 'AppData', 'Roaming', 'Zed', 'settings.json'),
  ];
  const settingsPath = candidates.find(p => isFileOrSymlinkFile(p));
  if (!settingsPath) return { found: false };
  const raw = tryReadJSONC(settingsPath);
  if (!raw || typeof raw !== 'object') return { found: false };

  const hasAi = !!(raw.assistant || raw.agent || raw.context_servers || raw.language_models);
  if (!hasAi) return { found: false };

  const mcpServers = [];
  if (raw.context_servers && typeof raw.context_servers === 'object') {
    const normalized = {};
    for (const [k, v] of Object.entries(raw.context_servers)) {
      if (v && typeof v === 'object') {
        normalized[k] = v.command && typeof v.command === 'object'
          ? { command: v.command.path, args: v.command.args, env: v.command.env }
          : v;
      }
    }
    analyzeMcpServers(normalized, { tool: 'zed', scope: 'global', sourcePath: settingsPath, baseDir: path.dirname(settingsPath), homeDir: home }, opts);
    mcpServers.push(...Object.keys(normalized));
  }

  return {
    found: true,
    mcp_servers: mcpServers.sort(),
    has_agent: !!(raw.agent || raw.assistant),
    default_model: raw.agent?.default_model?.model || raw.assistant?.default_model?.model || null,
  };
}

function scanAider(home) {
  const confPath = path.join(home, '.aider.conf.yml');
  const modelPath = path.join(home, '.aider.model.settings.yml');
  const ignorePath = path.join(home, '.aiderignore');
  const hasConf = isFileOrSymlinkFile(confPath);
  const hasModel = isFileOrSymlinkFile(modelPath);
  const hasIgnore = isFileOrSymlinkFile(ignorePath);
  if (!hasConf && !hasModel && !hasIgnore) return { found: false };

  const confText = hasConf ? (tryRead(confPath) || '') : '';
  const modelMatch = confText.match(/^\s*model:\s*["']?([^"'\n#]+)/m);
  return {
    found: true,
    has_config: hasConf,
    has_model_settings: hasModel,
    has_aiderignore: hasIgnore,
    model: modelMatch ? modelMatch[1].trim() : null,
  };
}

// ─── Repo Scanner ────────────────────────────────────────────────────

function detectRepoStack(repoDir) {
  const stack = [];
  const exists = (f) => fs.existsSync(path.join(repoDir, f));
  if (exists('package.json')) stack.push('node');
  if (exists('tsconfig.json')) stack.push('typescript');
  if (exists('pyproject.toml') || exists('requirements.txt') || exists('setup.py')) stack.push('python');
  if (exists('go.mod')) stack.push('go');
  if (exists('Cargo.toml')) stack.push('rust');
  if (exists('pom.xml') || exists('build.gradle') || exists('build.gradle.kts')) stack.push('java');
  if (exists('Dockerfile') || exists('docker-compose.yml') || exists('compose.yaml')) stack.push('docker');
  if (isDirOrSymlinkDir(path.join(repoDir, '.github', 'workflows'))) stack.push('github-actions');
  if (exists('main.tf') || dirEntries(repoDir).some(e => e.name.endsWith('.tf'))) stack.push('terraform');
  return stack;
}

function scanRepos(repoPaths, opts = {}) {
  const results = [];
  for (const rp of repoPaths) {
    const p = path.resolve(expandHome(rp, opts.homeDir));
    if (!fs.existsSync(p)) { console.log(`  ⚠ Repo path not found: ${p}`); continue; }
    const repoName = path.basename(p);
    const repo = {
      path: p,
      name: repoName,
      stack: detectRepoStack(p),
      instruction_files: [],
    };
    const repoOpts = { ...opts, repo: repoName };

    // Ignore files
    repo._has_geminiignore = fs.existsSync(path.join(p, '.geminiignore'));
    repo._has_cursorignore = fs.existsSync(path.join(p, '.cursorignore'));
    repo._has_aiignore = fs.existsSync(path.join(p, '.aiignore'));
    repo._has_aiderignore = fs.existsSync(path.join(p, '.aiderignore'));

    // Root instruction files: GEMINI.md, CLAUDE.md, AGENTS.md, CONVENTIONS.md
    const readRootMd = (filename, kind, tool, targetKey) => {
      const fp = path.join(p, filename);
      const c = tryRead(fp);
      if (!c) return;
      const info = buildInstructionFile({ kind, scope: 'repo', tool, repo: repoName, filePath: fp, baseDir: p, content: c });
      recordInstructionFile(opts, info, repo.instruction_files);
      const w = c.trim() ? c.trim().split(/\s+/) : [];
      repo[targetKey] = { word_count: w.length, sections: info.sections, content_preview: w.slice(0, 500).join(' ') };
    };
    readRootMd('GEMINI.md', 'GEMINI.md', 'gemini', 'gemini_md');
    readRootMd('CLAUDE.md', 'CLAUDE.md', 'claude', 'claude_md');
    readRootMd('AGENTS.md', 'AGENTS.md', 'universal', 'agents_md');
    readRootMd('AGENTS.override.md', 'AGENTS.override.md', 'codex', 'agents_override_md');
    readRootMd('CONVENTIONS.md', 'CONVENTIONS.md', 'aider', 'conventions_md');

    // Universal .mcp.json at repo root
    const rootMcpPath = path.join(p, '.mcp.json');
    const rootMcp = tryReadJSONC(rootMcpPath);
    if (rootMcp?.mcpServers && typeof rootMcp.mcpServers === 'object') {
      analyzeMcpServers(rootMcp.mcpServers, { tool: 'mcp-json', scope: 'repo', repo: repoName, sourcePath: rootMcpPath, baseDir: p, homeDir: opts.homeDir }, opts);
      repo.mcp_json = { found: true, mcp_servers: Object.keys(rootMcp.mcpServers).sort() };
    }

    // .gemini/ project config
    const gdir = path.join(p, '.gemini');
    if (isDirOrSymlinkDir(gdir)) {
      const gcfg = {};
      const sjPath = path.join(gdir, 'settings.json');
      const sj = tryReadJSONC(sjPath);
      if (sj && typeof sj === 'object') {
        analyzeMcpServers(sj.mcpServers, { tool: 'gemini', scope: 'repo', repo: repoName, sourcePath: sjPath, baseDir: p, homeDir: opts.homeDir }, opts);
        const red = redactDict(sj);
        gcfg.settings = red;
        const mcp = red.mcpServers || {};
        gcfg.mcp_details = {};
        for (const [name, cfg] of Object.entries(mcp)) {
          gcfg.mcp_details[name] = { command: cfg.command || '', args: cfg.args || [] };
        }
      }
      const skDir = path.join(gdir, 'skills');
      if (isDirOrSymlinkDir(skDir)) {
        gcfg.skills = parseSkillsDir(skDir, 'gemini-repo', repoOpts).map(s => ({
          ...s,
          content_preview: (tryRead(path.join(skDir, s.rel_path)) || '').slice(0, 1000),
        }));
      }
      const agDir = path.join(gdir, 'agents');
      if (isDirOrSymlinkDir(agDir)) {
        gcfg.agents = [];
        for (const ent of dirEntries(agDir)) {
          if (!ent.name.endsWith('.md')) continue;
          const full = path.join(agDir, ent.name);
          if (!isFileOrSymlinkFile(full, ent)) continue;
          const c = tryRead(full) || '';
          const info = { name: ent.name.replace(/\.md$/, '') };
          Object.assign(info, parseFrontmatter(c));
          gcfg.agents.push(info);
        }
      }
      const cmds = scanCommands(gdir);
      if (cmds.found) gcfg.commands = cmds.names;

      for (const nested of boundedRglob(gdir, 'GEMINI.md', { maxDepth: 3 })) {
        const c = tryRead(nested); if (!c) continue;
        const info = buildInstructionFile({ kind: 'GEMINI.md', scope: 'repo', tool: 'gemini', repo: repoName, filePath: nested, baseDir: p, content: c });
        recordInstructionFile(opts, info, repo.instruction_files);
        const w = c.trim() ? c.trim().split(/\s+/) : [];
        gcfg.context_files = gcfg.context_files || [];
        gcfg.context_files.push({ path: path.relative(p, nested), word_count: w.length, sections: info.sections, content_preview: w.slice(0, 300).join(' ') });
      }
      repo.gemini_config = gcfg;
    }

    // .claude/ project config (deepened)
    const cdir = path.join(p, '.claude');
    if (isDirOrSymlinkDir(cdir)) {
      const ccfg = { context_files: [], skills: [], agents: [], commands: [], rules: [] };
      for (const ent of dirEntries(cdir)) {
        if (!ent.name.endsWith('.md')) continue;
        const full = path.join(cdir, ent.name);
        if (!isFileOrSymlinkFile(full, ent)) continue;
        const c = tryRead(full) || '';
        const info = buildInstructionFile({ kind: ent.name, scope: 'repo', tool: 'claude', repo: repoName, filePath: full, baseDir: p, content: c });
        recordInstructionFile(opts, info, repo.instruction_files);
        const w = c.trim() ? c.trim().split(/\s+/) : [];
        ccfg.context_files.push({ name: ent.name, word_count: w.length, sections: info.sections, content_preview: w.slice(0, 300).join(' ') });
      }
      ccfg.skills = parseSkillsDir(path.join(cdir, 'skills'), 'claude-repo', repoOpts);
      for (const ent of dirEntries(path.join(cdir, 'agents'))) {
        if (ent.name.endsWith('.md')) ccfg.agents.push(ent.name.replace(/\.md$/, ''));
      }
      for (const f of boundedRglob(path.join(cdir, 'commands'), /\.md$/i, { maxDepth: 3 })) {
        ccfg.commands.push(path.relative(path.join(cdir, 'commands'), f).replace(/\.md$/i, ''));
      }
      for (const f of boundedRglob(path.join(cdir, 'rules'), /\.md$/i, { maxDepth: 2 })) {
        const c = tryRead(f) || '';
        const info = buildInstructionFile({ kind: 'claude_rule', scope: 'repo', tool: 'claude', repo: repoName, filePath: f, baseDir: p, content: c });
        recordInstructionFile(opts, info, repo.instruction_files);
        ccfg.rules.push(path.basename(f));
      }
      const cSettingsPath = path.join(cdir, 'settings.json');
      const cSettings = tryReadJSONC(cSettingsPath);
      if (cSettings && typeof cSettings === 'object') {
        ccfg.has_settings = true;
        ccfg.has_hooks = !!(cSettings.hooks && Object.keys(cSettings.hooks).length);
      }
      repo.claude_config = ccfg;
    }

    // Cursor repo configs: .cursor/rules/*.mdc, .cursorrules, .cursor/mcp.json
    const cursorDir = path.join(p, '.cursor');
    const cursorRulesFile = path.join(p, '.cursorrules');
    const hasCursorDir = isDirOrSymlinkDir(cursorDir);
    const hasCursorRulesFile = isFileOrSymlinkFile(cursorRulesFile);
    if (hasCursorDir || hasCursorRulesFile) {
      const curCfg = { rules: [], mcp_servers: [], skills: [] };
      if (hasCursorRulesFile) {
        const c = tryRead(cursorRulesFile) || '';
        const info = buildInstructionFile({ kind: '.cursorrules', scope: 'repo', tool: 'cursor', repo: repoName, filePath: cursorRulesFile, baseDir: p, content: c });
        recordInstructionFile(opts, info, repo.instruction_files);
        curCfg.has_legacy_cursorrules = true;
      }
      if (hasCursorDir) {
        for (const f of boundedRglob(path.join(cursorDir, 'rules'), /\.(?:mdc|md)$/i, { maxDepth: 2 })) {
          const c = tryRead(f) || '';
          const fm = parseFrontmatter(c);
          const info = buildInstructionFile({ kind: 'cursor_rule', scope: 'repo', tool: 'cursor', repo: repoName, filePath: f, baseDir: p, content: c });
          recordInstructionFile(opts, info, repo.instruction_files);
          curCfg.rules.push({ name: path.basename(f), always_apply: fm.alwaysApply === 'true', globs: fm.globs || null });
        }
        const curMcpPath = path.join(cursorDir, 'mcp.json');
        const curMcp = tryReadJSONC(curMcpPath);
        if (curMcp?.mcpServers && typeof curMcp.mcpServers === 'object') {
          analyzeMcpServers(curMcp.mcpServers, { tool: 'cursor', scope: 'repo', repo: repoName, sourcePath: curMcpPath, baseDir: p, homeDir: opts.homeDir }, opts);
          curCfg.mcp_servers = Object.keys(curMcp.mcpServers).sort();
        }
        curCfg.skills = parseSkillsDir(path.join(cursorDir, 'skills'), 'cursor-repo', repoOpts);
      }
      repo.cursor_config = curCfg;
    }

    // GitHub Copilot & VS Code MCP configs
    const copilotInstrPath = path.join(p, '.github', 'copilot-instructions.md');
    const copilotInstrDir = path.join(p, '.github', 'instructions');
    const copilotPromptsDir = path.join(p, '.github', 'prompts');
    const copilotAgentsDir = path.join(p, '.github', 'agents');
    const vscodeMcpPath = path.join(p, '.vscode', 'mcp.json');
    const copilotInstrFiles = boundedRglob(copilotInstrDir, /\.instructions\.md$/i, { maxDepth: 2 });
    const copilotPrompts = boundedRglob(copilotPromptsDir, /\.prompt\.md$/i, { maxDepth: 2 });
    const copilotAgents = boundedRglob(copilotAgentsDir, /\.agent\.md$/i, { maxDepth: 2 });
    const hasCopilotRoot = isFileOrSymlinkFile(copilotInstrPath);
    const hasVscodeMcp = isFileOrSymlinkFile(vscodeMcpPath);

    if (hasCopilotRoot || copilotInstrFiles.length || copilotPrompts.length || copilotAgents.length || hasVscodeMcp) {
      const copCfg = {
        has_instructions: hasCopilotRoot,
        instruction_files: [],
        prompts: copilotPrompts.map(f => path.basename(f)).sort(),
        agents: copilotAgents.map(f => path.basename(f)).sort(),
        mcp_servers: [],
      };
      if (hasCopilotRoot) {
        const c = tryRead(copilotInstrPath) || '';
        const info = buildInstructionFile({ kind: 'copilot-instructions.md', scope: 'repo', tool: 'copilot', repo: repoName, filePath: copilotInstrPath, baseDir: p, content: c });
        recordInstructionFile(opts, info, repo.instruction_files);
      }
      for (const f of copilotInstrFiles) {
        const c = tryRead(f) || '';
        const fm = parseFrontmatter(c);
        const info = buildInstructionFile({ kind: 'copilot_instructions', scope: 'repo', tool: 'copilot', repo: repoName, filePath: f, baseDir: p, content: c });
        recordInstructionFile(opts, info, repo.instruction_files);
        copCfg.instruction_files.push({ name: path.basename(f), apply_to: fm.applyTo || null });
      }
      if (hasVscodeMcp) {
        const vRaw = tryReadJSONC(vscodeMcpPath);
        const servers = vRaw?.servers || vRaw?.mcpServers;
        if (servers && typeof servers === 'object') {
          analyzeMcpServers(servers, { tool: 'copilot', scope: 'repo', repo: repoName, sourcePath: vscodeMcpPath, baseDir: p, homeDir: opts.homeDir }, opts);
          copCfg.mcp_servers = Object.keys(servers).sort();
        }
      }
      repo.copilot_config = copCfg;
    }

    // Cline / Roo Code repo configs
    const clineRulesPath = path.join(p, '.clinerules');
    const rooRulesFile = path.join(p, '.roorules');
    const rooDir = path.join(p, '.roo');
    if (fs.existsSync(clineRulesPath) || isFileOrSymlinkFile(rooRulesFile) || isDirOrSymlinkDir(rooDir)) {
      const crCfg = { rules: [], mcp_servers: [] };
      if (isFileOrSymlinkFile(clineRulesPath)) {
        const c = tryRead(clineRulesPath) || '';
        recordInstructionFile(opts, buildInstructionFile({ kind: '.clinerules', scope: 'repo', tool: 'cline', repo: repoName, filePath: clineRulesPath, baseDir: p, content: c }), repo.instruction_files);
        crCfg.rules.push('.clinerules');
      } else if (isDirOrSymlinkDir(clineRulesPath)) {
        for (const f of boundedRglob(clineRulesPath, /\.md$/i, { maxDepth: 2 })) {
          const c = tryRead(f) || '';
          recordInstructionFile(opts, buildInstructionFile({ kind: 'clinerules', scope: 'repo', tool: 'cline', repo: repoName, filePath: f, baseDir: p, content: c }), repo.instruction_files);
          crCfg.rules.push(path.basename(f));
        }
      }
      if (isFileOrSymlinkFile(rooRulesFile)) {
        const c = tryRead(rooRulesFile) || '';
        recordInstructionFile(opts, buildInstructionFile({ kind: '.roorules', scope: 'repo', tool: 'roo', repo: repoName, filePath: rooRulesFile, baseDir: p, content: c }), repo.instruction_files);
        crCfg.rules.push('.roorules');
      }
      if (isDirOrSymlinkDir(rooDir)) {
        for (const f of boundedRglob(path.join(rooDir, 'rules'), /\.md$/i, { maxDepth: 2 })) {
          const c = tryRead(f) || '';
          recordInstructionFile(opts, buildInstructionFile({ kind: 'roo_rule', scope: 'repo', tool: 'roo', repo: repoName, filePath: f, baseDir: p, content: c }), repo.instruction_files);
          crCfg.rules.push(path.basename(f));
        }
        const rooMcpPath = path.join(rooDir, 'mcp.json');
        const rooMcp = tryReadJSONC(rooMcpPath);
        if (rooMcp?.mcpServers && typeof rooMcp.mcpServers === 'object') {
          analyzeMcpServers(rooMcp.mcpServers, { tool: 'roo', scope: 'repo', repo: repoName, sourcePath: rooMcpPath, baseDir: p, homeDir: opts.homeDir }, opts);
          crCfg.mcp_servers = Object.keys(rooMcp.mcpServers).sort();
        }
      }
      repo.cline_config = crCfg;
    }

    // Windsurf repo configs
    const wsRulesFile = path.join(p, '.windsurfrules');
    const wsDir = path.join(p, '.windsurf');
    if (isFileOrSymlinkFile(wsRulesFile) || isDirOrSymlinkDir(wsDir)) {
      const wsCfg = { rules: [], workflows: [] };
      if (isFileOrSymlinkFile(wsRulesFile)) {
        const c = tryRead(wsRulesFile) || '';
        recordInstructionFile(opts, buildInstructionFile({ kind: '.windsurfrules', scope: 'repo', tool: 'windsurf', repo: repoName, filePath: wsRulesFile, baseDir: p, content: c }), repo.instruction_files);
        wsCfg.rules.push('.windsurfrules');
      }
      if (isDirOrSymlinkDir(wsDir)) {
        for (const f of boundedRglob(path.join(wsDir, 'rules'), /\.md$/i, { maxDepth: 2 })) {
          const c = tryRead(f) || '';
          recordInstructionFile(opts, buildInstructionFile({ kind: 'windsurf_rule', scope: 'repo', tool: 'windsurf', repo: repoName, filePath: f, baseDir: p, content: c }), repo.instruction_files);
          wsCfg.rules.push(path.basename(f));
        }
        wsCfg.workflows = boundedRglob(path.join(wsDir, 'workflows'), /\.md$/i, { maxDepth: 2 }).map(f => path.basename(f)).sort();
      }
      repo.windsurf_config = wsCfg;
    }

    // JetBrains Junie repo config
    const junieDir = path.join(p, '.junie');
    if (isDirOrSymlinkDir(junieDir)) {
      const jCfg = { has_guidelines: false, mcp_servers: [] };
      const jGuidePath = path.join(junieDir, 'guidelines.md');
      const jGuide = tryRead(jGuidePath);
      if (jGuide) {
        recordInstructionFile(opts, buildInstructionFile({ kind: 'junie_guidelines', scope: 'repo', tool: 'jetbrains', repo: repoName, filePath: jGuidePath, baseDir: p, content: jGuide }), repo.instruction_files);
        jCfg.has_guidelines = true;
      }
      const jMcpPath = path.join(junieDir, 'mcp', 'mcp.json');
      const jMcp = tryReadJSONC(jMcpPath);
      if (jMcp?.mcpServers && typeof jMcp.mcpServers === 'object') {
        analyzeMcpServers(jMcp.mcpServers, { tool: 'jetbrains', scope: 'repo', repo: repoName, sourcePath: jMcpPath, baseDir: p, homeDir: opts.homeDir }, opts);
        jCfg.mcp_servers = Object.keys(jMcp.mcpServers).sort();
      }
      repo.junie_config = jCfg;
    }

    results.push(repo);
  }
  return results;
}

// ─── Memory Tier Scanner ─────────────────────────────────────────────

function scanMemoryTiers(gdir, opts = {}) {
  const result = {
    global: null,
    private_projects: [],
    extension_context: { detected: false },
    autoMemory: { enabled: null },
    summary: { tiers_in_use: 0, total_memory_words: 0, total_memory_files: 0 },
  };

  // Tier 1: Global personal (~/.gemini/GEMINI.md)
  const globalMd = tryRead(path.join(gdir, 'GEMINI.md'));
  if (globalMd) {
    const bullets = (globalMd.match(/^- .+$/gm) || []).length;
    const wc = wordCount(globalMd);
    result.global = { found: true, word_count: wc, sections: mdSections(globalMd), bullet_count: bullets, content: globalMd };
    result.summary.tiers_in_use++;
    result.summary.total_memory_words += wc;
    result.summary.total_memory_files++;
  } else {
    result.global = { found: false };
  }

  // Tier 2: Private project memory (~/.gemini/tmp/<hash>/memory/)
  const tmpDir = path.join(gdir, 'tmp');
  for (const pent of dirEntries(tmpDir)) {
    const pdir = path.join(tmpDir, pent.name);
    if (!isDirOrSymlinkDir(pdir, pent) || pent.name.startsWith('.')) continue;
    const memDir = path.join(pdir, 'memory');
    if (!isDirOrSymlinkDir(memDir)) continue;

    const projectRootTxt = tryRead(path.join(pdir, '.project_root'));
    const resolvedProjectName = projectRootTxt ? path.basename(projectRootTxt.trim()) : null;

    const memMdPath = path.join(memDir, 'MEMORY.md');
    const memMd = tryRead(memMdPath);
    const siblings = dirEntries(memDir)
      .filter(e => e.name.endsWith('.md') && e.name !== 'MEMORY.md' && isFileOrSymlinkFile(path.join(memDir, e.name), e))
      .map(e => e.name)
      .sort();
    const proj = {
      project_hash: pent.name,
      ...(resolvedProjectName ? { project_name: resolvedProjectName } : {}),
      memory_md: { found: false },
      sibling_files: siblings,
      total_files: siblings.length + (memMd ? 1 : 0),
    };
    if (memMd) {
      const wc = wordCount(memMd);
      const bullets = (memMd.match(/^- .+$/gm) || []).length;
      proj.memory_md = { found: true, word_count: wc, bullet_count: bullets, content: memMd };
      result.summary.total_memory_words += wc;
      const info = buildInstructionFile({
        kind: 'MEMORY.md',
        scope: 'private_memory',
        tool: 'gemini',
        repo: resolvedProjectName || pent.name,
        filePath: memMdPath,
        baseDir: gdir,
        content: memMd,
      });
      recordInstructionFile(opts, info);
    }
    for (const sf of siblings) {
      const c = tryRead(path.join(memDir, sf));
      if (c) result.summary.total_memory_words += wordCount(c);
    }
    result.summary.total_memory_files += proj.total_files;
    result.private_projects.push(proj);
  }
  if (result.private_projects.some(p => p.memory_md.found || p.sibling_files.length)) {
    result.summary.tiers_in_use++;
  }

  // Tier 3: Extension context (supports symlinked extensions!)
  const extDir = path.join(gdir, 'extensions');
  for (const ent of dirEntries(extDir)) {
    const extPath = path.join(extDir, ent.name);
    if (isDirOrSymlinkDir(extPath, ent) && fs.existsSync(path.join(extPath, 'context'))) {
      result.extension_context.detected = true;
      result.summary.tiers_in_use++;
      break;
    }
  }

  // autoMemory flag from settings
  const settings = tryReadJSONC(path.join(gdir, 'settings.json'));
  if (settings && typeof settings === 'object') {
    result.autoMemory.enabled = settings.autoMemory !== undefined ? !!settings.autoMemory : null;
  }

  return result;
}

// ─── Skill Extraction State Scanner ──────────────────────────────────

function scanSkillExtraction(gdir) {
  const autoCreatedSet = new Set();
  const result = {
    found: false,
    total_runs: 0,
    last_run: null,
    skills_created: [],
    sessions_processed: 0,
    inbox: { skills: [], patches: [] },
    stale_lock: false,
    stale_lock_paths: [],
    auto_created_names: [],
  };

  const tmpDir = path.join(gdir, 'tmp');
  for (const pent of dirEntries(tmpDir)) {
    const pdir = path.join(tmpDir, pent.name);
    if (!isDirOrSymlinkDir(pdir, pent) || pent.name.startsWith('.')) continue;
    const memDir = path.join(pdir, 'memory');
    if (!isDirOrSymlinkDir(memDir)) continue;

    const statePath = path.join(memDir, '.extraction-state.json');
    const state = tryReadJSON(statePath);
    if (state) {
      result.found = true;
      const history = state.runHistory || [];
      result.total_runs += history.length;
      for (const run of history) {
        if (run.timestamp && (!result.last_run || run.timestamp > result.last_run)) {
          result.last_run = run.timestamp;
        }
        result.sessions_processed += run.sessionsProcessed || 0;
        for (const sk of (run.skillsCreated || [])) {
          if (!result.skills_created.includes(sk)) result.skills_created.push(sk);
          autoCreatedSet.add(sk);
        }
      }
    }

    const inboxDir = path.join(memDir, 'skills');
    for (const ent of dirEntries(inboxDir)) {
      const full = path.join(inboxDir, ent.name);
      if (isDirOrSymlinkDir(full, ent)) {
        const smPath = path.join(full, 'SKILL.md');
        if (isFileOrSymlinkFile(smPath)) {
          result.inbox.skills.push({ name: ent.name, path: smPath });
        }
      } else if (isFileOrSymlinkFile(full, ent) && (ent.name.endsWith('.patch') || ent.name.endsWith('.diff'))) {
        result.inbox.patches.push({ target: ent.name.replace(/\.(patch|diff)$/, ''), path: full });
      }
    }

    const lockPath = path.join(memDir, '.extraction.lock');
    if (fs.existsSync(lockPath)) {
      try {
        const lockStat = fs.statSync(lockPath);
        const ageMs = Date.now() - lockStat.mtimeMs;
        if (ageMs > 30 * 60 * 1000) {
          result.stale_lock = true;
          result.stale_lock_paths.push(lockPath);
        }
      } catch {}
    }
  }

  result.auto_created_names = [...autoCreatedSet].sort();
  return result;
}

// ─── Admin Policy Scanner ────────────────────────────────────────────

function scanAdminPolicies() {
  const result = { found: false, files: [], rule_count: 0, skipped_reason: null };
  const systemDirs = [
    '/Library/Application Support/GeminiCli/policies',
    '/etc/gemini-cli/policies',
    path.join(process.env.ProgramData || 'C:\\ProgramData', 'gemini-cli', 'policies'),
  ];
  let hadPermError = false;
  for (const dir of systemDirs) {
    try {
      if (!fs.existsSync(dir)) continue;
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        if (ent.name.endsWith('.toml') && isFileOrSymlinkFile(full, ent)) {
          result.found = true;
          result.files.push(ent.name);
          const content = tryRead(full) || '';
          const rules = parsePolicyToml(content);
          result.rule_count += rules.filter(r => r._table === 'rule' || (typeof r._table === 'string' && r._table.endsWith('.rule'))).length;
        }
      }
    } catch (err) {
      if (err && (err.code === 'EACCES' || err.code === 'EPERM')) hadPermError = true;
    }
  }
  if (!result.found && hadPermError) {
    result.skipped_reason = 'System policy directories require elevated permissions (try sudo).';
  }
  return result;
}

module.exports = {
  scanSettings,
  scanCommands,
  scanGeminiMd,
  scanSkills,
  scanAgents,
  scanExtensions,
  scanPolicies,
  scanClaude,
  scanConversations,
  scanProjectGeminiMds,
  scanRepos,
  scanAntigravity,
  scanAntigravityFlavor,
  scanJetski,
  scanAgentsHub,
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
  parseSkillsDir,
  scanMemoryTiers,
  scanSkillExtraction,
  scanAdminPolicies,
  analyzeMcpServers,
  detectDuplicateMcps,
  // Utilities exposed for testing
  isDirOrSymlinkDir,
  stripJsonc,
  stripMarkdownCode,
  extractBrokenRefs,
  expandHome,
  extractCommandVerb,
  computeSlidingChainPatterns,
};
