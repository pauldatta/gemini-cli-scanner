/** Standalone Zero-Dependency Secure HTML Reporter (v4.0).
 * Security guarantees:
 *  - Per-render cryptographic CSP nonce (NO 'unsafe-inline', NO 'unsafe-eval', NO external CDNs)
 *  - Strict HTML entity escaping on every dynamic string & attribute
 *  - Strict URL scheme validation (https/http only) on external links
 *  - Zero innerHTML / outerHTML / document.write / insertAdjacentHTML / inline onclick
 */
'use strict';

const crypto = require('node:crypto');
const { computeScore, listDetectedTools, getMcpInventory } = require('../scoring');

function escHtml(val) {
  if (val === null || val === undefined) return '';
  return String(val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeUrl(url) {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return null;
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function tierColor(label) {
  switch (label) {
    case 'Expert': return '#16a34a';
    case 'Advanced': return '#2563eb';
    case 'Intermediate': return '#d97706';
    default: return '#dc2626';
  }
}

function renderScoreGaugeSvg(pct, scoreVal, scoreMax, label) {
  const clamped = Math.max(0, Math.min(100, num(pct)));
  const r = 52;
  const circ = 2 * Math.PI * r;
  const dashOffset = (circ * (1 - clamped / 100)).toFixed(2);
  const color = tierColor(label);
  return `<svg class="gauge-svg" viewBox="0 0 140 140" width="140" height="140" role="img" aria-label="Maturity score ${num(scoreVal)} out of ${num(scoreMax)}">
  <circle cx="70" cy="70" r="${r}" fill="none" stroke="var(--track)" stroke-width="12" />
  <circle cx="70" cy="70" r="${r}" fill="none" stroke="${color}" stroke-width="12" stroke-linecap="round"
    stroke-dasharray="${circ.toFixed(2)}" stroke-dashoffset="${dashOffset}" transform="rotate(-90 70 70)" />
  <text x="70" y="68" text-anchor="middle" class="gauge-val">${num(scoreVal)}</text>
  <text x="70" y="88" text-anchor="middle" class="gauge-max">/ ${num(scoreMax)}</text>
</svg>`;
}

function renderDimensionBarsSvg(breakdown) {
  const entries = Object.entries(breakdown || {});
  if (!entries.length) return '';
  const rowH = 34;
  const height = entries.length * rowH + 12;
  const rows = entries.map(([key, d], i) => {
    const isObj = d && typeof d === 'object';
    const label = isObj ? (d.label || key) : key.replace(/_/g, ' ');
    const earned = num(isObj ? d.earned : d);
    const max = Math.max(1, num(isObj ? d.max : 20));
    const ratio = Math.max(0, Math.min(1, earned / max));
    const barW = Math.round(ratio * 260);
    const y = i * rowH + 8;
    const fill = ratio >= 0.8 ? '#16a34a' : ratio >= 0.5 ? '#2563eb' : '#d97706';
    return `<g transform="translate(0, ${y})">
    <text x="0" y="16" class="bar-label">${escHtml(label)}</text>
    <rect x="200" y="4" width="260" height="16" rx="4" fill="var(--track)" />
    <rect x="200" y="4" width="${barW}" height="16" rx="4" fill="${fill}" />
    <text x="472" y="16" class="bar-score">${earned}/${max}</text>
  </g>`;
  }).join('\n');

  return `<svg class="bars-svg" viewBox="0 0 530 ${height}" width="100%" role="img" aria-label="Score dimension breakdown">
${rows}
</svg>`;
}

/**
 * Generate a self-contained, strict-CSP HTML report string.
 * @param {object} manifest
 * @returns {string}
 */
function generateHtmlReport(manifest) {
  const m = manifest || {};
  const nonce = crypto.randomBytes(16).toString('base64');
  const score = m.sophistication_score || computeScore(m, m.advisory);
  const scoreVal = num(score.score ?? score.total ?? 0);
  const scoreMax = Math.max(1, num(score.max ?? 100));
  const scorePct = Math.round((scoreVal / scoreMax) * 100);
  const advisory = m.advisory || { recommendations: [], summary: { critical: 0, warnings: 0, info: 0, total: 0 }, maturity: {} };
  const mat = advisory.maturity || {};
  const tierLabel = mat.label || 'Getting Started';
  const critCount = num(advisory.summary?.critical);
  const warnCount = num(advisory.summary?.warnings ?? advisory.summary?.warning);
  const infoCount = num(advisory.summary?.info);
  const detectedTools = listDetectedTools(m);
  const mcpInv = getMcpInventory(m);
  const instFiles = Array.isArray(m.instruction_files) ? m.instruction_files : [];
  const startupTokens = instFiles
    .filter(f => f.scope === 'global' || f.scope === 'private_memory')
    .reduce((acc, f) => acc + num(f.est_tokens ?? Math.round(num(f.word_count) * 1.33)), 0);

  const csp = [
    "default-src 'none'",
    `style-src 'nonce-${nonce}'`,
    `script-src 'nonce-${nonce}'`,
    "img-src 'self' data:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');

  // Top Score-Lift Actions
  const liftRows = (score.top_lift_actions || []).map(a => `<tr>
    <td>${escHtml(a.title)}</td>
    <td><code>${escHtml(a.rule_id || '—')}</code></td>
    <td class="num">+${num(a.potential_points)} pts</td>
  </tr>`).join('\n');

  // Findings Cards
  const findingItems = (advisory.recommendations || []).map(r => {
    const sev = r.severity === 'critical' || r.severity === 'warning' ? r.severity : 'info';
    const docHref = safeUrl(r.doc_url || r.reference);
    const searchIndex = `${r.rule_id || ''} ${r.category || ''} ${r.title || ''} ${r.detail || ''} ${r.target_path || ''}`.toLowerCase();
    return `<article class="finding sev-${sev}" data-severity="${sev}" data-search="${escHtml(searchIndex)}">
      <header class="finding-head">
        <span class="badge badge-${sev}">${escHtml(sev.toUpperCase())}</span>
        ${r.rule_id ? `<code class="rule-id">${escHtml(r.rule_id)}</code>` : ''}
        <strong class="finding-title">${escHtml(r.title)}</strong>
        ${num(r.impact_points) > 0 ? `<span class="lift-pill">+${num(r.impact_points)} pts</span>` : ''}
      </header>
      <p class="finding-detail">${escHtml(r.detail)}</p>
      <div class="finding-meta">
        ${r.target_path ? `<span><strong>Target:</strong> <code>${escHtml(r.target_path)}${r.line ? `:${num(r.line)}` : ''}</code></span>` : ''}
        ${r.remediation ? `<span><strong>Quick Fix:</strong> ${escHtml(r.remediation)}</span>` : ''}
        ${docHref ? `<a href="${escHtml(docHref)}" target="_blank" rel="noopener noreferrer">Docs ↗</a>` : ''}
      </div>
    </article>`;
  }).join('\n');

  // MCP Table
  const mcpRows = mcpInv.map(s => `<tr>
    <td><strong>${escHtml(s.name)}</strong></td>
    <td>${escHtml(s.tool || '')}</td>
    <td>${escHtml(s.scope === 'repo' && s.repo ? `repo:${s.repo}` : (s.scope || 'global'))}</td>
    <td><code>${escHtml(s.command || 'N/A')}</code></td>
    <td>${s.pinned === false ? '<span class="badge badge-warning">Unpinned</span>' : '<span class="badge badge-ok">Pinned</span>'}</td>
    <td>${s.path_valid === false ? '<span class="badge badge-warning">Broken</span>' : s.path_valid === true ? '<span class="badge badge-ok">OK</span>' : '—'}</td>
    <td>${s.has_hardcoded_secret ? '<span class="badge badge-critical">Secret!</span>' : '<span class="badge badge-ok">Clean</span>'}</td>
  </tr>`).join('\n');

  // Instruction Files Table
  const instRows = instFiles.map(f => {
    const estTok = num(f.est_tokens ?? Math.round(num(f.word_count) * 1.33));
    const flags = [];
    if (f.secret_hits?.length) flags.push(`${num(f.secret_hits.length)} secret(s)`);
    if (f.broken_refs?.length) flags.push(`${num(f.broken_refs.length)} broken ref(s)`);
    if (estTok > 2500) flags.push('bloated');
    return `<tr>
      <td><code>${escHtml(f.rel_path || f.kind || 'file')}</code></td>
      <td>${escHtml(f.scope || '')}</td>
      <td>${escHtml(f.tool || '')}</td>
      <td class="num">${num(f.word_count).toLocaleString()}</td>
      <td class="num">${estTok.toLocaleString()}</td>
      <td>${flags.length ? `<span class="badge badge-warning">${escHtml(flags.join(', '))}</span>` : '<span class="badge badge-ok">Clean</span>'}</td>
    </tr>`;
  }).join('\n');

  // Suggested Skills Cards
  const suggestedList = Array.isArray(m.suggested_skills) ? m.suggested_skills : [];
  const strongSuggestions = suggestedList.filter(s => s && s.evidence_strength !== 'weak');
  const suggestedCards = strongSuggestions.map(s => {
    const sourceLabel = s.source === 'deterministic'
      ? 'Offline deterministic'
      : (s.model_used ? `AI (${s.model_used})` : 'Suggested');
    const badgeClass = s.source === 'deterministic' ? 'badge-info' : 'badge-ok';
    return `<article class="suggestion-item">
      <header class="finding-head">
        <code class="rule-id">${escHtml(s.name || 'skill')}</code>
        <span class="badge ${badgeClass}">${escHtml(sourceLabel)}</span>
        ${s.install_path ? `<span class="muted"><code>${escHtml(s.install_path)}</code></span>` : ''}
      </header>
      ${s.description ? `<p class="finding-detail"><strong>Description:</strong> ${escHtml(s.description)}</p>` : ''}
      ${s.rationale ? `<p class="finding-detail muted"><strong>Rationale:</strong> ${escHtml(s.rationale)}</p>` : ''}
      ${s.skill_template ? `<details class="template-details"><summary>View SKILL.md template</summary><pre class="template-pre"><code>${escHtml(s.skill_template)}</code></pre></details>` : ''}
    </article>`;
  }).join('\n');

  // Diff Banner
  const diffSection = m.diff ? `<section class="card">
    <h2>Scan Diff (vs Baseline)</h2>
    <p class="muted">Baseline ${escHtml(m.diff.baseline_timestamp || 'unknown')} → Current ${escHtml(m.diff.current_timestamp || m.scan_timestamp || 'now')}</p>
    <div class="kpi-grid">
      <div class="kpi"><span class="kpi-label">Score Delta</span><span class="kpi-val">${num(m.diff.score_delta) > 0 ? '+' : ''}${num(m.diff.score_delta)}</span></div>
      <div class="kpi"><span class="kpi-label">Tier</span><span class="kpi-val">${escHtml(m.diff.tier_before || '?')} → ${escHtml(m.diff.tier_after || '?')}</span></div>
      <div class="kpi"><span class="kpi-label">Resolved</span><span class="kpi-val">${num(m.diff.findings_resolved?.length)}</span></div>
      <div class="kpi"><span class="kpi-label">New Findings</span><span class="kpi-val">${num(m.diff.findings_new?.length)}</span></div>
    </div>
  </section>` : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="${escHtml(csp)}" />
  <title>AI Coding Environment Scan Report</title>
  <style nonce="${escHtml(nonce)}">
    :root {
      --bg: #f8fafc; --surface: #ffffff; --text: #0f172a; --muted: #475569;
      --border: #e2e8f0; --track: #e2e8f0; --accent: #2563eb;
      --crit-bg: #fef2f2; --crit-fg: #b91c1c;
      --warn-bg: #fffbeb; --warn-fg: #b45309;
      --info-bg: #eff6ff; --info-fg: #1d4ed8;
      --ok-bg: #f0fdf4; --ok-fg: #15803d;
    }
    @media (prefers-color-scheme: dark) {
      :root:not([data-theme="light"]) {
        --bg: #0b1120; --surface: #111827; --text: #f1f5f9; --muted: #94a3b8;
        --border: #1f2937; --track: #1f2937; --accent: #60a5fa;
        --crit-bg: #3b1114; --crit-fg: #fca5a5;
        --warn-bg: #3b2608; --warn-fg: #fcd34d;
        --info-bg: #172554; --info-fg: #93c5fd;
        --ok-bg: #052e16; --ok-fg: #86efac;
      }
    }
    :root[data-theme="dark"] {
      --bg: #0b1120; --surface: #111827; --text: #f1f5f9; --muted: #94a3b8;
      --border: #1f2937; --track: #1f2937; --accent: #60a5fa;
      --crit-bg: #3b1114; --crit-fg: #fca5a5;
      --warn-bg: #3b2608; --warn-fg: #fcd34d;
      --info-bg: #172554; --info-fg: #93c5fd;
      --ok-bg: #052e16; --ok-fg: #86efac;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg); color: var(--text); line-height: 1.55;
    }
    .wrap { max-width: 1040px; margin: 0 auto; padding: 28px 20px 64px; }
    .topbar { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap; margin-bottom: 24px; }
    h1 { margin: 0 0 4px; font-size: 1.75rem; letter-spacing: -0.02em; }
    h2 { margin: 0 0 12px; font-size: 1.15rem; }
    .muted { color: var(--muted); font-size: 0.9rem; margin: 0; }
    .btn {
      background: var(--surface); color: var(--text); border: 1px solid var(--border);
      padding: 6px 12px; border-radius: 6px; cursor: pointer; font-size: 0.85rem;
    }
    .btn[aria-pressed="true"] { background: var(--accent); color: #fff; border-color: var(--accent); }
    .card {
      background: var(--surface); border: 1px solid var(--border); border-radius: 10px;
      padding: 20px; margin-bottom: 18px;
    }
    .hero { display: grid; grid-template-columns: 160px 1fr; gap: 24px; align-items: center; }
    .gauge-wrap { text-align: center; }
    .tier-caption { margin-top: 6px; font-weight: 700; }
    @media (max-width: 680px) { .hero { grid-template-columns: 1fr; } }
    .gauge-val { font-size: 28px; font-weight: 700; fill: var(--text); }
    .gauge-max { font-size: 13px; fill: var(--muted); }
    .bar-label { font-size: 13px; fill: var(--text); }
    .bar-score { font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; fill: var(--muted); }
    .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-top: 12px; }
    .kpi { border: 1px solid var(--border); border-radius: 8px; padding: 12px; }
    .kpi-label { display: block; font-size: 0.78rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .kpi-val { font-size: 1.25rem; font-weight: 700; }
    .cap-banner { margin-top: 12px; padding: 10px 14px; border-radius: 6px; background: var(--crit-bg); color: var(--crit-fg); font-weight: 600; font-size: 0.9rem; }
    table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
    th { font-size: 0.78rem; text-transform: uppercase; color: var(--muted); }
    .num { text-align: right; font-variant-numeric: tabular-nums; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.84em; background: var(--track); padding: 1px 5px; border-radius: 4px; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.74rem; font-weight: 700; }
    .badge-critical { background: var(--crit-bg); color: var(--crit-fg); }
    .badge-warning { background: var(--warn-bg); color: var(--warn-fg); }
    .badge-info { background: var(--info-bg); color: var(--info-fg); }
    .badge-ok { background: var(--ok-bg); color: var(--ok-fg); }
    .controls { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 14px; }
    .search-input {
      flex: 1; min-width: 200px; padding: 7px 11px; border-radius: 6px;
      border: 1px solid var(--border); background: var(--bg); color: var(--text); font-size: 0.88rem;
    }
    .finding { border: 1px solid var(--border); border-left: 4px solid var(--border); border-radius: 8px; padding: 12px 14px; margin-bottom: 10px; }
    .finding.sev-critical { border-left-color: #dc2626; }
    .finding.sev-warning { border-left-color: #d97706; }
    .finding.sev-info { border-left-color: #2563eb; }
    .finding-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 6px; }
    .finding-detail { margin: 4px 0 8px; font-size: 0.9rem; }
    .finding-meta { display: flex; flex-direction: column; gap: 4px; font-size: 0.84rem; color: var(--muted); }
    .finding-meta a { color: var(--accent); text-decoration: none; align-self: flex-start; }
    .lift-pill { margin-left: auto; font-size: 0.76rem; font-weight: 700; color: var(--ok-fg); background: var(--ok-bg); padding: 2px 8px; border-radius: 999px; }
    .tools-list { display: flex; gap: 8px; flex-wrap: wrap; }
    .tool-chip { padding: 4px 10px; border: 1px solid var(--border); border-radius: 999px; font-size: 0.84rem; }
    .suggestion-item { border: 1px solid var(--border); border-left: 4px solid var(--accent); border-radius: 8px; padding: 12px 14px; margin-bottom: 10px; }
    .template-details { margin-top: 8px; }
    .template-details summary { cursor: pointer; font-size: 0.84rem; color: var(--accent); font-weight: 600; }
    .template-pre { margin: 8px 0 0; padding: 12px; border-radius: 6px; background: var(--bg); border: 1px solid var(--border); overflow-x: auto; font-size: 0.8rem; line-height: 1.45; }
    .template-pre code { background: none; padding: 0; }
    footer { text-align: center; color: var(--muted); font-size: 0.82rem; margin-top: 28px; }
    @media print { .controls, #theme-toggle { display: none; } body { background: #fff; color: #000; } }
  </style>
</head>
<body>
  <main class="wrap">
    <header class="topbar">
      <div>
        <h1>AI Coding Environment Scan Report</h1>
        <p class="muted">Scan Date: ${escHtml(m.scan_timestamp || 'N/A')} · Scanner v${escHtml(m.scanner_version || '4.0.0')}</p>
      </div>
      <button id="theme-toggle" class="btn" type="button">Toggle Theme</button>
    </header>

    <section class="card">
      <div class="hero">
        <div class="gauge-wrap">
          ${renderScoreGaugeSvg(scorePct, scoreVal, scoreMax, tierLabel)}
          <div class="tier-caption">${escHtml(tierLabel)} (${scorePct}%)</div>
        </div>
        <div>
          <h2>6-Dimension Governance Breakdown</h2>
          ${renderDimensionBarsSvg(score.breakdown)}
        </div>
      </div>
      ${mat.capped && mat.cap_reason ? `<div class="cap-banner">${escHtml(mat.cap_reason)}</div>` : ''}
      <div class="kpi-grid">
        <div class="kpi"><span class="kpi-label">Critical</span><span class="kpi-val">${critCount}</span></div>
        <div class="kpi"><span class="kpi-label">Warnings</span><span class="kpi-val">${warnCount}</span></div>
        <div class="kpi"><span class="kpi-label">Info</span><span class="kpi-val">${infoCount}</span></div>
        <div class="kpi"><span class="kpi-label">MCP Servers</span><span class="kpi-val">${mcpInv.length}</span></div>
        <div class="kpi"><span class="kpi-label">Gemini Skills</span><span class="kpi-val">${num((m.skills || []).length)}</span></div>
        <div class="kpi"><span class="kpi-label">Startup Tokens</span><span class="kpi-val">${startupTokens.toLocaleString()}</span></div>
      </div>
    </section>

    ${diffSection}

    ${liftRows ? `<section class="card">
      <h2>Top Score-Lift Actions</h2>
      <table>
        <thead><tr><th>Action</th><th>Rule</th><th class="num">Est. Lift</th></tr></thead>
        <tbody>${liftRows}</tbody>
      </table>
    </section>` : ''}

    <section class="card">
      <h2>Detected AI Tools (${detectedTools.length})</h2>
      <div class="tools-list">
        ${detectedTools.length ? detectedTools.map(t => `<span class="tool-chip">${escHtml(t)}</span>`).join('') : '<span class="muted">No AI tools detected.</span>'}
      </div>
    </section>

    ${mcpRows ? `<section class="card">
      <h2>MCP Health &amp; Governance (${mcpInv.length})</h2>
      <table>
        <thead><tr><th>Server</th><th>Tool</th><th>Scope</th><th>Command</th><th>Pinned</th><th>Path</th><th>Secrets</th></tr></thead>
        <tbody>${mcpRows}</tbody>
      </table>
    </section>` : ''}

    ${instRows ? `<section class="card">
      <h2>Instruction &amp; Memory Audit (${instFiles.length})</h2>
      <table>
        <thead><tr><th>File</th><th>Scope</th><th>Tool</th><th class="num">Words</th><th class="num">Est. Tokens</th><th>Status</th></tr></thead>
        <tbody>${instRows}</tbody>
      </table>
    </section>` : ''}

    ${suggestedCards ? `<section class="card">
      <h2>Suggested Skills (${strongSuggestions.length})</h2>
      <p class="muted">Actionable skill templates derived from your tools, MCP servers, repositories, and usage patterns.</p>
      ${suggestedCards}
    </section>` : ''}

    <section class="card">
      <h2>Best Practices Advisory (${num(advisory.recommendations?.length)})</h2>
      <div class="controls">
        <button class="btn sev-filter" type="button" data-filter="all" aria-pressed="true">All (${num(advisory.recommendations?.length)})</button>
        <button class="btn sev-filter" type="button" data-filter="critical" aria-pressed="false">Critical (${critCount})</button>
        <button class="btn sev-filter" type="button" data-filter="warning" aria-pressed="false">Warnings (${warnCount})</button>
        <button class="btn sev-filter" type="button" data-filter="info" aria-pressed="false">Info (${infoCount})</button>
        <input id="finding-search" class="search-input" type="search" placeholder="Filter by rule ID, file, or keyword..." aria-label="Filter findings" />
      </div>
      <div id="findings-list">
        ${findingItems || '<p class="muted">No advisory findings. Great job!</p>'}
      </div>
      <p id="empty-filter-msg" class="muted" hidden>No findings match the current filter.</p>
    </section>

    <footer>Generated by gemini-cli-scanner · Standalone zero-dependency report · Review before sharing.</footer>
  </main>
  <script nonce="${escHtml(nonce)}">
    (function () {
      var root = document.documentElement;
      var toggle = document.getElementById('theme-toggle');
      if (toggle) {
        toggle.addEventListener('click', function () {
          var next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
          root.setAttribute('data-theme', next);
        });
      }
      var activeSeverity = 'all';
      var buttons = document.querySelectorAll('.sev-filter');
      var search = document.getElementById('finding-search');
      var items = document.querySelectorAll('.finding');
      var emptyMsg = document.getElementById('empty-filter-msg');

      function applyFilters() {
        var q = (search ? search.value : '').trim().toLowerCase();
        var visible = 0;
        for (var i = 0; i < items.length; i++) {
          var el = items[i];
          var sev = el.getAttribute('data-severity') || '';
          var hay = el.getAttribute('data-search') || '';
          var ok = (activeSeverity === 'all' || sev === activeSeverity) && (!q || hay.indexOf(q) !== -1);
          el.hidden = !ok;
          if (ok) visible++;
        }
        if (emptyMsg) emptyMsg.hidden = items.length === 0 || visible > 0;
      }

      for (var j = 0; j < buttons.length; j++) {
        buttons[j].addEventListener('click', function (ev) {
          var btn = ev.currentTarget;
          activeSeverity = btn.getAttribute('data-filter') || 'all';
          for (var k = 0; k < buttons.length; k++) {
            buttons[k].setAttribute('aria-pressed', buttons[k] === btn ? 'true' : 'false');
          }
          applyFilters();
        });
      }
      if (search) search.addEventListener('input', applyFilters);
    })();
  </script>
</body>
</html>`;
}

module.exports = { generateHtmlReport, escHtml, safeUrl };
