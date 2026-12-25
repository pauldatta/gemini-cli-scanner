'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// ─── Safe Map / Prototype-Pollution Helpers ──────────────────────────

function createSafeMap() {
  return Object.create(null);
}

function toSafeObject(obj) {
  const safe = Object.create(null);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return safe;
  for (const [k, v] of Object.entries(obj)) {
    safe[k] = v;
  }
  return safe;
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function isValidManifest(manifest) {
  if (!isPlainObject(manifest)) return false;
  return Boolean(
    manifest.scanner_version ||
    manifest.sophistication_score ||
    manifest.scan_timestamp
  );
}

// ─── Score Normalization (v3 /67 & v4 /100) ──────────────────────────

function normalizeScore(raw) {
  if (!isPlainObject(raw)) {
    return { total: 0, score: 0, max: 100, percentage: 0, version: '4.0', breakdown: null };
  }
  const hasV4Score = raw.score !== undefined && raw.score !== null;
  const rawMax = Number(raw.max);
  const max = Number.isFinite(rawMax) && rawMax > 0
    ? rawMax
    : (raw.version === '4.0' || hasV4Score ? 100 : 67);
  const rawVal = hasV4Score ? Number(raw.score) : Number(raw.total ?? 0);
  const val = Number.isFinite(rawVal) ? Math.max(0, rawVal) : 0;
  const rawPct = Number(raw.percentage);
  const percentage = Number.isFinite(rawPct)
    ? Math.max(0, Math.min(100, Math.round(rawPct)))
    : Math.max(0, Math.min(100, Math.round((val / max) * 100)));
  const version = typeof raw.version === 'string'
    ? raw.version
    : (max === 100 ? '4.0' : '3.x');

  return {
    total: val,
    score: val,
    max,
    percentage,
    version,
    breakdown: isPlainObject(raw.breakdown) ? raw.breakdown : null,
  };
}

// ─── Policy Rule Helpers ─────────────────────────────────────────────

function ruleMatchesRmDeny(rule) {
  if (!isPlainObject(rule) || rule.decision !== 'deny') return false;
  const prefixes = Array.isArray(rule.commandPrefix)
    ? rule.commandPrefix
    : (typeof rule.commandPrefix === 'string' ? [rule.commandPrefix] : []);
  if (prefixes.some(p => typeof p === 'string' && /\brm\b/.test(p))) return true;
  if (typeof rule.commandRegex === 'string' && /\brm\b/.test(rule.commandRegex)) return true;
  return false;
}

// ─── Tool Chain Extraction (Full + Privacy Mode) ─────────────────────

function extractToolChains(convos) {
  if (!isPlainObject(convos)) return [];

  if (Array.isArray(convos.tool_chains) && convos.tool_chains.length > 0) {
    return convos.tool_chains
      .map(c => {
        if (typeof c === 'string') return c.trim();
        const arr = Array.isArray(c) ? c : (Array.isArray(c?.chain) ? c.chain : []);
        return arr.slice(0, 3).map(String).join('→');
      })
      .filter(Boolean);
  }

  // Privacy-mode manifests delete tool_chains and preserve chain_patterns
  const cp = convos.chain_patterns;
  if (Array.isArray(cp)) {
    const out = [];
    for (const item of cp) {
      if (typeof item === 'string' && item.trim()) {
        out.push(item.trim());
      } else if (isPlainObject(item)) {
        const key = typeof item.chain === 'string'
          ? item.chain
          : (Array.isArray(item.chain) ? item.chain.slice(0, 3).join('→') : (item.pattern || ''));
        if (key) {
          const reps = Math.max(1, Math.min(Number(item.count) || 1, 50));
          for (let i = 0; i < reps; i++) out.push(key);
        }
      }
    }
    return out;
  }

  if (isPlainObject(cp)) {
    const out = [];
    for (const [chain, count] of Object.entries(cp)) {
      if (!chain) continue;
      const reps = Math.max(1, Math.min(Number(count) || 1, 50));
      for (let i = 0; i < reps; i++) out.push(chain);
    }
    return out;
  }

  return [];
}

// ─── Ecosystem Detection ─────────────────────────────────────────────

const ECOSYSTEM_TOOLS = [
  'Gemini CLI',
  'Claude Code',
  'Antigravity Desktop',
  'Antigravity CLI',
  'Antigravity IDE',
  'Jetski',
  'Agent Skills Hub',
  'Cursor',
  'Codex CLI',
  'GitHub Copilot',
  'Cline / Roo',
  'Continue',
  'Windsurf',
  'JetBrains AI',
  'OpenCode',
  'Zed',
  'Aider',
];

function detectEcosystemTools(manifest) {
  const settings = isPlainObject(manifest.settings) ? manifest.settings : {};
  const tools = [];
  if (manifest.gemini_cli_installed !== false && (settings.found || manifest.gemini_cli_installed === true)) {
    tools.push('Gemini CLI');
  }
  if (manifest.claude?.found) tools.push('Claude Code');
  if (manifest.antigravity?.found) tools.push('Antigravity Desktop');
  if (manifest.antigravity_cli?.found) tools.push('Antigravity CLI');
  if (manifest.antigravity_ide?.found) tools.push('Antigravity IDE');
  if (manifest.jetski?.found) tools.push('Jetski');
  if (manifest.agents_hub?.found) tools.push('Agent Skills Hub');
  if (manifest.cursor?.found) tools.push('Cursor');
  if (manifest.codex?.found) tools.push('Codex CLI');
  if (manifest.copilot?.found) tools.push('GitHub Copilot');
  if (manifest.cline_roo?.found) tools.push('Cline / Roo');
  if (manifest.continue_dev?.found) tools.push('Continue');
  if (manifest.windsurf?.found) tools.push('Windsurf');
  if (manifest.jetbrains?.found) tools.push('JetBrains AI');
  if (manifest.opencode?.found) tools.push('OpenCode');
  if (manifest.zed?.found) tools.push('Zed');
  if (manifest.aider?.found) tools.push('Aider');
  return tools;
}

// ─── Summary Extraction ─────────────────────────────────────────────
// Extracts a lightweight summary (~2-4KB) from a full manifest (~280KB).
// This is what gets stored in team-state.json.

function extractSummary(manifest, filename) {
  const safeManifest = isPlainObject(manifest) ? manifest : {};
  const label = parseReporterLabel(filename || 'unknown.json');
  const contentHash = crypto.createHash('sha256')
    .update(JSON.stringify(safeManifest))
    .digest('hex')
    .slice(0, 16);

  const convos = isPlainObject(safeManifest.conversations) ? safeManifest.conversations : {};
  const settings = isPlainObject(safeManifest.settings) ? safeManifest.settings : {};
  const policies = isPlainObject(safeManifest.policies) ? safeManifest.policies : {};
  const advisory = isPlainObject(safeManifest.advisory) ? safeManifest.advisory : {};
  const rawSettings = isPlainObject(safeManifest._raw_settings) ? safeManifest._raw_settings : {};
  const secFlags = isPlainObject(settings.security_flags) ? settings.security_flags : null;
  const hooksSummary = isPlainObject(settings.hooks_summary) ? settings.hooks_summary : null;
  const mcpGov = isPlainObject(settings.mcp_governance) ? settings.mcp_governance : null;

  const parsedRules = Array.isArray(policies.parsed_rules) ? policies.parsed_rules : [];
  const rawSkills = Array.isArray(safeManifest.skills) ? safeManifest.skills : [];
  const mcpInventory = Array.isArray(safeManifest.mcp_inventory) ? safeManifest.mcp_inventory : [];
  const secFindings = Array.isArray(safeManifest.security_findings) ? safeManifest.security_findings : [];
  const instructionFiles = Array.isArray(safeManifest.instruction_files) ? safeManifest.instruction_files : [];

  // Combine MCP server names from settings + normalized mcp_inventory
  const mcpSet = new Set(
    isPlainObject(settings.mcp_servers) ? Object.keys(settings.mcp_servers) : []
  );
  for (const item of mcpInventory) {
    if (isPlainObject(item) && typeof item.name === 'string' && item.name) {
      mcpSet.add(item.name);
    }
  }
  const mcpServers = [...mcpSet];

  // YOLO protection: v4 settings.security_flags primary, v3 _raw_settings fallback
  let yoloDisabled = false;
  if (secFlags) {
    if (typeof secFlags.disable_yolo_mode === 'boolean') {
      yoloDisabled = secFlags.disable_yolo_mode;
    } else if (typeof secFlags.yolo_mode === 'boolean') {
      yoloDisabled = !secFlags.yolo_mode;
    }
  } else if (rawSettings.security && typeof rawSettings.security.disableYoloMode === 'boolean') {
    yoloDisabled = rawSettings.security.disableYoloMode;
  }

  // Advisory counts: normalize plural `warnings` (lib/advisor.js) and legacy singular `warning`
  const rawAdvSummary = isPlainObject(advisory.summary) ? advisory.summary : {};
  const criticalCount = Number(rawAdvSummary.critical) || 0;
  const warningsCount = Number(rawAdvSummary.warnings ?? rawAdvSummary.warning) || 0;
  const infoCount = Number(rawAdvSummary.info) || 0;
  const advisoryCounts = {
    critical: criticalCount,
    warnings: warningsCount,
    warning: warningsCount,
    info: infoCount,
    total: Number(rawAdvSummary.total) || (criticalCount + warningsCount + infoCount),
  };

  // Deduplicated lightweight findings for team-wide rollup (no secret values!)
  const findings = [];
  const seenFindingKeys = new Set();
  const recs = Array.isArray(advisory.recommendations) ? advisory.recommendations : [];
  for (const r of recs) {
    if (!isPlainObject(r)) continue;
    const key = r.rule_id || `${r.category || 'general'}:${r.title || ''}`;
    if (seenFindingKeys.has(key)) continue;
    seenFindingKeys.add(key);
    findings.push({
      rule_id: typeof r.rule_id === 'string' ? r.rule_id : null,
      category: typeof r.category === 'string' ? r.category : 'general',
      severity: normalizeSeverity(r.severity),
      title: typeof r.title === 'string' ? r.title : 'Advisory finding',
    });
  }
  for (const f of secFindings) {
    if (!isPlainObject(f)) continue;
    const key = f.rule_id || `sec:${f.category || ''}:${f.server || ''}:${f.detail || ''}`;
    if (seenFindingKeys.has(key)) continue;
    seenFindingKeys.add(key);
    findings.push({
      rule_id: typeof f.rule_id === 'string' ? f.rule_id : null,
      category: typeof f.category === 'string' ? f.category : 'security',
      severity: normalizeSeverity(f.severity),
      title: typeof f.title === 'string'
        ? f.title
        : (typeof f.detail === 'string' ? f.detail : (f.rule_id || 'Security finding')),
    });
  }

  // Security & MCP hygiene rollup fields
  const mcpSecretCount = mcpInventory.filter(m => isPlainObject(m) && m.has_hardcoded_secret).length;
  const instrSecretCount = instructionFiles.reduce(
    (sum, f) => sum + (Array.isArray(f?.secret_hits) ? f.secret_hits.length : 0), 0
  );
  const skillSecretCount = rawSkills.reduce(
    (sum, s) => sum + (Array.isArray(s?.secret_hits) ? s.secret_hits.length : 0), 0
  );
  const findingSecretCount = secFindings.filter(
    f => isPlainObject(f) && (f.secret_type || f.category === 'secret' || f.category === 'secrets')
  ).length;
  const hardcodedSecretsCount = Math.max(
    mcpSecretCount + instrSecretCount + skillSecretCount,
    findingSecretCount
  );

  const unpinnedMcpCount = mcpInventory.filter(m => isPlainObject(m) && m.pinned === false).length;
  const brokenMcpPathsCount = mcpInventory.filter(m => isPlainObject(m) && m.path_valid === false).length;
  const hasMcpAllowlist = Boolean(
    mcpGov?.has_allowlist ??
    secFlags?.has_mcp_allowlist ??
    (Array.isArray(rawSettings.mcp?.allowed) && rawSettings.mcp.allowed.length > 0)
  );
  const hooksDisabled = Boolean(
    hooksSummary?.disabled === true ||
    hooksSummary?.enabled === false ||
    rawSettings.hooksConfig?.enabled === false
  );
  const hasHooks = !hooksDisabled && Boolean(
    (hooksSummary && ((Number(hooksSummary.hook_count) || 0) > 0 || (Number(hooksSummary.total_events) || 0) > 0)) ||
    (isPlainObject(rawSettings.hooks) && Object.keys(rawSettings.hooks).length > 0)
  );
  const sandboxEnabled = Boolean(secFlags?.sandbox_enabled);
  const memoryTiers = Number(safeManifest.memory_tiers?.summary?.tiers_in_use) || 0;

  const normalizedScore = normalizeScore(safeManifest.sophistication_score);
  const maturity = isPlainObject(advisory.maturity)
    ? {
        label: typeof advisory.maturity.label === 'string' ? advisory.maturity.label : 'Unknown',
        emoji: typeof advisory.maturity.emoji === 'string' ? advisory.maturity.emoji : '❓',
      }
    : { label: 'Unknown', emoji: '❓' };

  const detectedTools = detectEcosystemTools(safeManifest);

  return {
    report_id: typeof safeManifest.report_id === 'string' && safeManifest.report_id
      ? safeManifest.report_id
      : contentHash,
    reporter_label: label,
    filename: typeof filename === 'string' ? path.basename(filename) : 'unknown.json',
    timestamp: typeof safeManifest.scan_timestamp === 'string' && safeManifest.scan_timestamp
      ? safeManifest.scan_timestamp
      : new Date().toISOString(),
    scanner_version: typeof safeManifest.scanner_version === 'string' ? safeManifest.scanner_version : 'unknown',
    score: normalizedScore,
    maturity,
    skills: rawSkills.map(s => ({
      name: (isPlainObject(s) && typeof s.name === 'string' && s.name) ? s.name : 'unnamed',
      source: (isPlainObject(s) && typeof s.source === 'string' && s.source) ? s.source : 'unknown',
      origin: (isPlainObject(s) && typeof s.origin === 'string' && s.origin) ? s.origin : 'user-created',
    })),
    mcp_servers: mcpServers,
    policy_count: parsedRules.length,
    policy_has_deny_rm: parsedRules.some(ruleMatchesRmDeny),
    policy_has_modes: parsedRules.some(r => isPlainObject(r) && Array.isArray(r.modes) && r.modes.length > 0),
    yolo_disabled: yoloDisabled,
    advisory_counts: advisoryCounts,
    findings,
    security_hygiene: {
      hardcoded_secrets_count: hardcodedSecretsCount,
      unpinned_mcp_count: unpinnedMcpCount,
      broken_mcp_paths_count: brokenMcpPathsCount,
      has_mcp_allowlist: hasMcpAllowlist,
      has_hooks: hasHooks,
      sandbox_enabled: sandboxEnabled,
      memory_tiers: memoryTiers,
    },
    tool_chains: extractToolChains(convos),
    skills_count: rawSkills.length,
    mcp_count: mcpServers.length,
    repos_count: Number.isFinite(Number(safeManifest.repo_count))
      ? Number(safeManifest.repo_count)
      : (Array.isArray(safeManifest.repos) ? safeManifest.repos.length : 0),
    memory_tiers: memoryTiers,
    gemini_cli_installed: safeManifest.gemini_cli_installed !== false,
    detected_tools: detectedTools,
  };
}

function normalizeSeverity(sev) {
  const s = String(sev || '').toLowerCase();
  if (s === 'critical' || s === 'error') return 'critical';
  if (s === 'warning' || s === 'warn') return 'warning';
  return 'info';
}

// Parse reporter label from filename:
// "paul-datta-2026-05-04.json" → "paul-datta"
// "alice-2026-05-04T12-30-00Z.json" → "alice"
// "bob-20260504.json" → "bob"
// "2026-05-04.json" → "2026-05-04"
function parseReporterLabel(filename) {
  const stem = path.basename(String(filename || ''), '.json');
  const stripped = stem
    .replace(/-?\d{4}-?\d{2}-?\d{2}(?:[T_]\d{2}[-:]?\d{2}(?:[-:]?\d{2})?Z?)?$/i, '')
    .replace(/-+$/, '');
  return stripped || stem;
}

// ─── State Creation & Validation ─────────────────────────────────────

function createEmptyState(sourceDir) {
  return {
    schema_version: 2,
    created: new Date().toISOString(),
    last_sync: null,
    source_dir: sourceDir || '',
    config: {
      skill_promote_threshold: 0.5,
      mcp_baseline_threshold: 0.75,
      stale_scan_days: 7,
    },
    reporters: createSafeMap(),
    known_report_ids: [],
  };
}

function validateState(rawState, sourceDir) {
  const base = createEmptyState(sourceDir);
  if (!isPlainObject(rawState)) return base;

  const cfg = isPlainObject(rawState.config) ? rawState.config : {};
  base.schema_version = Number(rawState.schema_version) || 2;
  base.created = typeof rawState.created === 'string' ? rawState.created : base.created;
  base.last_sync = typeof rawState.last_sync === 'string' ? rawState.last_sync : null;
  base.source_dir = typeof rawState.source_dir === 'string' ? rawState.source_dir : (sourceDir || '');
  base.config = {
    skill_promote_threshold: Number.isFinite(Number(cfg.skill_promote_threshold)) ? Number(cfg.skill_promote_threshold) : 0.5,
    mcp_baseline_threshold: Number.isFinite(Number(cfg.mcp_baseline_threshold)) ? Number(cfg.mcp_baseline_threshold) : 0.75,
    stale_scan_days: Number.isFinite(Number(cfg.stale_scan_days)) && Number(cfg.stale_scan_days) > 0 ? Number(cfg.stale_scan_days) : 7,
  };
  base.known_report_ids = Array.isArray(rawState.known_report_ids)
    ? rawState.known_report_ids.filter(id => typeof id === 'string')
    : [];

  if (isPlainObject(rawState.reporters)) {
    for (const [label, entry] of Object.entries(rawState.reporters)) {
      if (!isPlainObject(entry) || !Array.isArray(entry.scans)) continue;
      const validScans = entry.scans.filter(isPlainObject);
      if (validScans.length > 0) {
        base.reporters[label] = { scans: validScans };
      }
    }
  }

  if (isPlainObject(rawState.sync_stats)) {
    base.sync_stats = rawState.sync_stats;
  }

  return base;
}

// ─── Source Sync ─────────────────────────────────────────────────────

function syncFromSource(sourceDir, existingState) {
  const clonedRaw = isPlainObject(existingState)
    ? JSON.parse(JSON.stringify(existingState))
    : null;
  const state = validateState(clonedRaw, sourceDir);
  const knownIds = new Set(state.known_report_ids);

  let realSourceDir;
  let files;
  try {
    realSourceDir = fs.realpathSync(sourceDir);
    files = fs.readdirSync(realSourceDir)
      .filter(f => f.endsWith('.json') && f !== 'team-state.json' && !f.startsWith('.'));
  } catch {
    return state;
  }

  const boundary = realSourceDir.endsWith(path.sep) ? realSourceDir : realSourceDir + path.sep;
  let newCount = 0;
  for (const file of files) {
    const filePath = path.join(realSourceDir, file);
    let manifest;
    try {
      const realTarget = fs.realpathSync(filePath);
      if (!realTarget.startsWith(boundary)) continue; // block symlink escape outside sourceDir
      const stat = fs.statSync(realTarget);
      if (!stat.isFile()) continue;
      manifest = JSON.parse(fs.readFileSync(realTarget, 'utf8'));
    } catch {
      continue;
    }

    if (!isValidManifest(manifest)) continue;

    const summary = extractSummary(manifest, file);

    if (knownIds.has(summary.report_id)) continue;

    const label = summary.reporter_label;
    if (!Object.prototype.hasOwnProperty.call(state.reporters, label)) {
      state.reporters[label] = { scans: [] };
    }
    state.reporters[label].scans.push(summary);

    state.reporters[label].scans.sort((a, b) =>
      safeTime(b.timestamp) - safeTime(a.timestamp)
    );

    knownIds.add(summary.report_id);
    newCount++;
  }

  state.known_report_ids = [...knownIds];
  state.last_sync = new Date().toISOString();
  state.sync_stats = { new_reports: newCount, total_files: files.length };

  return state;
}

function safeTime(ts) {
  const t = Date.parse(ts);
  return Number.isFinite(t) ? t : 0;
}

// ─── Team Aggregation ────────────────────────────────────────────────

function aggregateTeam(rawState) {
  const state = validateState(rawState, rawState?.source_dir);
  const staleDays = state.config.stale_scan_days;
  const reporters = Object.entries(state.reporters)
    .filter(([, r]) => Array.isArray(r?.scans) && r.scans.length > 0);

  const latestScans = reporters.map(([label, r]) => ({
    label,
    scan: r.scans[0],
    history: r.scans,
  }));

  const standardization = proposeStandardization(latestScans, state.config);

  return {
    coverage: {
      total_reporters: reporters.length,
      total_scans: reporters.reduce((n, [, r]) => n + r.scans.length, 0),
      stale: latestScans.filter(r => isStale(r.scan, staleDays)).length,
      last_scan: latestScans.reduce((latest, r) => {
        if (!latest || safeTime(r.scan.timestamp) > safeTime(latest.timestamp)) return r.scan;
        return latest;
      }, null),
    },
    maturity: aggregateMaturity(latestScans),
    standardization,
    tool_chains: aggregateToolChains(latestScans),
    policy_compliance: aggregatePolicyCompliance(latestScans),
    tool_ecosystem: crossRefToolEcosystem(latestScans),
    scorecards: buildScorecards(latestScans, staleDays),
    trends: computeTeamTrends(state),
    adoption_matrix: buildAdoptionMatrix(latestScans, standardization),
    top_findings: aggregateTopFindings(latestScans),
    security_hygiene: aggregateSecurityHygiene(latestScans),
  };
}

function isStale(scan, staleDays = 7) {
  if (!scan || !scan.timestamp) return true;
  const ts = Date.parse(scan.timestamp);
  if (!Number.isFinite(ts)) return true;
  const age = Date.now() - ts;
  return age > staleDays * 24 * 60 * 60 * 1000;
}

// ─── Maturity ────────────────────────────────────────────────────────

function aggregateMaturity(latestScans) {
  const distribution = createSafeMap();
  distribution.Expert = 0;
  distribution.Advanced = 0;
  distribution.Intermediate = 0;
  distribution['Getting Started'] = 0;
  distribution.Unknown = 0;

  if (!latestScans.length) {
    return {
      distribution: { ...distribution },
      avg_score: 0,
      avg_max: 100,
      avg_pct: 0,
      avg_label: 'Getting Started',
    };
  }

  let totalScore = 0;
  let totalMax = 0;
  let totalPct = 0;

  for (const { scan } of latestScans) {
    const label = scan.maturity?.label || 'Getting Started';
    if (Object.prototype.hasOwnProperty.call(distribution, label)) {
      distribution[label]++;
    } else {
      distribution.Unknown++;
    }
    const norm = normalizeScore(scan.score);
    totalScore += norm.total;
    totalMax += norm.max;
    totalPct += norm.percentage;
  }

  const n = latestScans.length;
  const avgPct = Math.round(totalPct / n);
  const avgScore = Math.round(totalScore / n);
  const avgMax = Math.round(totalMax / n);

  return {
    distribution: { ...distribution },
    avg_score: avgScore,
    avg_max: avgMax,
    avg_pct: avgPct,
    avg_label: tierLabel(avgPct, 100),
  };
}

function tierLabel(score, max) {
  const pct = max > 0 ? (score / max) * 100 : 0;
  if (pct >= 90) return 'Expert';
  if (pct >= 70) return 'Advanced';
  if (pct >= 50) return 'Intermediate';
  return 'Getting Started';
}

// ─── Cross-Reference: Skills ─────────────────────────────────────────

function crossRefSkills(latestScans) {
  const skillMap = new Map();

  for (const { label, scan } of latestScans) {
    for (const skill of (Array.isArray(scan?.skills) ? scan.skills : [])) {
      const name = (isPlainObject(skill) && typeof skill.name === 'string' && skill.name) ? skill.name : 'unnamed';
      if (!skillMap.has(name)) skillMap.set(name, new Set());
      skillMap.get(name).add(label);
    }
  }

  const n = latestScans.length;
  return [...skillMap.entries()]
    .map(([name, reporters]) => ({
      name,
      reporters: [...reporters],
      count: reporters.size,
      adoption: n > 0 ? reporters.size / n : 0,
    }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

// ─── Cross-Reference: MCP Servers ────────────────────────────────────

function crossRefMcpServers(latestScans) {
  const serverMap = new Map();

  for (const { label, scan } of latestScans) {
    for (const server of (Array.isArray(scan?.mcp_servers) ? scan.mcp_servers : [])) {
      if (typeof server !== 'string' || !server) continue;
      if (!serverMap.has(server)) serverMap.set(server, new Set());
      serverMap.get(server).add(label);
    }
  }

  const n = latestScans.length;
  return [...serverMap.entries()]
    .map(([name, reporters]) => ({
      name,
      reporters: [...reporters],
      count: reporters.size,
      adoption: n > 0 ? reporters.size / n : 0,
      status: n > 0 && reporters.size === n ? 'universal' : (n > 0 && reporters.size / n >= 0.75 ? 'common' : 'emerging'),
    }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

// ─── Tool Ecosystem Cross-Reference ──────────────────────────────────

function crossRefToolEcosystem(latestScans) {
  const toolMap = new Map();

  for (const { label, scan } of latestScans) {
    for (const tool of (Array.isArray(scan?.detected_tools) ? scan.detected_tools : [])) {
      // Map legacy v3 'Antigravity' label cleanly to 'Antigravity Desktop'
      const canonical = tool === 'Antigravity' ? 'Antigravity Desktop' : tool;
      if (typeof canonical !== 'string' || !canonical) continue;
      if (!toolMap.has(canonical)) toolMap.set(canonical, new Set());
      toolMap.get(canonical).add(label);
    }
  }

  const n = latestScans.length;
  const orderedNames = [...new Set([...ECOSYSTEM_TOOLS, ...toolMap.keys()])];
  return orderedNames
    .map(tool => {
      const reps = toolMap.get(tool) || new Set();
      return {
        name: tool,
        reporters: [...reps],
        count: reps.size,
        adoption: n > 0 ? reps.size / n : 0,
      };
    })
    .filter(t => t.count > 0)
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

// ─── Policy Compliance ───────────────────────────────────────────────

function aggregatePolicyCompliance(latestScans) {
  const gaps = {
    yolo_unprotected: [],
    no_deny_rm: [],
    no_modes: [],
    no_policies: [],
  };

  for (const { label, scan } of latestScans) {
    if (!scan?.yolo_disabled) gaps.yolo_unprotected.push(label);
    if (!scan?.policy_has_deny_rm) gaps.no_deny_rm.push(label);
    if (!scan?.policy_has_modes && (scan?.policy_count || 0) > 0) gaps.no_modes.push(label);
    if ((scan?.policy_count || 0) === 0) gaps.no_policies.push(label);
  }

  return gaps;
}

// ─── Tool Chains ─────────────────────────────────────────────────────

function aggregateToolChains(latestScans) {
  const chainMap = new Map();

  for (const { label, scan } of latestScans) {
    for (const chain of (Array.isArray(scan?.tool_chains) ? scan.tool_chains : [])) {
      if (typeof chain !== 'string' || !chain) continue;
      if (!chainMap.has(chain)) chainMap.set(chain, { count: 0, reporters: new Set() });
      const entry = chainMap.get(chain);
      entry.count++;
      entry.reporters.add(label);
    }
  }

  return [...chainMap.entries()]
    .map(([chain, data]) => ({
      chain,
      occurrences: data.count,
      reporters: [...data.reporters],
      reporter_count: data.reporters.size,
    }))
    .sort((a, b) => b.occurrences - a.occurrences || a.chain.localeCompare(b.chain))
    .slice(0, 10);
}

// ─── Standardization Proposals ───────────────────────────────────────

function proposeStandardization(latestScans, config = {}) {
  const skills = crossRefSkills(latestScans);
  const mcpServers = crossRefMcpServers(latestScans);
  const policyGaps = aggregatePolicyCompliance(latestScans);
  const toolChains = aggregateToolChains(latestScans);

  const skillThresh = Number.isFinite(Number(config.skill_promote_threshold))
    ? Number(config.skill_promote_threshold)
    : 0.5;
  const mcpThresh = Number.isFinite(Number(config.mcp_baseline_threshold))
    ? Number(config.mcp_baseline_threshold)
    : 0.75;

  return {
    total_reporters: latestScans.length,
    skills: skills.filter(s => s.adoption >= skillThresh),
    mcp_servers: mcpServers.filter(s => s.adoption >= mcpThresh),
    policy_gaps: policyGaps,
    automation_candidates: toolChains.filter(c => c.reporter_count >= 3),
    all_skills: skills,
    all_mcp_servers: mcpServers,
  };
}

// ─── Scorecards ──────────────────────────────────────────────────────

function buildScorecards(latestScans, staleDays = 7) {
  return latestScans.map(({ label, scan, history }) => {
    const currScore = normalizeScore(scan?.score);
    const prev = Array.isArray(history) && history.length > 1 ? history[1] : null;
    const prevScore = prev ? normalizeScore(prev.score) : null;

    // If same scale compare raw score, otherwise compare normalized percentage delta
    const scoreDelta = prevScore
      ? (currScore.max === prevScore.max
          ? currScore.total - prevScore.total
          : currScore.percentage - prevScore.percentage)
      : 0;

    let trend = '→';
    if (scoreDelta > 0) trend = '↑';
    if (scoreDelta < 0) trend = '↓';

    const adv = scan?.advisory_counts || {};
    const crit = Number(adv.critical) || 0;
    const warn = Number(adv.warnings ?? adv.warning) || 0;
    const info = Number(adv.info) || 0;

    return {
      label,
      score: currScore,
      maturity: scan?.maturity || { label: 'Unknown', emoji: '❓' },
      trend,
      score_delta: scoreDelta,
      skills_count: Number(scan?.skills_count) || 0,
      mcp_count: Number(scan?.mcp_count) || 0,
      policy_count: Number(scan?.policy_count) || 0,
      repos_count: Number(scan?.repos_count) || 0,
      memory_tiers: Number(scan?.memory_tiers) || 0,
      detected_tools: Array.isArray(scan?.detected_tools)
        ? scan.detected_tools.map(t => (t === 'Antigravity' ? 'Antigravity Desktop' : t))
        : [],
      advisory_counts: { critical: crit, warnings: warn, warning: warn, info },
      yolo_disabled: Boolean(scan?.yolo_disabled),
      policy_has_deny_rm: Boolean(scan?.policy_has_deny_rm),
      security_hygiene: scan?.security_hygiene || null,
      timestamp: scan?.timestamp || null,
      stale: isStale(scan, staleDays),
      scan_count: Array.isArray(history) ? history.length : 1,
      history_scores: (Array.isArray(history) ? [...history].reverse() : [scan]).map(h => {
        const hs = normalizeScore(h?.score);
        return {
          timestamp: h?.timestamp || null,
          score: hs.total,
          max: hs.max,
          percentage: hs.percentage,
          critical: Number(h?.advisory_counts?.critical) || 0,
        };
      }),
    };
  }).sort((a, b) => (b.score.percentage - a.score.percentage) || (b.score.total - a.score.total));
}

// ─── v2 Analytics: Team Trends ───────────────────────────────────────

function computeTeamTrends(rawState) {
  const state = validateState(rawState, rawState?.source_dir);
  const dateSet = new Set();
  const reporterTimelines = [];

  for (const [label, entry] of Object.entries(state.reporters)) {
    const scans = (Array.isArray(entry?.scans) ? entry.scans : [])
      .map(s => {
        const ms = Date.parse(s?.timestamp);
        if (!Number.isFinite(ms)) return null;
        const day = new Date(ms).toISOString().slice(0, 10);
        dateSet.add(day);
        return { day, ms, scan: s };
      })
      .filter(Boolean)
      .sort((a, b) => a.ms - b.ms);
    if (scans.length > 0) {
      reporterTimelines.push({ label, scans });
    }
  }

  const dates = [...dateSet].sort();
  return dates.map(date => {
    let scoreSum = 0;
    let pctSum = 0;
    let maxSum = 0;
    let totalCritical = 0;
    let totalWarnings = 0;
    let active = 0;

    for (const rt of reporterTimelines) {
      // Latest scan for this reporter on or before `date`
      let latest = null;
      for (const entry of rt.scans) {
        if (entry.day <= date) latest = entry.scan;
        else break;
      }
      if (!latest) continue;
      active++;
      const norm = normalizeScore(latest.score);
      scoreSum += norm.total;
      pctSum += norm.percentage;
      maxSum += norm.max;
      totalCritical += Number(latest.advisory_counts?.critical) || 0;
      totalWarnings += Number(latest.advisory_counts?.warnings ?? latest.advisory_counts?.warning) || 0;
    }

    return {
      date,
      reporters_active: active,
      avg_score: active > 0 ? Math.round(scoreSum / active) : 0,
      avg_max: active > 0 ? Math.round(maxSum / active) : 100,
      avg_pct: active > 0 ? Math.round(pctSum / active) : 0,
      total_critical: totalCritical,
      total_warnings: totalWarnings,
    };
  });
}

// ─── v2 Analytics: Adoption & Gap Matrix ─────────────────────────────

function buildAdoptionMatrix(latestScans, standardization) {
  const std = standardization || proposeStandardization(latestScans);
  const toolsList = crossRefToolEcosystem(latestScans).map(t => t.name);

  const baselineSkills = (std.skills && std.skills.length > 0 ? std.skills : (std.all_skills || []).slice(0, 8))
    .map(s => s.name);
  const baselineMcps = (std.mcp_servers && std.mcp_servers.length > 0 ? std.mcp_servers : (std.all_mcp_servers || []).slice(0, 8))
    .map(m => m.name);

  const toolRows = [];
  const skillGapRows = [];
  const mcpGapRows = [];

  for (const { label, scan } of latestScans) {
    const repTools = new Set(
      (Array.isArray(scan?.detected_tools) ? scan.detected_tools : [])
        .map(t => (t === 'Antigravity' ? 'Antigravity Desktop' : t))
    );
    const tMap = createSafeMap();
    for (const col of toolsList) tMap[col] = repTools.has(col);
    toolRows.push({ label, tools: { ...tMap }, count: repTools.size });

    const repSkills = new Set(
      (Array.isArray(scan?.skills) ? scan.skills : []).map(s => s?.name).filter(Boolean)
    );
    const sMap = createSafeMap();
    const missingSkills = [];
    for (const col of baselineSkills) {
      const has = repSkills.has(col);
      sMap[col] = has;
      if (!has) missingSkills.push(col);
    }
    skillGapRows.push({
      label,
      items: { ...sMap },
      missing: missingSkills,
      coverage_pct: baselineSkills.length > 0
        ? Math.round(((baselineSkills.length - missingSkills.length) / baselineSkills.length) * 100)
        : 100,
    });

    const repMcps = new Set(Array.isArray(scan?.mcp_servers) ? scan.mcp_servers : []);
    const mMap = createSafeMap();
    const missingMcps = [];
    for (const col of baselineMcps) {
      const has = repMcps.has(col);
      mMap[col] = has;
      if (!has) missingMcps.push(col);
    }
    mcpGapRows.push({
      label,
      items: { ...mMap },
      missing: missingMcps,
      coverage_pct: baselineMcps.length > 0
        ? Math.round(((baselineMcps.length - missingMcps.length) / baselineMcps.length) * 100)
        : 100,
    });
  }

  return {
    tools: { columns: toolsList, rows: toolRows },
    baseline_skills: { columns: baselineSkills, rows: skillGapRows },
    baseline_mcps: { columns: baselineMcps, rows: mcpGapRows },
  };
}

// ─── v2 Analytics: Top Recurring Findings ────────────────────────────

const SEVERITY_RANK = { critical: 0, warning: 1, info: 2 };

function aggregateTopFindings(latestScans) {
  const findingMap = new Map();
  const n = latestScans.length;

  for (const { label, scan } of latestScans) {
    const findings = Array.isArray(scan?.findings) ? scan.findings : [];
    for (const f of findings) {
      if (!isPlainObject(f)) continue;
      const key = f.rule_id || `${f.category || 'general'}:${f.title || ''}`;
      if (!findingMap.has(key)) {
        findingMap.set(key, {
          rule_id: f.rule_id || null,
          category: f.category || 'general',
          severity: normalizeSeverity(f.severity),
          title: f.title || key,
          reporters: new Set(),
        });
      }
      const entry = findingMap.get(key);
      // Promote to highest severity seen across reporters
      if (SEVERITY_RANK[normalizeSeverity(f.severity)] < SEVERITY_RANK[entry.severity]) {
        entry.severity = normalizeSeverity(f.severity);
      }
      entry.reporters.add(label);
    }
  }

  return [...findingMap.values()]
    .map(entry => ({
      rule_id: entry.rule_id,
      category: entry.category,
      severity: entry.severity,
      title: entry.title,
      count: entry.reporters.size,
      adoption: n > 0 ? entry.reporters.size / n : 0,
      reporters: [...entry.reporters],
    }))
    .sort((a, b) =>
      (SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]) ||
      (b.count - a.count) ||
      a.title.localeCompare(b.title)
    )
    .slice(0, 15);
}

// ─── v2 Analytics: Security & MCP Hygiene Rollup ─────────────────────

function aggregateSecurityHygiene(latestScans) {
  const n = latestScans.length;
  let totalHardcodedSecrets = 0;
  let totalUnpinnedMcps = 0;
  let totalBrokenMcpPaths = 0;
  let totalCritical = 0;
  let totalWarnings = 0;
  let totalInfo = 0;

  const reportersWithSecrets = [];
  const reportersWithUnpinnedMcps = [];
  const reportersWithBrokenMcpPaths = [];
  const ungovernedMcpReporters = [];
  const noHooksReporters = [];
  const lowMemoryTierReporters = [];
  const criticalReporters = [];

  for (const { label, scan } of latestScans) {
    const sh = isPlainObject(scan?.security_hygiene) ? scan.security_hygiene : {};
    const secrets = Number(sh.hardcoded_secrets_count) || 0;
    const unpinned = Number(sh.unpinned_mcp_count) || 0;
    const broken = Number(sh.broken_mcp_paths_count) || 0;

    totalHardcodedSecrets += secrets;
    totalUnpinnedMcps += unpinned;
    totalBrokenMcpPaths += broken;

    if (secrets > 0) reportersWithSecrets.push(label);
    if (unpinned > 0) reportersWithUnpinnedMcps.push(label);
    if (broken > 0) reportersWithBrokenMcpPaths.push(label);
    if ((Number(scan?.mcp_count) || 0) > 0 && !sh.has_mcp_allowlist) {
      ungovernedMcpReporters.push(label);
    }
    if (!sh.has_hooks) noHooksReporters.push(label);
    if ((Number(scan?.memory_tiers ?? sh.memory_tiers) || 0) < 2) {
      lowMemoryTierReporters.push(label);
    }

    const adv = isPlainObject(scan?.advisory_counts) ? scan.advisory_counts : {};
    const crit = Number(adv.critical) || 0;
    const warn = Number(adv.warnings ?? adv.warning) || 0;
    const info = Number(adv.info) || 0;
    totalCritical += crit;
    totalWarnings += warn;
    totalInfo += info;
    if (crit > 0) criticalReporters.push(label);
  }

  const policyGaps = aggregatePolicyCompliance(latestScans);

  // Dynamically determine Top Risk (never hardcoded to 0x YOLO!)
  const riskCandidates = [
    { label: 'Hardcoded secrets detected', count: reportersWithSecrets.length, severity: 'critical', reporters: reportersWithSecrets },
    { label: 'Critical advisory findings', count: criticalReporters.length, severity: 'critical', reporters: criticalReporters },
    { label: 'YOLO unprotected', count: policyGaps.yolo_unprotected.length, severity: 'critical', reporters: policyGaps.yolo_unprotected },
    { label: 'Unpinned MCP packages', count: reportersWithUnpinnedMcps.length, severity: 'warning', reporters: reportersWithUnpinnedMcps },
    { label: 'Broken MCP binary paths', count: reportersWithBrokenMcpPaths.length, severity: 'warning', reporters: reportersWithBrokenMcpPaths },
    { label: 'No policies configured', count: policyGaps.no_policies.length, severity: 'warning', reporters: policyGaps.no_policies },
    { label: 'No rm deny rule', count: policyGaps.no_deny_rm.length, severity: 'warning', reporters: policyGaps.no_deny_rm },
    { label: 'Ungoverned MCP servers', count: ungovernedMcpReporters.length, severity: 'warning', reporters: ungovernedMcpReporters },
  ];
  const topRisk = riskCandidates.find(r => r.count > 0) || {
    label: 'All checks clear',
    count: 0,
    severity: 'ok',
    reporters: [],
  };

  return {
    total_reporters: n,
    total_hardcoded_secrets: totalHardcodedSecrets,
    reporters_with_secrets: reportersWithSecrets,
    total_unpinned_mcps: totalUnpinnedMcps,
    reporters_with_unpinned_mcps: reportersWithUnpinnedMcps,
    total_broken_mcp_paths: totalBrokenMcpPaths,
    reporters_with_broken_mcp_paths: reportersWithBrokenMcpPaths,
    ungoverned_mcp_reporters: ungovernedMcpReporters,
    no_hooks_reporters: noHooksReporters,
    low_memory_tier_reporters: lowMemoryTierReporters,
    critical_reporters: criticalReporters,
    total_critical: totalCritical,
    total_warnings: totalWarnings,
    total_info: totalInfo,
    top_risk: { ...topRisk, total: n },
  };
}

// ─── Toolkit Assembly ────────────────────────────────────────────────
// Generates a markdown toolkit specification from selected candidates.

function assembleToolkit(selections, standardization, totalReportersArg) {
  const safeSel = isPlainObject(selections) ? selections : {};
  const safeStd = isPlainObject(standardization) ? standardization : {};
  const allSkills = Array.isArray(safeStd.all_skills) ? safeStd.all_skills : [];
  const allMcps = Array.isArray(safeStd.all_mcp_servers) ? safeStd.all_mcp_servers : [];

  const totalReporters = Number.isFinite(Number(totalReportersArg)) && Number(totalReportersArg) > 0
    ? Number(totalReportersArg)
    : (Number.isFinite(Number(safeStd.total_reporters)) && Number(safeStd.total_reporters) > 0
        ? Number(safeStd.total_reporters)
        : null);

  const lines = ['# Engineering Toolkit Specification\n'];
  lines.push(`Generated: ${new Date().toISOString()}\n`);

  if (Array.isArray(safeSel.skills) && safeSel.skills.length) {
    lines.push('## Skills to Standardize\n');
    for (const name of safeSel.skills) {
      const skill = allSkills.find(s => s && s.name === name);
      if (!skill) continue;
      const denom = totalReporters ||
        (skill.adoption > 0 ? Math.round(skill.count / skill.adoption) : skill.count);
      const pct = denom > 0 ? Math.round((skill.count / denom) * 100) : Math.round((skill.adoption || 0) * 100);
      lines.push(`### ${name}`);
      lines.push(`- **Adoption:** ${skill.count}/${denom} engineers (${pct}%)`);
      lines.push(`- **Used by:** ${(skill.reporters || []).join(', ')}`);
      lines.push(`- **Action:** Create shared skill in team repository\n`);
    }
  }

  if (Array.isArray(safeSel.mcp_servers) && safeSel.mcp_servers.length) {
    lines.push('## MCP Server Baseline\n');
    for (const name of safeSel.mcp_servers) {
      const server = allMcps.find(s => s && s.name === name);
      if (!server) continue;
      const denom = totalReporters ||
        (server.adoption > 0 && server.count ? Math.round(server.count / server.adoption) : null);
      const pct = Math.round((server.adoption || 0) * 100);
      const countPart = denom && server.count !== undefined ? `${server.count}/${denom} engineers (${pct}%)` : `${pct}%`;
      lines.push(`### ${name}`);
      lines.push(`- **Adoption:** ${countPart}`);
      lines.push(`- **Status:** ${server.status || 'emerging'}`);
      lines.push(`- **Action:** Add to team settings.json template\n`);
    }
  }

  return lines.join('\n');
}

module.exports = {
  extractSummary,
  parseReporterLabel,
  syncFromSource,
  createEmptyState,
  validateState,
  isValidManifest,
  normalizeScore,
  aggregateTeam,
  crossRefSkills,
  crossRefMcpServers,
  crossRefToolEcosystem,
  aggregatePolicyCompliance,
  aggregateToolChains,
  proposeStandardization,
  buildScorecards,
  computeTeamTrends,
  buildAdoptionMatrix,
  aggregateTopFindings,
  aggregateSecurityHygiene,
  assembleToolkit,
  ECOSYSTEM_TOOLS,
};
