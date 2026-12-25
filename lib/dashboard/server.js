'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const {
  syncFromSource,
  createEmptyState,
  validateState,
  isValidManifest,
  aggregateTeam,
  assembleToolkit,
} = require('./aggregator');

const DASHBOARD_HTML = fs.readFileSync(path.join(__dirname, 'dashboard.html'), 'utf8');
const MAX_BODY_BYTES = 1024 * 1024; // 1 MB JSON body cap
const MAX_MANIFEST_BYTES = 20 * 1024 * 1024; // 20 MB cap for /api/manifest/:file
const ALLOWED_METHODS = new Set(['GET', 'POST']);

// ─── Security Helpers ────────────────────────────────────────────────

/**
 * Safely serialize JSON for inline <script> injection.
 * Escapes HTML/script-breaking characters and JS line separators so untrusted
 * manifest strings can never break out of <script> tags.
 */
function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Extract normalized hostname (lowercase, no port) from an HTTP Host header.
 */
function extractHostHeaderName(hostHeader) {
  if (typeof hostHeader !== 'string' || !hostHeader.trim()) return null;
  const raw = hostHeader.trim().toLowerCase();
  if (raw.startsWith('[')) {
    // IPv6 literal: [::1] or [::1]:3847
    const end = raw.indexOf(']');
    if (end === -1) return null;
    return raw.slice(0, end + 1);
  }
  const colonIdx = raw.lastIndexOf(':');
  if (colonIdx > -1) {
    const portPart = raw.slice(colonIdx + 1);
    if (!/^\d+$/.test(portPart)) return null;
    return raw.slice(0, colonIdx);
  }
  return raw;
}

/**
 * Validate Host header to block DNS rebinding attacks.
 * Allows localhost, 127.0.0.1, [::1], explicit bind host, and *.googlers.com (Cloudtop SSO proxy).
 */
function isAllowedHost(hostHeader, bindHost) {
  const host = extractHostHeaderName(hostHeader);
  if (!host) return false;
  if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]') return true;
  if (bindHost) {
    const normBind = bindHost.toLowerCase();
    if (host === normBind || host === `[${normBind}]`) return true;
  }
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.googlers\.com$/.test(host)) return true;
  return false;
}

/**
 * Validate Origin and Sec-Fetch-Site headers on mutating POST endpoints to block CSRF.
 */
function isSameOriginPost(req) {
  const fetchSite = req.headers['sec-fetch-site'];
  if (typeof fetchSite === 'string' && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return false;
  }
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin.trim() !== '') {
    try {
      const originUrl = new URL(origin);
      const reqHost = extractHostHeaderName(req.headers.host);
      const originHost = originUrl.hostname.toLowerCase();
      if (!reqHost) return false;
      const strippedReq = reqHost.replace(/^\[|\]$/g, '');
      if (originHost !== strippedReq) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function applySecurityHeaders(res, cspHeader) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cache-Control', 'no-store');
  if (cspHeader) {
    res.setHeader('Content-Security-Policy', cspHeader);
  }
}

// ─── File & State Helpers ────────────────────────────────────────────

function hasManifests(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  try {
    const files = fs.readdirSync(dir)
      .filter(f => f.endsWith('.json') && f !== 'team-state.json' && !f.startsWith('.'));
    for (const f of files) {
      try {
        const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        if (isValidManifest(d)) return true;
      } catch { /* skip */ }
    }
  } catch { /* skip */ }
  return false;
}

function discoverSource() {
  const candidates = [
    process.cwd(),
    path.join(process.cwd(), 'scan-results'),
    path.join(process.cwd(), 'reports'),
    path.join(process.env.HOME || '', 'scan-results'),
  ];
  for (const dir of candidates) {
    if (hasManifests(dir)) return dir;
  }
  return null;
}

function loadStateSafe(statePath, absSource) {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return validateState(parsed, absSource);
  } catch {
    return createEmptyState(absSource);
  }
}

function writeStateAtomic(statePath, state) {
  const tmpPath = `${statePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmpPath, statePath);
    return true;
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore cleanup errors */ }
    return false;
  }
}

function openBrowserSafe(url) {
  // Strictly validate URL before passing to OS opener (never use shell exec)
  if (!/^http:\/\/[a-zA-Z0-9.:\[\]-]+$/.test(url)) return;
  const noop = () => {};
  try {
    if (process.platform === 'darwin') {
      execFile('open', [url], noop);
    } else if (process.platform === 'win32') {
      execFile('cmd.exe', ['/c', 'start', '', url], noop);
    } else {
      execFile('xdg-open', [url], noop);
    }
  } catch { /* ignore headless environments */ }
}

// ─── Dashboard Server ────────────────────────────────────────────────

/**
 * Start the Team Scanner Dashboard HTTP server.
 * Supports both legacy signature: startDashboard(sourceDir, port)
 * and options object: startDashboard({ sourceDir, port, host, noOpen, silent })
 *
 * TODO(security): Local single-user CLI analytics dashboard bound to 127.0.0.1
 * by default; multi-tenant authentication & TLS should be layered via reverse
 * proxy (e.g., Corp SSO / IAP) if exposed beyond loopback.
 */
function startDashboard(sourceDirOrOpts, portArg = 3847) {
  let opts;
  if (sourceDirOrOpts && typeof sourceDirOrOpts === 'object') {
    opts = sourceDirOrOpts;
  } else {
    opts = { sourceDir: sourceDirOrOpts, port: portArg };
  }

  const host = typeof opts.host === 'string' && opts.host.trim() ? opts.host.trim() : '127.0.0.1';
  const rawPort = opts.port !== undefined && opts.port !== null ? Number(opts.port) : 3847;
  if (!Number.isInteger(rawPort) || rawPort < 0 || rawPort > 65535) {
    throw new RangeError(`Invalid port: ${opts.port} (expected integer 0-65535)`);
  }
  const port = rawPort;
  const noOpen = Boolean(opts.noOpen) || Boolean(process.env.CI) || process.env.NODE_ENV === 'test';
  const silent = Boolean(opts.silent);

  const absSource = opts.sourceDir ? path.resolve(opts.sourceDir) : discoverSource();

  if (!absSource || !fs.existsSync(absSource)) {
    const msg = `
  🏢 Team Scanner Dashboard

  No report folder found. Looked in:
    • ./                  (current directory)
    • ./scan-results/
    • ./reports/
    • ~/scan-results/

  Usage:
    npx gemini-cli-scanner dashboard --source ./path/to/reports/ [--port 3847] [--host 127.0.0.1] [--no-open]

  Drop gemini-env-manifest.json files into a folder and point --source at it.
`;
    if (opts.throwOnMissing) {
      throw new Error('No report folder found');
    }
    if (!silent) console.log(msg);
    process.exit(1);
  }

  const realSourceDir = fs.realpathSync(absSource);
  if (!silent) console.log(`\n  📂 Using source: ${realSourceDir}`);

  const statePath = path.join(realSourceDir, 'team-state.json');

  let state = loadStateSafe(statePath, realSourceDir);
  state = syncFromSource(realSourceDir, state);
  writeStateAtomic(statePath, state);

  const newCount = state.sync_stats?.new_reports || 0;
  const totalReporters = Object.keys(state.reporters).length;
  if (!silent) {
    console.log(`\n  📊 Synced: ${newCount} new report(s), ${totalReporters} reporter(s) total`);
  }

  const server = http.createServer((req, res) => {
    applySecurityHeaders(res);

    // Validate Host header (blocks DNS rebinding)
    if (!isAllowedHost(req.headers.host, host)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden host' }));
      return;
    }

    // Strict HTTP method allow-list (GET, POST only; no wildcard CORS)
    if (!ALLOWED_METHODS.has(req.method)) {
      res.setHeader('Allow', 'GET, POST');
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return;
    }

    // CSRF origin verification on POST endpoints
    if (req.method === 'POST' && !isSameOriginPost(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Cross-origin request blocked' }));
      return;
    }

    let url;
    try {
      url = new URL(req.url, `http://${host}`);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Bad request URL' }));
      return;
    }

    try {
      if (url.pathname === '/' && req.method === 'GET') {
        serveDashboard(res, state);
      } else if (url.pathname === '/api/state' && req.method === 'GET') {
        serveJson(res, { state, dashboard: aggregateTeam(state) });
      } else if (url.pathname === '/api/sync' && req.method === 'POST') {
        state = syncFromSource(realSourceDir, state);
        writeStateAtomic(statePath, state);
        serveJson(res, { state, dashboard: aggregateTeam(state), synced: true });
      } else if (url.pathname.startsWith('/api/manifest/') && req.method === 'GET') {
        const rawSegment = url.pathname.slice('/api/manifest/'.length);
        let filename;
        try {
          filename = decodeURIComponent(rawSegment);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid filename encoding' }));
          return;
        }
        serveManifest(res, realSourceDir, filename);
      } else if (url.pathname === '/api/assemble' && req.method === 'POST') {
        handleAssemble(req, res, state);
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
      }
    } catch {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Internal server error' }));
    }
  });

  const handle = {
    server,
    get port() {
      const addr = server.address();
      return (addr && typeof addr === 'object') ? addr.port : port;
    },
    get url() {
      const displayHost = host.includes(':') ? `[${host}]` : host;
      return `http://${displayHost}:${handle.port}`;
    },
    close() {
      return new Promise((resolve, reject) => {
        if (!server.listening) return resolve();
        server.close(err => (err ? reject(err) : resolve()));
      });
    },
  };

  handle.ready = new Promise((resolve, reject) => {
    server.once('error', (err) => {
      if (!silent) {
        if (err.code === 'EADDRINUSE') {
          console.error(`\n  ✖ Port ${port} is already in use. Try: --port ${port + 1}\n`);
        } else {
          console.error(`\n  ✖ Dashboard server error: ${err.message}\n`);
        }
      }
      reject(err);
    });

    server.listen(port, host, () => {
      const boundUrl = handle.url;
      if (!silent) {
        console.log(`  🏢 Team Dashboard: ${boundUrl}\n`);
      }
      if (!noOpen) {
        openBrowserSafe(boundUrl);
      }
      resolve(handle);
    });
  });

  // Prevent unhandled rejection if caller doesn't await handle.ready (e.g. CLI)
  if (!opts.throwOnError) {
    handle.ready.catch(() => {});
  }

  return handle;
}

// ─── Route Handlers ──────────────────────────────────────────────────

function serveDashboard(res, state) {
  const dashboard = aggregateTeam(state);
  const nonce = crypto.randomBytes(16).toString('base64');
  const safeJson = safeJsonForScript({ state, dashboard });

  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "img-src 'self' data:",
    "connect-src 'self'",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');

  applySecurityHeaders(res, csp);

  // Use function replacers so $&, $', $$ in JSON never trigger String.replace patterns
  const html = DASHBOARD_HTML
    .replaceAll('__CSP_NONCE__', () => nonce)
    .replace('/*__TEAM_DATA__*/', () => `window.__TEAM_DATA__ = ${safeJson};`);

  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
  });
  res.end(html);
}

function serveJson(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function serveManifest(res, realSourceDir, filename) {
  // Reject traversal, path separators, null bytes, dotfiles, non-JSON, and team-state.json
  if (
    typeof filename !== 'string' ||
    !filename ||
    filename.includes('/') ||
    filename.includes('\\') ||
    filename.includes('\0') ||
    filename.includes('..') ||
    filename.startsWith('.') ||
    filename === 'team-state.json' ||
    !filename.endsWith('.json') ||
    path.basename(filename) !== filename
  ) {
    serveJson(res, { error: 'Invalid manifest filename' }, 400);
    return;
  }

  const candidatePath = path.join(realSourceDir, filename);

  let realTarget;
  try {
    realTarget = fs.realpathSync(candidatePath);
  } catch {
    serveJson(res, { error: 'Manifest not found' }, 404);
    return;
  }

  // Enforce strict directory boundary with trailing separator (blocks /dir-evil prefix bypass & symlinks)
  const boundary = realSourceDir.endsWith(path.sep) ? realSourceDir : realSourceDir + path.sep;
  if (!realTarget.startsWith(boundary)) {
    serveJson(res, { error: 'Access denied' }, 403);
    return;
  }

  let stat;
  try {
    stat = fs.statSync(realTarget);
  } catch {
    serveJson(res, { error: 'Manifest not found' }, 404);
    return;
  }

  if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) {
    serveJson(res, { error: 'Invalid manifest file' }, 400);
    return;
  }

  try {
    const manifest = JSON.parse(fs.readFileSync(realTarget, 'utf8'));
    if (!isValidManifest(manifest)) {
      serveJson(res, { error: 'Not a valid scanner manifest' }, 403);
      return;
    }
    serveJson(res, manifest);
  } catch {
    serveJson(res, { error: 'Failed to parse manifest' }, 400);
  }
}

function handleAssemble(req, res, state) {
  const chunks = [];
  let totalBytes = 0;
  let aborted = false;

  req.on('error', () => {
    aborted = true;
    if (!res.headersSent) {
      serveJson(res, { error: 'Request error' }, 400);
    }
  });

  req.on('data', (chunk) => {
    if (aborted) return;
    totalBytes += chunk.length;
    if (totalBytes > MAX_BODY_BYTES) {
      aborted = true;
      serveJson(res, { error: 'Request body too large (max 1 MB)' }, 413);
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });

  req.on('end', () => {
    if (aborted) return;
    try {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const selections = JSON.parse(bodyStr);
      if (!selections || typeof selections !== 'object' || Array.isArray(selections)) {
        serveJson(res, { error: 'Invalid selection payload' }, 400);
        return;
      }
      const cleanSelections = {
        skills: Array.isArray(selections.skills)
          ? selections.skills.filter(s => typeof s === 'string')
          : [],
        mcp_servers: Array.isArray(selections.mcp_servers)
          ? selections.mcp_servers.filter(s => typeof s === 'string')
          : [],
      };
      const dashboard = aggregateTeam(state);
      const toolkit = assembleToolkit(
        cleanSelections,
        dashboard.standardization,
        dashboard.coverage.total_reporters
      );
      serveJson(res, { toolkit });
    } catch {
      serveJson(res, { error: 'Invalid JSON payload' }, 400);
    }
  });
}

module.exports = {
  startDashboard,
  safeJsonForScript,
  isAllowedHost,
  isSameOriginPost,
  extractHostHeaderName,
  MAX_BODY_BYTES,
};
