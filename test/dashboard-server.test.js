'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');

const {
  startDashboard,
  safeJsonForScript,
  isAllowedHost,
  MAX_BODY_BYTES,
} = require('../lib/dashboard/server');

function makeManifest(overrides = {}) {
  return {
    scanner_version: '4.0.0',
    scan_timestamp: '2026-05-04T12:00:00Z',
    sophistication_score: { score: 78, max: 100, percentage: 78, version: '4.0' },
    advisory: {
      maturity: { label: 'Advanced', emoji: '🔵' },
      summary: { critical: 0, warnings: 3, info: 5, total: 8 },
      recommendations: [
        { rule_id: 'GCS-MCP-001', category: 'mcp_governance', severity: 'warning', title: 'No allowlist' },
      ],
    },
    settings: {
      found: true,
      mcp_servers: { github: {} },
      security_flags: { yolo_mode: false },
    },
    skills: [{ name: 'deploy', source: 'global', origin: 'user-created' }],
    policies: { parsed_rules: [{ decision: 'deny', commandPrefix: 'rm -rf', modes: ['yolo'] }] },
    ...overrides,
  };
}

function rawHttpRequest(port, reqPath, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

describe('Dashboard Server Security & HTTP Routes', () => {
  let tmpDir;
  let outsideDir;
  let handle;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-srv-'));
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-outside-'));

    // Normal manifest
    fs.writeFileSync(path.join(tmpDir, 'alice-2026-05-04.json'), JSON.stringify(makeManifest()));

    // Adversarial XSS + $& replacement payload manifest
    fs.writeFileSync(path.join(tmpDir, 'xss-2026-05-04.json'), JSON.stringify(makeManifest({
      report_id: 'xss-test-1',
      skills: [{
        name: "foo</script><script>alert('xss')</script>$&",
        source: '<img src=x onerror=alert(1)>',
        origin: 'user-created',
      }],
      advisory: {
        maturity: { label: '<b>Advanced</b>', emoji: '🔵' },
        summary: { critical: 1, warnings: 2, info: 0 },
      },
    })));

    // Prototype pollution manifest
    fs.writeFileSync(path.join(tmpDir, 'constructor.json'), JSON.stringify(makeManifest({
      report_id: 'proto-ctor-1',
    })));

    // Non-manifest sensitive JSON in same directory
    fs.writeFileSync(path.join(tmpDir, 'secrets.json'), JSON.stringify({ api_key: 'super-secret' }));

    // Outside file + symlink pointing outside sourceDir
    const outsideFile = path.join(outsideDir, 'escape.json');
    fs.writeFileSync(outsideFile, JSON.stringify(makeManifest({ report_id: 'outside-1' })));
    fs.symlinkSync(outsideFile, path.join(tmpDir, 'symlink-escape.json'));

    handle = startDashboard({
      sourceDir: tmpDir,
      port: 0,
      host: '127.0.0.1',
      noOpen: true,
      silent: true,
      throwOnError: true,
    });
    await handle.ready;
  });

  afterEach(async () => {
    if (handle) await handle.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  it('binds exclusively to 127.0.0.1 on an ephemeral port', () => {
    const addr = handle.server.address();
    assert.equal(addr.address, '127.0.0.1');
    assert.ok(addr.port > 0);
    assert.equal(handle.port, addr.port);
    assert.equal(handle.url, `http://127.0.0.1:${addr.port}`);
  });

  it('serves GET / with strict nonce CSP, security headers, no wildcard CORS, and safe SSR JSON', async () => {
    const res = await rawHttpRequest(handle.port, '/');
    assert.equal(res.status, 200);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['x-frame-options'], 'DENY');
    assert.equal(res.headers['referrer-policy'], 'no-referrer');
    assert.equal(res.headers['cache-control'], 'no-store');

    const csp = res.headers['content-security-policy'];
    assert.ok(csp, 'CSP header must be present');
    assert.ok(csp.includes("default-src 'none'"));
    assert.ok(csp.includes("frame-ancestors 'none'"));
    assert.ok(!csp.includes('unsafe-inline'), 'CSP must not allow unsafe-inline');
    assert.ok(!csp.includes('unsafe-eval'), 'CSP must not allow unsafe-eval');

    const nonceMatch = csp.match(/script-src 'nonce-([^']+)'/);
    assert.ok(nonceMatch, 'CSP must include script nonce');
    assert.ok(res.body.includes(`<script nonce="${nonceMatch[1]}">`));
    assert.ok(res.body.includes(`<style nonce="${nonceMatch[1]}">`));

    // Verify </script> breakout is escaped and $& did not re-inject marker
    assert.ok(!res.body.includes("foo</script><script>alert('xss')</script>"));
    assert.ok(res.body.includes('\\u003c/script\\u003e\\u003cscript\\u003e'));
    assert.ok(!res.body.includes('/*__TEAM_DATA__*/'), '$& must not re-inject placeholder');
  });

  it('blocks DNS rebinding via disallowed Host headers', async () => {
    const res = await rawHttpRequest(handle.port, '/api/state', {
      headers: { host: 'evil.attacker.example:3847' },
    });
    assert.equal(res.status, 403);
    assert.equal(isAllowedHost('evil.example', '127.0.0.1'), false);
    assert.equal(isAllowedHost('127.0.0.1:3847', '127.0.0.1'), true);
    assert.equal(isAllowedHost('localhost:3847', '127.0.0.1'), true);
    assert.equal(isAllowedHost('myhost.c.googlers.com:3847', '127.0.0.1'), true);
  });

  it('rejects disallowed HTTP methods (PUT, DELETE, OPTIONS) with 405', async () => {
    for (const method of ['PUT', 'DELETE', 'OPTIONS']) {
      const res = await rawHttpRequest(handle.port, '/api/state', { method });
      assert.equal(res.status, 405, `${method} should return 405`);
      assert.equal(res.headers.allow, 'GET, POST');
    }
  });

  it('blocks cross-origin POST requests (CSRF protection)', async () => {
    const res = await rawHttpRequest(handle.port, '/api/sync', {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(res.status, 403);

    const resFetchSite = await rawHttpRequest(handle.port, '/api/sync', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    assert.equal(resFetchSite.status, 403);
  });

  it('serves GET /api/state and POST /api/sync with aggregated v2 data', async () => {
    const stateRes = await rawHttpRequest(handle.port, '/api/state');
    assert.equal(stateRes.status, 200);
    const data = JSON.parse(stateRes.body);
    assert.equal(data.dashboard.coverage.total_reporters, 3); // alice, xss, constructor
    assert.ok(Array.isArray(data.dashboard.trends));
    assert.ok(data.dashboard.adoption_matrix);
    assert.ok(data.dashboard.security_hygiene);

    // Add a new manifest and sync
    fs.writeFileSync(path.join(tmpDir, 'bob-2026-05-05.json'), JSON.stringify(makeManifest({ report_id: 'bob-1' })));
    const syncRes = await rawHttpRequest(handle.port, '/api/sync', {
      method: 'POST',
      headers: { origin: `http://127.0.0.1:${handle.port}` },
    });
    assert.equal(syncRes.status, 200);
    const synced = JSON.parse(syncRes.body);
    assert.equal(synced.synced, true);
    assert.equal(synced.dashboard.coverage.total_reporters, 4);
  });

  it('hardens /api/manifest/:file against traversal, symlinks, team-state.json, non-manifests, and bad URI', async () => {
    // Valid manifest succeeds
    const ok = await rawHttpRequest(handle.port, '/api/manifest/alice-2026-05-04.json');
    assert.equal(ok.status, 200);
    assert.equal(JSON.parse(ok.body).scanner_version, '4.0.0');

    // Path traversal blocked
    const trav = await rawHttpRequest(handle.port, '/api/manifest/..%2F..%2Fetc%2Fpasswd');
    assert.equal(trav.status, 400);

    // Invalid percent-encoding returns 400 (not 500)
    const badUri = await rawHttpRequest(handle.port, '/api/manifest/%E0%A4%A.json');
    assert.equal(badUri.status, 400);

    // team-state.json blocked
    const teamState = await rawHttpRequest(handle.port, '/api/manifest/team-state.json');
    assert.equal(teamState.status, 400);

    // Non-manifest JSON blocked (no arbitrary file disclosure)
    const secret = await rawHttpRequest(handle.port, '/api/manifest/secrets.json');
    assert.equal(secret.status, 403);

    // Symlink pointing outside sourceDir blocked
    const symlink = await rawHttpRequest(handle.port, '/api/manifest/symlink-escape.json');
    assert.equal(symlink.status, 403);
  });

  it('handles POST /api/assemble and enforces 1 MB body cap', async () => {
    const ok = await rawHttpRequest(handle.port, '/api/assemble', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ skills: ['deploy'], mcp_servers: ['github'] }),
    });
    assert.equal(ok.status, 200);
    const parsed = JSON.parse(ok.body);
    assert.ok(parsed.toolkit.includes('deploy'));
    assert.ok(parsed.toolkit.includes('github'));

    // Malformed JSON -> 400
    const bad = await rawHttpRequest(handle.port, '/api/assemble', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{bad',
    });
    assert.equal(bad.status, 400);

    // Oversized body (> 1MB) -> 413
    const huge = JSON.stringify({ skills: ['a'.repeat(MAX_BODY_BYTES + 1024)] });
    const tooBig = await rawHttpRequest(handle.port, '/api/assemble', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: huge,
    });
    assert.equal(tooBig.status, 413);
  });

  it('verifies dashboard.html has zero innerHTML, zero inline onclick, zero inline style attrs, and zero external CDNs', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'lib', 'dashboard', 'dashboard.html'), 'utf8');
    assert.ok(!html.includes('innerHTML'), 'dashboard.html must not use innerHTML');
    assert.ok(!html.includes('outerHTML'), 'dashboard.html must not use outerHTML');
    assert.ok(!html.includes('insertAdjacentHTML'), 'dashboard.html must not use insertAdjacentHTML');
    assert.ok(!html.includes('document.write'), 'dashboard.html must not use document.write');
    assert.ok(!/onclick\s*=/i.test(html), 'dashboard.html must not have inline onclick attributes');
    assert.ok(!/oninput\s*=/i.test(html), 'dashboard.html must not have inline oninput attributes');
    assert.ok(!/style\s*=\s*"/i.test(html), 'dashboard.html must not have inline style="" attributes');
    assert.ok(!html.includes('fonts.googleapis.com'), 'dashboard.html must not load external font CDNs');
    assert.ok(!html.includes('alert('), 'dashboard.html must not call native alert()');
  });

  it('safeJsonForScript escapes <, >, &, U+2028, U+2029', () => {
    const out = safeJsonForScript({ s: '</script>&\u2028\u2029' });
    assert.ok(!out.includes('<'));
    assert.ok(!out.includes('>'));
    assert.ok(!out.includes('&'));
    assert.ok(out.includes('\\u003c/script\\u003e\\u0026\\u2028\\u2029'));
  });
});
