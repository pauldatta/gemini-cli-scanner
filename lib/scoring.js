/** 0–100 6-Dimension Governance & Maturity Scoring Engine (v4.0).
 * Pure functions — zero I/O, zero external deps.
 * Works with 1 arg `computeScore(manifest)` or 2 args `computeScore(manifest, advisory)`.
 * Also preserves backward compatibility (`total === score`, `computeSkillOverlap`).
 */
'use strict';

const SCORE_VERSION = '4.0';
const SCORE_MAX = 100;

const DESTRUCTIVE_RE = /\b(rm\s+-[a-z]*[rf]|rm\b|git\s+push\s+(--force|-f)|drop\s+table|mkfs|dd\s+if=|chmod\s+-R\s+777)\b/i;

/** Check whether a parsed policy rule denies destructive commands (supports string/array commandPrefix & commandRegex). */
function ruleDeniesDestructive(r) {
  if (!r || r.decision !== 'deny') return false;
  const prefixes = Array.isArray(r.commandPrefix)
    ? r.commandPrefix
    : (typeof r.commandPrefix === 'string' && r.commandPrefix ? [r.commandPrefix] : []);
  for (const p of prefixes) {
    if (DESTRUCTIVE_RE.test(p) || p.trim() === 'rm' || p.includes('rm ')) return true;
  }
  if (typeof r.commandRegex === 'string' && DESTRUCTIVE_RE.test(r.commandRegex)) return true;
  if (typeof r.argsPattern === 'string' && DESTRUCTIVE_RE.test(r.argsPattern)) return true;
  return false;
}

/** Check whether a policy rule covers YOLO mode (either global with no modes, or explicit yolo mode). */
function ruleCoversYoloDeny(r) {
  if (!r || r.decision !== 'deny') return false;
  if (!r.modes || (Array.isArray(r.modes) && r.modes.length === 0)) return true;
  return Array.isArray(r.modes) && r.modes.includes('yolo');
}

/** Resolve normalized security/governance flags from v4 settings OR legacy v3 _raw_settings. */
function getSecurityFlags(m) {
  const sf = m.settings?.security_flags;
  const raw = m._raw_settings || m.settings?._raw || {};
  const mcpGov = m.settings?.mcp_governance || {};
  const hooksSummary = m.settings?.hooks_summary;

  const yoloDisabled = sf
    ? (typeof sf.disable_yolo_mode === 'boolean' ? sf.disable_yolo_mode : sf.yolo_mode === false)
    : raw.security?.disableYoloMode === true;

  const autoAccept = sf
    ? Boolean(sf.auto_accept)
    : Boolean(raw.security?.enablePermanentToolApproval);

  const hasToolsExclude = sf
    ? Boolean(sf.has_tools_exclude || sf.has_exclude_tools_legacy)
    : Boolean(raw.tools?.exclude && raw.tools.exclude.length > 0);

  const hasMcpAllowlist = sf
    ? Boolean(sf.has_mcp_allowlist)
    : Boolean(mcpGov.has_allowlist || (Array.isArray(raw.mcp?.allowed) && raw.mcp.allowed.length > 0));

  const hookCount = hooksSummary
    ? (hooksSummary.hook_count || 0)
    : (raw.hooks && typeof raw.hooks === 'object' ? Object.keys(raw.hooks).length : 0);

  const hooksDisabled = Boolean(
    hooksSummary?.disabled === true ||
    hooksSummary?.enabled === false ||
    raw.hooksConfig?.enabled === false
  );

  return {
    yoloDisabled,
    autoAccept,
    hasToolsExclude,
    hasMcpAllowlist,
    hookCount,
    hooksDisabled,
    approvalMode: sf?.approval_mode || null,
    sandboxEnabled: Boolean(sf?.sandbox_enabled),
  };
}

/** Collect all skills across every scanned tool (user, ecosystem, and repos). */
function collectAllSkills(m) {
  const list = [];
  const add = (arr, fallbackSource) => {
    for (const s of (arr || [])) {
      if (s && s.name) list.push({ ...s, source: s.source || s.source_tool || fallbackSource });
    }
  };
  add(m.skills, 'gemini');
  add(m.claude?.skills, 'claude');
  add(m.antigravity?.skills, 'antigravity');
  add(m.antigravity_cli?.skills, 'antigravity-cli');
  add(m.antigravity_ide?.skills, 'antigravity-ide');
  add(m.jetski?.skills, 'jetski');
  add(m.agents_hub?.skills, 'agents-hub');
  add(m.continue_dev?.skills, 'continue');
  add(m.windsurf?.skills, 'windsurf');
  add(m.opencode?.skills, 'opencode');
  add(m.cursor?.skills, 'cursor');
  add(m.codex?.skills, 'codex');
  for (const r of (m.repos || [])) {
    add(r.gemini_config?.skills, `repo:${r.name || 'project'}`);
  }
  return list;
}

/** Compute skill name overlap across all scanned tools. */
function computeSkillOverlap(m) {
  const skillMap = Object.create(null);
  const addSkills = (skills, fallbackSource) => {
    for (const s of (skills || [])) {
      if (!s || !s.name) continue;
      const name = s.name;
      if (!skillMap[name]) skillMap[name] = new Set();
      skillMap[name].add(s.source || s.source_tool || fallbackSource || 'unknown');
    }
  };
  addSkills(m.skills, 'gemini');
  addSkills(m.claude?.skills, 'claude');
  addSkills(m.antigravity?.skills, 'antigravity');
  addSkills(m.antigravity_cli?.skills, 'antigravity-cli');
  addSkills(m.antigravity_ide?.skills, 'antigravity-ide');
  addSkills(m.jetski?.skills, 'jetski');
  addSkills(m.agents_hub?.skills, 'agents-hub');
  addSkills(m.continue_dev?.skills, 'continue');
  addSkills(m.windsurf?.skills, 'windsurf');
  addSkills(m.opencode?.skills, 'opencode');
  addSkills(m.cursor?.skills, 'cursor');
  addSkills(m.codex?.skills, 'codex');

  const shared = [];
  const unique = [];
  for (const [name, sources] of Object.entries(skillMap)) {
    if (sources.size > 1) shared.push({ name, sources: [...sources] });
    else unique.push({ name, source: [...sources][0] });
  }
  return { shared, unique, total: Object.keys(skillMap).length };
}

/** List distinct detected AI tools in the environment. */
function listDetectedTools(m) {
  const tools = [];
  const hasGeminiEvidence =
    m.gemini_cli_installed === true ||
    (m.gemini_cli_installed !== false && (
      m.settings?.found ||
      m.global_gemini_md?.found ||
      (m.skills && m.skills.length > 0) ||
      (m.extensions && m.extensions.found) ||
      (m.policies && m.policies.found) ||
      (m.conversations && m.conversations.found)
    ));
  if (hasGeminiEvidence) tools.push('Gemini CLI');
  if (m.claude?.found) tools.push('Claude Code');
  if (m.antigravity?.found || m.antigravity_cli?.found || m.antigravity_ide?.found) tools.push('Antigravity');
  if (m.jetski?.found) tools.push('Jetski');
  if (m.continue_dev?.found) tools.push('Continue');
  if (m.windsurf?.found) tools.push('Windsurf');
  if (m.jetbrains?.found) tools.push('JetBrains AI');
  if (m.opencode?.found) tools.push('OpenCode');
  if (m.cursor?.found) tools.push('Cursor');
  if (m.codex?.found) tools.push('Codex CLI');
  if (m.copilot?.found) tools.push('GitHub Copilot');
  if (m.cline_roo?.found) tools.push('Cline / Roo');
  if (m.zed?.found) tools.push('Zed');
  if (m.aider?.found) tools.push('Aider');
  return tools;
}

/** Synthesize normalized MCP list from v4 mcp_inventory or legacy settings/repos. */
function getMcpInventory(m) {
  if (Array.isArray(m.mcp_inventory) && m.mcp_inventory.length > 0) {
    return m.mcp_inventory;
  }
  const inv = [];
  const globalMcps = m.settings?.mcp_servers || {};
  for (const [name, cfg] of Object.entries(globalMcps)) {
    const cmd = cfg?.command || '';
    const args = Array.isArray(cfg?.args) ? cfg.args : [];
    const argsStr = args.join(' ');
    const unpinned = (cmd === 'npx' && args.includes('-y') && !/@\d/.test(argsStr)) || /:latest\b/.test(argsStr);
    inv.push({
      name,
      tool: 'gemini',
      scope: 'global',
      transport: cfg?.url ? 'http' : (cmd ? 'stdio' : 'unknown'),
      command: cmd,
      pinned: !unpinned,
      has_hardcoded_secret: false,
      path_valid: null,
    });
  }
  for (const repo of (m.repos || [])) {
    const repoMcps = repo.gemini_config?.mcp_details || {};
    for (const [name, cfg] of Object.entries(repoMcps)) {
      inv.push({
        name,
        tool: 'gemini',
        scope: 'repo',
        repo: repo.name,
        transport: cfg?.command ? 'stdio' : 'unknown',
        command: cfg?.command || '',
        pinned: true,
        has_hardcoded_secret: false,
        path_valid: null,
      });
    }
  }
  return inv;
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, Math.round(val)));
}

/**
 * Compute 0–100 6-dimension maturity & governance score.
 * @param {object} m - Scan manifest
 * @param {object} [advisory] - Optional output from runAdvisory(m)
 */
function computeScore(m, advisory) {
  const manifest = m || {};
  const adv = advisory || manifest.advisory || null;
  const recs = adv?.recommendations || [];
  const flags = getSecurityFlags(manifest);
  const parsedRules = manifest.policies?.parsed_rules || [];
  const mcpInv = getMcpInventory(manifest);
  const instructionFiles = Array.isArray(manifest.instruction_files) ? manifest.instruction_files : [];
  const secFindings = Array.isArray(manifest.security_findings) ? manifest.security_findings : [];
  const allSkills = collectAllSkills(manifest);
  const geminiSkills = manifest.skills || [];
  const detectedTools = listDetectedTools(manifest);
  const overlap = computeSkillOverlap(manifest);

  const hasAnyConfigSurface = Boolean(
    parsedRules.length > 0 ||
    manifest.policies?.found ||
    mcpInv.length > 0 ||
    manifest.global_gemini_md?.found ||
    instructionFiles.length > 0 ||
    allSkills.length > 0 ||
    (manifest.project_gemini_mds && manifest.project_gemini_mds.length > 0) ||
    flags.hookCount > 0 ||
    (manifest.repos && manifest.repos.length > 0) ||
    detectedTools.length > 1
  );

  // ── 1. Security & Policy Hygiene (max 25) ─────────────────────────
  let secEarned = 0;
  const secNotes = [];
  const hasRealPolicies = parsedRules.length > 0 || Boolean(manifest.admin_policies?.found);
  // Tolerate legacy manifest tests that set { policies: { found: true } } without parsed_rules
  const hasLegacyPoliciesOnly = Boolean(manifest.policies?.found) && !Array.isArray(manifest.policies?.parsed_rules) && !manifest.policies?.files;

  if (hasRealPolicies) {
    secEarned += 5;
    secNotes.push(`${parsedRules.length} policy rule(s)`);
  } else if (hasLegacyPoliciesOnly) {
    secEarned += 3;
    secNotes.push('policy directory present');
  }

  const hasDestructiveDeny = parsedRules.some(ruleDeniesDestructive);
  if (hasDestructiveDeny) {
    secEarned += 5;
    secNotes.push('destructive-cmd deny');
  }

  const hasYoloSafeguard = flags.yoloDisabled || (parsedRules.some(ruleCoversYoloDeny) && !flags.autoAccept);
  if (hasYoloSafeguard && (flags.yoloDisabled || hasRealPolicies)) {
    secEarned += 5;
    secNotes.push(flags.yoloDisabled ? 'YOLO disabled' : 'YOLO deny guarded');
  }

  const hasPolicyDepth = parsedRules.some(r => (r.modes && r.modes.length > 0) || r.interactive === false || r.denyMessage)
    || Boolean(manifest.admin_policies?.found);
  if (hasPolicyDepth) {
    secEarned += 3;
    secNotes.push('mode/admin depth');
  }

  if (manifest.settings?.found && !flags.autoAccept && !flags.hasToolsExclude && (hasRealPolicies || mcpInv.length > 0 || flags.yoloDisabled || flags.hookCount > 0)) {
    secEarned += 2;
  }

  // Secret & critical finding hygiene (deduplicated across scanner surfaces & advisory recs)
  const rawSecretCount =
    mcpInv.filter(s => s.has_hardcoded_secret).length +
    instructionFiles.reduce((acc, f) => acc + (f.secret_hits?.length || 0), 0) +
    allSkills.reduce((acc, s) => acc + (s.secret_hits?.length || 0), 0);
  const secFindingsSecretCount = secFindings.filter(
    f => f.secret_type || f.category === 'secrets' || f.rule_id === 'GCS-SEC-001' || f.rule_id === 'GCS-SEC-002' || f.rule_id === 'GCS-SEC-003'
  ).length;
  const secretHitCount = Math.max(rawSecretCount, secFindingsSecretCount);

  const criticalSecFindings = adv
    ? recs.filter(r => r.severity === 'critical' && (r.category === 'security_hygiene' || r.category === 'policy_hygiene')).length
    : secFindings.filter(f => f.severity === 'critical').length;

  if (hasAnyConfigSurface && secretHitCount === 0 && criticalSecFindings === 0) {
    secEarned += 5;
    secNotes.push('0 secrets exposed');
  } else if (secretHitCount > 0 || criticalSecFindings > 0) {
    secEarned = Math.max(0, secEarned - Math.min(10, (secretHitCount + criticalSecFindings) * 4));
    secNotes.push(`${secretHitCount} secret hit(s), ${criticalSecFindings} critical`);
  }
  secEarned = clamp(secEarned, 0, 25);

  // ── 2. MCP Health & Governance (max 15) ───────────────────────────
  let mcpEarned = 0;
  const mcpNotes = [];
  if (mcpInv.length > 0) {
    const uniqueServerNames = new Set(mcpInv.map(s => s.name));
    const adoptPts = Math.min(uniqueServerNames.size * 2, 6);
    mcpEarned += adoptPts;
    mcpNotes.push(`${uniqueServerNames.size} server(s)`);

    if (flags.hasMcpAllowlist) {
      mcpEarned += 3;
      mcpNotes.push('allowlist active');
    }

    // Least privilege: includeTools/excludeTools OR mcpName policy coverage
    const rawServers = manifest._raw_settings?.mcpServers || manifest.settings?.mcp_servers || {};
    const governedByPolicy = new Set(parsedRules.filter(r => r.mcpName).map(r => r.mcpName));
    let filteredCount = 0;
    for (const name of uniqueServerNames) {
      const cfg = rawServers[name] || {};
      if (cfg.includeTools || cfg.excludeTools || governedByPolicy.has(name)) filteredCount++;
    }
    const filterRatio = uniqueServerNames.size > 0 ? filteredCount / uniqueServerNames.size : 0;
    const filterPts = Math.round(filterRatio * 3);
    mcpEarned += filterPts;
    if (filterPts > 0) mcpNotes.push(`${filteredCount}/${uniqueServerNames.size} least-priv`);

    // Supply-chain & path hygiene
    const secretMcps = mcpInv.filter(s => s.has_hardcoded_secret).length;
    const unpinnedMcps = mcpInv.filter(s => s.pinned === false).length;
    const brokenPathMcps = mcpInv.filter(s => s.path_valid === false).length;
    let healthPts = 3 - unpinnedMcps - brokenPathMcps - (secretMcps * 3);
    healthPts = clamp(healthPts, 0, 3);
    mcpEarned += healthPts;
    if (secretMcps > 0 || unpinnedMcps > 0 || brokenPathMcps > 0) {
      mcpNotes.push(`${unpinnedMcps} unpinned, ${brokenPathMcps} broken, ${secretMcps} secret`);
    } else {
      mcpNotes.push('healthy supply-chain');
    }
  } else {
    mcpNotes.push('no MCP servers');
  }
  mcpEarned = clamp(mcpEarned, 0, 15);

  // ── 3. Context & Memory Quality (max 20) ──────────────────────────
  let ctxEarned = 0;
  const ctxNotes = [];
  const gmd = manifest.global_gemini_md || {};
  const globalInst = instructionFiles.find(f => f.scope === 'global');

  if (gmd.found || globalInst) {
    const wc = gmd.word_count ?? globalInst?.word_count ?? 0;
    const estTokens = globalInst?.est_tokens ?? Math.round(wc * 1.33);
    if (wc >= 50 && estTokens <= 4000) {
      ctxEarned += 4;
      ctxNotes.push(`global MD (${wc}w)`);
    } else if (wc > 0) {
      ctxEarned += 2;
      ctxNotes.push(wc < 50 ? `thin global MD (${wc}w)` : `bloated global MD (${estTokens} tok)`);
    }

    const secs = (gmd.sections || globalInst?.sections || []).map(s => s.toLowerCase());
    const hasStyle = secs.some(s => /style|convention|format|rule/i.test(s));
    const hasTest = secs.some(s => /test|verif|check/i.test(s));
    const hasArchOrGuard = secs.some(s => /arch|struct|security|guard|never|do not|workflow/i.test(s));
    const secHits = (hasStyle ? 1 : 0) + (hasTest ? 1 : 0) + (hasArchOrGuard ? 1 : 0);
    ctxEarned += Math.min(secHits + (secs.length >= 2 && secHits === 0 ? 1 : 0), 3);
  }

  // Project context files
  const repos = manifest.repos || [];
  const repoInstCount = repos.filter(r =>
    r.gemini_md || r.claude_md || r.agents_md || (r.instruction_files && r.instruction_files.length > 0)
  ).length;
  const projCount = Math.max((manifest.project_gemini_mds || []).length, repoInstCount);
  if (projCount > 0) {
    ctxEarned += Math.min(projCount * 2, 4);
    ctxNotes.push(`${projCount} project context file(s)`);
  }

  // .geminiignore or multi-tier coverage
  const hasIgnore = repos.some(r => r._has_geminiignore || r.has_geminiignore);
  const tiersInUse = manifest.memory_tiers?.summary?.tiers_in_use || 0;
  if (hasIgnore) {
    ctxEarned += 2;
    ctxNotes.push('.geminiignore active');
  } else if (repos.length === 0 && tiersInUse >= 2) {
    ctxEarned += 2;
  }

  // Multi-tier memory hygiene
  if (tiersInUse >= 2) {
    ctxEarned += 3;
    ctxNotes.push(`${tiersInUse} memory tiers`);
  } else if (tiersInUse === 1) {
    ctxEarned += 1;
    ctxNotes.push('1 memory tier');
  }

  const memBloated = (manifest.memory_tiers?.private_projects || []).some(p => (p.memory_md?.word_count || 0) > 5000);
  if (manifest.memory_tiers && tiersInUse >= 1 && !memBloated && manifest.memory_tiers.autoMemory?.enabled !== null) {
    ctxEarned += 2;
  }

  // Zero broken refs & zero secrets across instruction files
  const anyInstPresent = Boolean(gmd.found || projCount > 0 || instructionFiles.length > 0);
  const brokenRefCount = instructionFiles.reduce((acc, f) => acc + (f.broken_refs?.length || 0), 0);
  const instSecretCount = instructionFiles.reduce((acc, f) => acc + (f.secret_hits?.length || 0), 0);
  if (anyInstPresent && brokenRefCount === 0 && instSecretCount === 0) {
    ctxEarned += 2;
  } else if (brokenRefCount > 0) {
    ctxNotes.push(`${brokenRefCount} broken path ref(s)`);
  }
  ctxEarned = clamp(ctxEarned, 0, 20);

  // ── 4. Skill & Workflow Automation (max 20) ───────────────────────
  let sklEarned = 0;
  const sklNotes = [];
  const primarySkills = geminiSkills.length > 0 ? geminiSkills : allSkills;
  if (primarySkills.length > 0) {
    let validSkillPoints = 0;
    let qualitySum = 0;
    for (const sk of primarySkills) {
      const hasDesc = Boolean(sk.description && String(sk.description).trim().length > 0);
      validSkillPoints += hasDesc ? 2 : 1;

      let q = 0;
      if (hasDesc && String(sk.description).trim().length >= 15) q += 0.35;
      if (sk.frontmatter_valid !== false) q += 0.15;
      if (sk._has_gotchas) q += 0.2;
      if (sk._has_validation) q += 0.2;
      if (!(sk.broken_local_refs && sk.broken_local_refs.length > 0) && !(sk.secret_hits && sk.secret_hits.length > 0)) {
        q += 0.1;
      }
      qualitySum += Math.min(1, q);
    }
    sklEarned += Math.min(Math.round(validSkillPoints), 6);
    const avgQuality = qualitySum / primarySkills.length;
    sklEarned += Math.round(avgQuality * 4);
    sklNotes.push(`${primarySkills.length} skill(s) (${Math.round(avgQuality * 100)}% quality)`);
  }

  // Lifecycle hooks
  if (flags.hookCount > 0 && !flags.hooksDisabled) {
    sklEarned += 4;
    sklNotes.push(`${flags.hookCount} hook(s)`);
  }

  // Custom agents & commands
  const agentCount = (manifest.agents || []).length +
    (manifest.claude?.agents || []).length +
    (manifest.opencode?.agents || []).length;
  const cmdCount = (manifest.commands?.count || 0) +
    (manifest.claude?.commands || []).length +
    (manifest.opencode?.commands || []).length;
  const workflowCount = agentCount + cmdCount;
  if (workflowCount >= 2) {
    sklEarned += 3;
    sklNotes.push(`${agentCount} agents, ${cmdCount} commands`);
  } else if (workflowCount === 1) {
    sklEarned += 2;
    sklNotes.push(`${workflowCount} agent/command`);
  }

  // Extensions & skill extraction health
  const extList = manifest.extensions?.extensions || [];
  const enablement = manifest.extensions?.enablement || {};
  const enabledExts = extList.filter(name => enablement[name]?.enabled !== false);
  if (enabledExts.length > 0) {
    sklEarned += Math.min(enabledExts.length, 2);
    sklNotes.push(`${enabledExts.length} active ext(s)`);
  }
  const extHealthOk = manifest.skill_extraction?.found
    ? (!manifest.skill_extraction.stale_lock && (manifest.skill_extraction.inbox?.skills?.length || 0) < 3)
    : enabledExts.length >= 3;
  if (extHealthOk) {
    sklEarned += 1;
  }
  sklEarned = clamp(sklEarned, 0, 20);

  // ── 5. Cross-Tool Hygiene & Consistency (max 10, ADAPTIVE) ────────
  let crossEarned = 0;
  const crossNotes = [];
  if (detectedTools.length === 1) {
    // Single-tool mode: score internal consistency (single-tool experts CAN reach 10/10!)
    if (hasAnyConfigSurface) {
      crossEarned += 4;
      crossNotes.push(`focused (${detectedTools[0]})`);
    }
    const hasShadowSkill = recs.some(r => r.rule_id === 'GCS-SKL-009');
    const hasShadowMcp = recs.some(r => r.rule_id === 'GCS-MCP-004');
    if ((primarySkills.length > 0 || mcpInv.length > 0) && !hasShadowSkill && !hasShadowMcp) {
      crossEarned += 3;
      crossNotes.push('no shadow conflicts');
    }
    const disabledExts = extList.length - enabledExts.length;
    const badFrontmatter = primarySkills.some(s => s.frontmatter_valid === false);
    if ((extList.length > 0 || primarySkills.length > 0 || hasRealPolicies) && disabledExts === 0 && !badFrontmatter) {
      crossEarned += 3;
      crossNotes.push('clean consistency');
    }
  } else if (detectedTools.length >= 2) {
    // Multi-tool mode: reward skill portability & instruction parity
    crossNotes.push(`${detectedTools.length} AI tools`);
    if (overlap.shared.length > 0) {
      crossEarned += Math.min(overlap.shared.length * 2, 4);
      crossNotes.push(`${overlap.shared.length} shared skill(s)`);
    } else if (allSkills.length > 0) {
      crossEarned += 2;
    }
    const hasDrift = recs.some(r => r.rule_id === 'GCS-MEM-007' || r.rule_id === 'GCS-MEM-008');
    if (hasAnyConfigSurface && !hasDrift) {
      crossEarned += 3;
      crossNotes.push('no rule drift');
    }
    const hasLockInOrShadow = recs.some(r => r.rule_id === 'GCS-SKL-008' || r.rule_id === 'GCS-MCP-004');
    if ((allSkills.length > 0 || mcpInv.length > 0 || detectedTools.length >= 2) && !hasLockInOrShadow) {
      crossEarned += 3;
    }
  } else {
    crossNotes.push('no tools detected');
  }
  crossEarned = clamp(crossEarned, 0, 10);

  // ── 6. Operational Adoption & Team Readiness (max 10) ─────────────
  let opsEarned = 0;
  const opsNotes = [];
  const convos = manifest.conversations || {};
  const toolSet = new Set(Object.keys(convos.tool_usage_top_20 || {}));
  for (const flav of [manifest.antigravity, manifest.antigravity_cli, manifest.antigravity_ide]) {
    for (const t of Object.keys(flav?.brain_intelligence?.tool_usage_top_20 || {})) {
      toolSet.add(t);
    }
  }
  const toolDivPts = Math.min(Math.floor(toolSet.size / 2), 4);
  opsEarned += toolDivPts;
  if (toolSet.size > 0) opsNotes.push(`${toolSet.size} tools used`);

  const totalSessions = (convos.total_sessions || 0) +
    (manifest.antigravity?.brain_conversations || 0) +
    (manifest.antigravity_cli?.brain_conversations || 0) +
    (manifest.antigravity_ide?.brain_conversations || 0);
  const sessPts = Math.min(Math.floor(totalSessions / 3), 3);
  opsEarned += sessPts;
  if (totalSessions > 0) opsNotes.push(`${totalSessions} sessions`);

  let teamPts = 0;
  const hasExplicitModel = Boolean(manifest.settings?.model?.name || manifest._raw_settings?.model?.name);
  if (hasExplicitModel) teamPts += 1;
  if (projCount > 0 || repos.some(r => r.gemini_config || r.claude_config || r.cursor_config)) teamPts += 1;
  if (manifest.admin_policies?.found || manifest.agents_hub?.found || repos.length >= 2) teamPts += 1;
  // Also allow active power users with high session volume + explicit config to reach 3/3
  if (teamPts < 3 && hasAnyConfigSurface && totalSessions >= 10 && hasExplicitModel) teamPts = Math.min(3, teamPts + 1);
  opsEarned += Math.min(teamPts, 3);
  opsEarned = clamp(opsEarned, 0, 10);

  const breakdown = {
    security_policy: {
      earned: secEarned,
      max: 25,
      label: 'Security & Policy Hygiene',
      detail: secNotes.join(', ') || 'not configured',
    },
    mcp_governance: {
      earned: mcpEarned,
      max: 15,
      label: 'MCP Health & Governance',
      detail: mcpNotes.join(', ') || 'none',
    },
    context_memory: {
      earned: ctxEarned,
      max: 20,
      label: 'Context & Memory Quality',
      detail: ctxNotes.join(', ') || 'not configured',
    },
    skill_workflow: {
      earned: sklEarned,
      max: 20,
      label: 'Skill & Workflow Automation',
      detail: sklNotes.join(', ') || 'not configured',
    },
    cross_tool: {
      earned: crossEarned,
      max: 10,
      label: 'Cross-Tool Hygiene',
      detail: crossNotes.join(', ') || 'none',
    },
    ops_readiness: {
      earned: opsEarned,
      max: 10,
      label: 'Operational & Team Readiness',
      detail: opsNotes.join(', ') || 'no sessions',
    },
  };

  const score = Object.values(breakdown).reduce((sum, d) => sum + d.earned, 0);
  const topLiftActions = computeTopLiftActions(recs, breakdown);

  return {
    score,
    total: score, // Backward compatibility with v3 consumers (dashboard/TUI/CLI)
    max: SCORE_MAX,
    percentage: score,
    version: SCORE_VERSION,
    breakdown,
    top_lift_actions: topLiftActions,
  };
}

function computeTopLiftActions(recs, breakdown) {
  if (Array.isArray(recs) && recs.length > 0) {
    const sevRank = { critical: 3, warning: 2, info: 1 };
    const seen = new Set();
    return recs
      .filter(r => (r.impact_points || 0) > 0)
      .sort((a, b) => {
        const diff = (b.impact_points || 0) - (a.impact_points || 0);
        if (diff !== 0) return diff;
        return (sevRank[b.severity] || 0) - (sevRank[a.severity] || 0);
      })
      .filter(r => {
        const key = r.rule_id || r.title;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, 5)
      .map(r => ({
        title: r.title,
        rule_id: r.rule_id || null,
        potential_points: r.impact_points,
        category: r.category,
        severity: r.severity,
      }));
  }

  // Fallback when called without advisory: suggest closing largest dimension gaps
  const hints = {
    security_policy: { title: 'Configure safety policy rules & disable YOLO mode', rule_id: 'GCS-POL-001' },
    mcp_governance: { title: 'Add MCP allowlist and per-server tool filtering', rule_id: 'GCS-MCP-001' },
    context_memory: { title: 'Author structured global & project GEMINI.md files', rule_id: 'GCS-MEM-001' },
    skill_workflow: { title: 'Add validated SKILL.md workflows and lifecycle hooks', rule_id: 'GCS-OPS-004' },
    cross_tool: { title: 'Align skills & instruction files across AI tools', rule_id: 'GCS-MEM-007' },
    ops_readiness: { title: 'Set explicit model and add project-scoped configs', rule_id: 'GCS-OPS-003' },
  };
  return Object.entries(breakdown)
    .map(([category, d]) => ({
      title: hints[category]?.title || `Improve ${d.label}`,
      rule_id: hints[category]?.rule_id || null,
      potential_points: d.max - d.earned,
      category,
    }))
    .filter(a => a.potential_points > 0)
    .sort((a, b) => b.potential_points - a.potential_points)
    .slice(0, 5);
}

module.exports = {
  SCORE_VERSION,
  SCORE_MAX,
  computeScore,
  computeSkillOverlap,
  listDetectedTools,
  getSecurityFlags,
  getMcpInventory,
  ruleDeniesDestructive,
  ruleCoversYoloDeny,
};
