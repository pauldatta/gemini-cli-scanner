/**
 * Scan-to-scan diff & drift detection — zero external deps.
 * Works cleanly on both v3.x (/67) and v4.0 (/100) manifests, and both
 * privacy (`counts-only`) and full manifests.
 */
'use strict';

const TOOL_KEYS = [
  ['gemini', (m) => m.gemini_cli_installed !== false && (m.settings?.found || (m.skills?.length > 0) || m.global_gemini_md?.found || m.conversations?.found)],
  ['claude', (m) => !!m.claude?.found],
  ['antigravity', (m) => !!m.antigravity?.found],
  ['antigravity_cli', (m) => !!m.antigravity_cli?.found],
  ['antigravity_ide', (m) => !!m.antigravity_ide?.found],
  ['jetski', (m) => !!m.jetski?.found],
  ['agents_hub', (m) => !!m.agents_hub?.found],
  ['continue', (m) => !!m.continue_dev?.found],
  ['windsurf', (m) => !!m.windsurf?.found],
  ['jetbrains', (m) => !!m.jetbrains?.found],
  ['opencode', (m) => !!m.opencode?.found],
  ['cursor', (m) => !!m.cursor?.found],
  ['codex', (m) => !!m.codex?.found],
  ['copilot', (m) => !!m.copilot?.found],
  ['cline_roo', (m) => !!m.cline_roo?.found],
  ['zed', (m) => !!m.zed?.found],
  ['aider', (m) => !!m.aider?.found],
];

function extractTools(m) {
  if (!m || typeof m !== 'object') return new Set();
  const out = new Set();
  for (const [name, pred] of TOOL_KEYS) {
    if (pred(m)) out.add(name);
  }
  return out;
}

function extractSkills(m) {
  const out = new Set();
  if (!m || typeof m !== 'object') return out;
  const addList = (arr) => {
    for (const s of (arr || [])) {
      if (typeof s === 'string') out.add(s);
      else if (s?.name) out.add(s.name);
    }
  };
  addList(m.skills);
  addList(m.claude?.skills);
  addList(m.antigravity?.skills);
  addList(m.antigravity_cli?.skills);
  addList(m.antigravity_ide?.skills);
  addList(m.jetski?.skills);
  addList(m.agents_hub?.skills);
  addList(m.continue_dev?.skills);
  addList(m.windsurf?.skills);
  addList(m.opencode?.skills);
  addList(m.cursor?.skills);
  addList(m.codex?.skills);
  addList(m.copilot?.skills);
  addList(m.cline_roo?.skills);
  return out;
}

function extractMcps(m) {
  const out = new Set();
  if (!m || typeof m !== 'object') return out;
  if (Array.isArray(m.mcp_inventory)) {
    for (const item of m.mcp_inventory) {
      if (item?.name) out.add(item.name);
    }
  }
  if (m.settings?.mcp_servers && typeof m.settings.mcp_servers === 'object') {
    for (const k of Object.keys(m.settings.mcp_servers)) out.add(k);
  }
  const arraySources = [
    m.claude?.mcp_servers,
    m.antigravity?.mcp_servers,
    m.antigravity_cli?.mcp_servers,
    m.antigravity_ide?.mcp_servers,
    m.jetski?.mcp_servers,
    m.continue_dev?.mcp_servers,
    m.windsurf?.mcp_servers,
    m.opencode?.config?.mcp_servers,
    m.cursor?.mcp_servers,
    m.codex?.mcp_servers,
    m.copilot?.mcp_servers,
    m.cline_roo?.mcp_servers,
    m.zed?.mcp_servers,
    m.jetbrains?.junie?.mcp_servers,
  ];
  for (const list of arraySources) {
    if (Array.isArray(list)) {
      for (const name of list) if (typeof name === 'string') out.add(name);
    }
  }
  return out;
}

function extractScore(m) {
  const s = m?.sophistication_score;
  if (!s || typeof s !== 'object') return 0;
  if (typeof s.score === 'number') return s.score;
  if (typeof s.total === 'number') return s.total;
  return 0;
}

function extractTier(m) {
  return m?.advisory?.maturity?.label || null;
}

function extractSeverityCounts(m) {
  const sum = m?.advisory?.summary;
  if (sum && typeof sum === 'object') {
    return {
      critical: sum.critical || 0,
      warnings: sum.warnings ?? sum.warning ?? 0,
    };
  }
  const recs = m?.advisory?.recommendations || [];
  let critical = 0, warnings = 0;
  for (const r of recs) {
    if (r?.severity === 'critical') critical++;
    else if (r?.severity === 'warning') warnings++;
  }
  return { critical, warnings };
}

function findingKey(f) {
  const id = f.rule_id || f.title || 'unknown';
  const scope = f.server || f.target_path || f.category || '';
  return `${id}::${scope}`;
}

function extractFindingsMap(m) {
  const map = new Map();
  const addAll = (arr) => {
    for (const f of (arr || [])) {
      if (!f || typeof f !== 'object') continue;
      const key = findingKey(f);
      if (!map.has(key)) {
        map.set(key, {
          rule_id: f.rule_id || null,
          severity: f.severity || 'info',
          title: f.title || f.detail || f.rule_id || 'Finding',
          category: f.category || 'general',
        });
      }
    }
  };
  addAll(m?.advisory?.recommendations);
  addAll(m?.security_findings);
  return map;
}

function setDiff(beforeSet, afterSet) {
  const added = [...afterSet].filter(x => !beforeSet.has(x)).sort();
  const removed = [...beforeSet].filter(x => !afterSet.has(x)).sort();
  return { added, removed };
}

/**
 * Compute structured diff between a baseline manifest (`before`) and current manifest (`after`).
 */
function diffManifests(before, after) {
  const b = before || {};
  const a = after || {};

  const scoreBefore = extractScore(b);
  const scoreAfter = extractScore(a);
  const tools = setDiff(extractTools(b), extractTools(a));
  const skills = setDiff(extractSkills(b), extractSkills(a));
  const mcps = setDiff(extractMcps(b), extractMcps(a));

  const beforeFindings = extractFindingsMap(b);
  const afterFindings = extractFindingsMap(a);
  const findingsNew = [];
  const findingsResolved = [];
  for (const [k, v] of afterFindings.entries()) {
    if (!beforeFindings.has(k)) findingsNew.push(v);
  }
  for (const [k, v] of beforeFindings.entries()) {
    if (!afterFindings.has(k)) findingsResolved.push(v);
  }

  const sevOrder = { critical: 0, warning: 1, info: 2 };
  const sortFindings = (arr) => arr.sort((x, y) => (sevOrder[x.severity] ?? 3) - (sevOrder[y.severity] ?? 3) || x.title.localeCompare(y.title));
  sortFindings(findingsNew);
  sortFindings(findingsResolved);

  const sevBefore = extractSeverityCounts(b);
  const sevAfter = extractSeverityCounts(a);

  return {
    baseline_timestamp: b.scan_timestamp || null,
    current_timestamp: a.scan_timestamp || null,
    baseline_version: b.scanner_version || null,
    current_version: a.scanner_version || null,
    score_before: scoreBefore,
    score_after: scoreAfter,
    score_delta: scoreAfter - scoreBefore,
    tier_before: extractTier(b),
    tier_after: extractTier(a),
    tools_added: tools.added,
    tools_removed: tools.removed,
    skills_added: skills.added,
    skills_removed: skills.removed,
    mcp_added: mcps.added,
    mcp_removed: mcps.removed,
    findings_new: findingsNew,
    findings_resolved: findingsResolved,
    critical_delta: sevAfter.critical - sevBefore.critical,
    warnings_delta: sevAfter.warnings - sevBefore.warnings,
  };
}

function formatDiffSummary(diff) {
  if (!diff) return '';
  const sign = (n) => (n > 0 ? `+${n}` : String(n));
  const lines = [
    `📈 Scan Diff vs ${diff.baseline_timestamp || 'baseline'}`,
    `   Score: ${diff.score_before} → ${diff.score_after} (${sign(diff.score_delta)})` +
      (diff.tier_before && diff.tier_after && diff.tier_before !== diff.tier_after
        ? `  [${diff.tier_before} → ${diff.tier_after}]`
        : ''),
    `   Criticals: ${sign(diff.critical_delta)} | Warnings: ${sign(diff.warnings_delta)}`,
  ];
  if (diff.tools_added.length) lines.push(`   + Tools: ${diff.tools_added.join(', ')}`);
  if (diff.tools_removed.length) lines.push(`   - Tools: ${diff.tools_removed.join(', ')}`);
  if (diff.skills_added.length) lines.push(`   + Skills: ${diff.skills_added.join(', ')}`);
  if (diff.skills_removed.length) lines.push(`   - Skills: ${diff.skills_removed.join(', ')}`);
  if (diff.mcp_added.length) lines.push(`   + MCPs: ${diff.mcp_added.join(', ')}`);
  if (diff.mcp_removed.length) lines.push(`   - MCPs: ${diff.mcp_removed.join(', ')}`);
  if (diff.findings_new.length) lines.push(`   ⚠️  New findings: ${diff.findings_new.length}`);
  if (diff.findings_resolved.length) lines.push(`   ✅ Resolved findings: ${diff.findings_resolved.length}`);
  return lines.join('\n');
}

module.exports = { diffManifests, formatDiffSummary };
