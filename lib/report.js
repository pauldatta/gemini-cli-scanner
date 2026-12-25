/** Markdown report generator + re-exported maturity scorer (v4.0).
 * Pure functions — zero I/O, zero external deps.
 */
'use strict';

const {
  computeScore,
  computeSkillOverlap,
  listDetectedTools,
  getSecurityFlags,
  getMcpInventory,
} = require('./scoring');

function escapeMdCell(val) {
  if (val === null || val === undefined) return '';
  return String(val)
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

function isAutoCreatedSkill(extraction, name) {
  const auto = extraction?.auto_created_names;
  if (!auto) return false;
  if (Array.isArray(auto)) return auto.includes(name);
  if (typeof auto.has === 'function') return auto.has(name);
  return false;
}

function formatScoreValue(score) {
  const val = score?.score ?? score?.total ?? 0;
  const max = score?.max || 100;
  return { val, max, pct: max > 0 ? Math.round((val / max) * 100) : 0 };
}

function generateReport(manifest) {
  const m = manifest || {};
  const L = [];
  const score = m.sophistication_score || computeScore(m, m.advisory);
  const { val: scoreVal, max: scoreMax, pct: scorePct } = formatScoreValue(score);
  const advisory = m.advisory || null;
  const mat = advisory?.maturity || {};
  const detectedTools = listDetectedTools(m);
  const mcpInv = getMcpInventory(m);
  const secFlags = getSecurityFlags(m);

  L.push('# AI Coding Environment Scan Report');
  L.push('');
  L.push(`**Scan Date:** ${m.scan_timestamp || 'N/A'}${m.scanner_version ? `  |  **Scanner:** v${m.scanner_version}` : ''}`);

  // Prominent banner when Gemini CLI is not installed
  if (m.gemini_cli_installed === false) {
    L.push('');
    L.push('> ⚠️ **Gemini CLI is not installed** — `~/.gemini` directory was not found.');
    L.push('>');
    L.push('> Install it: [google-gemini/gemini-cli](https://github.com/google-gemini/gemini-cli)');
    L.push('>');
    L.push('> This report contains partial results from other detected AI tools and scanned repos.');
    L.push('');
  }

  // ── Executive Summary ──────────────────────────────────────────────
  const critCount = advisory?.summary?.critical ?? 0;
  const warnCount = advisory?.summary?.warnings ?? advisory?.summary?.warning ?? 0;
  const infoCount = advisory?.summary?.info ?? 0;
  const instFiles = Array.isArray(m.instruction_files) ? m.instruction_files : [];
  const startupTokens = instFiles
    .filter(f => f.scope === 'global' || f.scope === 'private_memory')
    .reduce((acc, f) => acc + (f.est_tokens ?? Math.round((f.word_count || 0) * 1.33)), 0);

  L.push('\n## Executive Summary\n');
  L.push('| Metric | Value |', '|:---|:---|');
  L.push(`| **Maturity Score** | **${scoreVal}/${scoreMax}** (${scorePct}%)${mat.label ? ` — ${mat.emoji || ''} ${mat.label}` : ''} |`);
  if (mat.capped && mat.cap_reason) {
    L.push(`| **Tier Cap** | 🔴 ${escapeMdCell(mat.cap_reason)} |`);
  }
  if (advisory) {
    L.push(`| **Advisory Findings** | 🔴 ${critCount} critical · ⚠️ ${warnCount} warnings · ℹ️ ${infoCount} info |`);
  }
  L.push(`| **Detected AI Tools** | ${detectedTools.length ? escapeMdCell(detectedTools.join(', ')) : 'None'} |`);
  L.push(`| **MCP Servers / Skills** | ${mcpInv.length} MCP server(s) · ${(m.skills || []).length} Gemini skill(s) |`);
  if (startupTokens > 0) {
    L.push(`| **Startup Context Tax** | ~${startupTokens.toLocaleString()} est. tokens |`);
  }

  // ── Maturity Score Breakdown ───────────────────────────────────────
  L.push(`\n## Maturity Score: ${scoreVal}/${scoreMax}\n`);
  const breakdown = score.breakdown || {};
  const breakdownEntries = Object.entries(breakdown);
  const isV4Breakdown = breakdownEntries.length > 0 && typeof breakdownEntries[0][1] === 'object' && breakdownEntries[0][1] !== null;

  if (isV4Breakdown) {
    L.push('| Dimension | Earned | Max | Details |', '|:---|---:|---:|:---|');
    for (const [k, d] of breakdownEntries) {
      const label = d.label || k.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
      L.push(`| ${escapeMdCell(label)} | ${d.earned ?? 0} | ${d.max ?? 0} | ${escapeMdCell(d.detail || '')} |`);
    }
  } else {
    L.push('| Category | Score |', '|:---|---:|');
    for (const [k, v] of breakdownEntries) {
      L.push(`| ${escapeMdCell(k.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()))} | ${v} |`);
    }
  }

  // Top Score-Lift Actions
  if (Array.isArray(score.top_lift_actions) && score.top_lift_actions.length > 0) {
    L.push('\n### 🚀 Top Score-Lift Actions\n');
    L.push('| Action | Rule | Est. Lift |', '|:---|:---|---:|');
    for (const a of score.top_lift_actions) {
      L.push(`| ${escapeMdCell(a.title)} | ${a.rule_id ? `\`${escapeMdCell(a.rule_id)}\`` : '—'} | +${a.potential_points} pts |`);
    }
  }

  // ── Scan Diff / Delta ──────────────────────────────────────────────
  if (m.diff) {
    const d = m.diff;
    const sign = (n) => (n > 0 ? `+${n}` : String(n ?? 0));
    L.push('\n## 📈 Scan Diff (vs Baseline)\n');
    L.push(`- **Baseline:** ${d.baseline_timestamp || 'unknown'} (v${d.baseline_version || '?'}) → **Current:** ${d.current_timestamp || m.scan_timestamp || 'now'}`);
    L.push(`- **Score Delta:** ${d.score_before ?? '?'} → ${d.score_after ?? '?'} (**${sign(d.score_delta)}**)`);
    if (d.tier_before || d.tier_after) L.push(`- **Tier:** ${d.tier_before || '?'} → ${d.tier_after || '?'}`);
    if (d.critical_delta !== undefined || d.warnings_delta !== undefined) {
      L.push(`- **Findings Delta:** Critical ${sign(d.critical_delta)}, Warnings ${sign(d.warnings_delta)}`);
    }
    if (d.tools_added?.length) L.push(`- **Tools Added:** ${d.tools_added.join(', ')}`);
    if (d.tools_removed?.length) L.push(`- **Tools Removed:** ${d.tools_removed.join(', ')}`);
    if (d.skills_added?.length) L.push(`- **Skills Added:** ${d.skills_added.join(', ')}`);
    if (d.skills_removed?.length) L.push(`- **Skills Removed:** ${d.skills_removed.join(', ')}`);
    if (d.mcp_added?.length) L.push(`- **MCP Servers Added:** ${d.mcp_added.join(', ')}`);
    if (d.mcp_removed?.length) L.push(`- **MCP Servers Removed:** ${d.mcp_removed.join(', ')}`);
    if (d.findings_resolved?.length) L.push(`- **Resolved Findings (${d.findings_resolved.length}):** ${d.findings_resolved.slice(0, 5).map(f => typeof f === 'string' ? f : (f.title || f.rule_id)).join('; ')}`);
    if (d.findings_new?.length) L.push(`- **New Findings (${d.findings_new.length}):** ${d.findings_new.slice(0, 5).map(f => typeof f === 'string' ? f : (f.title || f.rule_id)).join('; ')}`);
  }

  // ── Security, Policy & Hooks Posture ───────────────────────────────
  const parsedRules = m.policies?.parsed_rules || [];
  const secFindings = Array.isArray(m.security_findings) ? m.security_findings : [];
  if (m.gemini_cli_installed !== false || secFindings.length > 0) {
    L.push('\n## 🛡️ Security, Policy & Hooks Posture\n');
    L.push('| Control | Status |', '|:---|:---|');
    L.push(`| Policy Engine Rules | ${parsedRules.length > 0 ? `✅ ${parsedRules.length} rule(s)` : (m.policies?.found ? '⚠️ Policy dir present (0 rules)' : '❌ None configured')} |`);
    L.push(`| Admin Policies | ${m.admin_policies?.found ? `✅ ${m.admin_policies.rule_count || 0} rule(s)` : '— Not detected'} |`);
    L.push(`| YOLO Mode | ${secFlags.yoloDisabled ? '✅ Disabled' : '⚠️ Enabled (verify deny safeguards)'} |`);
    L.push(`| Permanent Tool Approval | ${secFlags.autoAccept ? '⚠️ Enabled' : '✅ Disabled'} |`);
    L.push(`| MCP Allowlist | ${secFlags.hasMcpAllowlist ? '✅ Configured' : '— Not configured'} |`);
    const hooksEvents = m.settings?.hooks_summary?.events || [];
    L.push(`| Lifecycle Hooks | ${secFlags.hookCount > 0 && !secFlags.hooksDisabled ? `✅ ${secFlags.hookCount} hook(s)${hooksEvents.length ? ` (${escapeMdCell(hooksEvents.join(', '))})` : ''}` : (secFlags.hooksDisabled ? '⚠️ Globally disabled' : '— None')} |`);
    const modelName = m.settings?.model?.name || m._raw_settings?.model?.name;
    L.push(`| Explicit Model | ${modelName ? `\`${escapeMdCell(modelName)}\`` : 'Default routing'} |`);

    if (secFindings.length > 0) {
      L.push(`\n### 🔐 Security Findings (${secFindings.length})\n`);
      L.push('| Severity | Rule | Source | Detail |', '|:---|:---|:---|:---|');
      for (const f of secFindings) {
        const icon = f.severity === 'critical' ? '🔴' : f.severity === 'warning' ? '⚠️' : 'ℹ️';
        L.push(`| ${icon} ${escapeMdCell(f.severity || 'warning')} | \`${escapeMdCell(f.rule_id || 'GCS-SEC')}\` | ${escapeMdCell(f.server || f.target_path || f.source || f.tool || '')} | ${escapeMdCell(f.detail || '')} |`);
      }
    }
  }

  // ── MCP Servers & Health ───────────────────────────────────────────
  const mcp = m.settings?.mcp_servers || {};
  const mcpHeaderCount = mcpInv.length || Object.keys(mcp).length;
  L.push(`\n## MCP Servers (${mcpHeaderCount})\n`);
  if (Array.isArray(m.mcp_inventory) && m.mcp_inventory.length > 0) {
    L.push('| Server | Tool | Scope | Transport | Command | Pinned | Path | Secrets |', '|:---|:---|:---|:---|:---|:---|:---|:---|');
    for (const s of m.mcp_inventory) {
      const scope = s.scope === 'repo' && s.repo ? `repo:${s.repo}` : (s.scope || 'global');
      const pinned = s.pinned === false ? '⚠️ No' : '✅ Yes';
      const pathOk = s.path_valid === false ? '❌ Broken' : s.path_valid === true ? '✅ OK' : '—';
      const sec = s.has_hardcoded_secret ? '🔴 Exposed' : '✅ Clean';
      L.push(`| **${escapeMdCell(s.name)}** | ${escapeMdCell(s.tool || '')} | ${escapeMdCell(scope)} | ${escapeMdCell(s.transport || 'unknown')} | \`${escapeMdCell(s.command || 'N/A')}\` | ${pinned} | ${pathOk} | ${sec} |`);
    }
  } else {
    for (const [n, c] of Object.entries(mcp)) {
      L.push(`- **${n}** — \`${c.command || 'N/A'}\``);
    }
  }

  // ── Gemini Skills ──────────────────────────────────────────────────
  const skills = m.skills || [];
  const extraction = m.skill_extraction;
  L.push(`\n## Gemini Skills (${skills.length})\n`);
  if (extraction?.found) {
    L.push('| Skill | Origin | Lint | Description |', '|:---|:---|:---|:---|');
    for (const s of skills) {
      const origin = isAutoCreatedSkill(extraction, s.name) ? '🤖 Auto' : '✍️ User';
      const hasLintWarn = !s.description || s.frontmatter_valid === false || (s.broken_local_refs?.length > 0) || (s.secret_hits?.length > 0);
      const lint = hasLintWarn ? '⚠️ Review' : '✅ OK';
      L.push(`| **${escapeMdCell(s.name)}** | ${origin} | ${lint} | ${escapeMdCell((s.description || '').slice(0, 80))} |`);
    }
    if (extraction.inbox?.skills?.length) {
      L.push(`\n### 📥 Inbox (${extraction.inbox.skills.length} awaiting approval)\n`);
      for (const isk of extraction.inbox.skills) L.push(`- **${isk.name}** — Awaiting review`);
    }
    L.push('\n### 📊 Extraction Activity\n');
    const lastRunTs = extraction.last_run ? Date.parse(extraction.last_run) : NaN;
    L.push(`- **Last run:** ${Number.isFinite(lastRunTs) ? new Date(lastRunTs).toISOString().slice(0, 10) : 'Never'}`);
    L.push(`- **Total runs:** ${extraction.total_runs || 0}`);
    L.push(`- **Skills created:** ${(extraction.skills_created || []).length}`);
    L.push(`- **Sessions processed:** ${extraction.sessions_processed || 0}`);
    if (extraction.stale_lock) L.push('- ⚠️ **Stale extraction lock detected** — may indicate a crashed run');
  } else {
    for (const s of skills) L.push(`- **${s.name}** — ${s.description || ''}`);
  }

  // ── Claude Code Skills ─────────────────────────────────────────────
  if (m.claude?.found) {
    const cs = m.claude.skills || [];
    L.push(`\n## Claude Code Skills (${cs.length})\n`);
    for (const s of cs) L.push(`- **${s.name}** — ${s.description || ''}`);
  }

  // ── Custom Agents & Commands ───────────────────────────────────────
  if (m.agents?.length) {
    L.push(`\n## Custom Agents (${m.agents.length})\n`);
    for (const a of m.agents) L.push(`- **${a.name}** (${a.source || 'gemini'}) — ${a.description || ''}`);
  }
  if (m.commands?.count > 0) {
    L.push(`\n## Custom Commands (${m.commands.count})\n`);
    L.push((m.commands.names || []).map(n => `- \`/${n}\``).join('\n'));
  }

  // ── Extensions ─────────────────────────────────────────────────────
  const ext = m.extensions || {};
  L.push(`\n## Extensions (${(ext.extensions || []).length})\n`);
  for (const e of (ext.extensions || [])) {
    const en = ext.enablement?.[e] || {};
    L.push(`- ${en.enabled !== false ? '✅' : '❌'} **${e}**`);
  }

  // ── Conversation Intelligence ──────────────────────────────────────
  const convos = m.conversations || {};
  if (convos.found) {
    L.push('\n## Conversation Intelligence\n');
    L.push(`- **Sessions:** ${convos.total_sessions || 0}`);
    const ts = convos.timespan || {};
    if (ts.earliest) L.push(`- **Timespan:** ${ts.earliest.slice(0, 10)} → ${(ts.latest || '').slice(0, 10)}`);
    const tok = convos.total_tokens || {};
    L.push(`- **Total Tokens:** ${Object.values(tok).reduce((a, b) => a + b, 0).toLocaleString()}\n`);
    L.push('### Top Tools\n| Tool | Calls |\n|:---|---:|');
    for (const [t, c] of Object.entries(convos.tool_usage_top_20 || {}).sort((a, b) => b[1] - a[1])) {
      L.push(`| \`${escapeMdCell(t)}\` | ${c} |`);
    }
    L.push('\n### Models Used\n');
    for (const [mo, c] of Object.entries(convos.models_used || {})) L.push(`- \`${mo}\`: ${c} turns`);
  }

  // ── Suggested Skills ───────────────────────────────────────────────
  const suggestions = m.suggested_skills || [];
  if (suggestions.length) {
    const strong = suggestions.filter(s => s.evidence_strength !== 'weak');
    const weak = suggestions.filter(s => s.evidence_strength === 'weak');
    if (strong.length) {
      L.push(`\n## 💡 Suggested Skills (${strong.length})\n`);
      L.push('These skills were identified from your environment, tool workflows, and conversation patterns.\n');
      for (const s of strong) {
        const badge = s.source === 'deterministic' ? ' *(offline deterministic)*' : (s.model_used ? ` *(generated by ${s.model_used})*` : '');
        L.push(`### \`${s.name || ''}\`${badge}\n`);
        L.push(`**Description:** ${s.description || ''}\n`);
        L.push(`**Rationale:** ${s.rationale || ''}\n`);
        if (s.install_path) L.push(`**Install Path:** \`${s.install_path}\`\n`);
        if (s.lint && !s.lint.passed) {
          L.push(`> ⚠️ Template lint notes: ${s.lint.warnings.join('; ')}\n`);
        }
        if (s.skill_template) {
          const fence = s.skill_template.includes('```') ? '````' : '```';
          L.push(`${fence}markdown\n${s.skill_template}\n${fence}\n`);
        }
      }
    }
    if (weak.length) {
      L.push(`\n## 📊 Emerging Patterns (${weak.length})\n`);
      L.push('These patterns were detected but need more repetition before skill generation.\n');
      L.push('| Pattern | Occurrences | Next Steps |', '|:---|:---|:---|');
      for (const s of weak) {
        L.push(`| ${escapeMdCell(s.description || 'Pattern detected')} | ${escapeMdCell(s.rationale || '')} | Continue workflow — skill will auto-generate |`);
      }
      L.push('\n> 💡 **Tip:** Run `/memory` in the CLI to see what the extraction agent has found.');
    }
  }

  // ── Memory Architecture & Instruction File Audit ───────────────────
  const mem = m.memory_tiers;
  if (mem || instFiles.length > 0) {
    L.push('\n## 🧠 Memory Architecture\n');
    if (mem) {
      L.push('| Tier | Status | Words | Files |', '|:---|:---|---:|---:|');
      const globalFound = Boolean(mem.global?.found);
      const globalWords = mem.global?.word_count || 0;
      L.push(`| Global Personal | ${globalFound ? '✅ Active' : '— Not configured'} | ${globalWords} | ${globalFound ? 1 : 0} |`);
      L.push(`| Extension Context | ${mem.extension_context?.detected ? '✅ Detected' : '— Not detected'} | — | — |`);
      const projMds = m.project_gemini_mds || [];
      const projWords = projMds.reduce((a, p) => a + (p.word_count || 0), 0);
      L.push(`| Project Shared | ${projMds.length ? `✅ Active (${projMds.length} repos)` : '— None'} | ${projWords} | ${projMds.length} |`);
      const privProjs = (mem.private_projects || []).filter(p => p.memory_md?.found || p.sibling_files?.length);
      const privWords = (mem.private_projects || []).reduce((a, p) => a + (p.memory_md?.word_count || 0), 0);
      const privFiles = (mem.private_projects || []).reduce((a, p) => a + (p.total_files || 0), 0);
      L.push(`| Private Project | ${privProjs.length ? `✅ Active (${privProjs.length} projects)` : '— None'} | ${privWords} | ${privFiles} |`);
      L.push('');
      L.push(`**Auto-Memory:** ${mem.autoMemory?.enabled === true ? 'Enabled' : mem.autoMemory?.enabled === false ? 'Disabled' : 'Not configured'}`);
      // Fixed: include Project Shared words & files in total footprint so total matches table!
      const totalWords = (mem.summary?.total_memory_words || 0) + projWords;
      const totalFiles = (mem.summary?.total_memory_files || 0) + projMds.length;
      L.push(`**Total memory footprint:** ${totalWords.toLocaleString()} words across ${totalFiles} file(s) (~${Math.round(totalWords * 1.33).toLocaleString()} est. tokens)`);
    }

    if (instFiles.length > 0) {
      L.push(`\n### 📄 Instruction File Audit (${instFiles.length})\n`);
      L.push('| File | Scope | Tool | Words | Est. Tokens | Issues |', '|:---|:---|:---|---:|---:|:---|');
      for (const f of instFiles) {
        const issues = [];
        if (f.secret_hits?.length) issues.push(`🔴 ${f.secret_hits.length} secret(s)`);
        if (f.broken_refs?.length) issues.push(`⚠️ ${f.broken_refs.length} broken ref(s)`);
        const estTok = f.est_tokens ?? Math.round((f.word_count || 0) * 1.33);
        if (estTok > 2500) issues.push('⚠️ bloated');
        L.push(`| \`${escapeMdCell(f.rel_path || f.kind || 'file')}\` | ${escapeMdCell(f.scope || '')} | ${escapeMdCell(f.tool || '')} | ${f.word_count || 0} | ${estTok.toLocaleString()} | ${issues.length ? issues.join(', ') : '✅ Clean'} |`);
      }
    }
  }

  // ── Code Repositories ──────────────────────────────────────────────
  const repos = m.repos || [];
  if (repos.length) {
    L.push(`\n## Code Repositories (${repos.length})\n`);
    for (const r of repos) {
      L.push(`### 📁 ${r.name}\n`);
      if (r.path) L.push(`\`${r.path}\`\n`);
      if (r.stack?.length) L.push(`- **Stack:** ${r.stack.join(', ')}`);
      if (r._has_geminiignore || r.has_geminiignore) L.push('- **Context Filter:** ✅ `.geminiignore` present');
      if (r.gemini_md) L.push(`- **GEMINI.md** — ${r.gemini_md.word_count} words, sections: ${(r.gemini_md.sections || []).join(', ')}`);
      if (r.claude_md) L.push(`- **CLAUDE.md** — ${r.claude_md.word_count} words, sections: ${(r.claude_md.sections || []).join(', ')}`);
      if (r.agents_md) L.push(`- **AGENTS.md** — ${r.agents_md.word_count || 0} words`);
      if (r.cursor_config) L.push('- **Cursor Config** — detected');
      if (r.copilot_config) L.push('- **GitHub Copilot Instructions** — detected');
      const gc = r.gemini_config || {};
      if (gc.mcp_details) {
        for (const [mname, md] of Object.entries(gc.mcp_details)) {
          const argsStr = md.args?.length ? ` (${md.args.slice(0, 3).join(' ')})` : '';
          L.push(`  - 🔌 \`${mname}\` — \`${md.command}\`${argsStr}`);
        }
      }
      if (gc.skills) {
        for (const sk of gc.skills) L.push(`  - 🎯 Skill: **${sk.name}**${sk.description ? ` — ${sk.description.slice(0, 100)}` : ''}`);
      }
      if (gc.agents?.length && typeof gc.agents[0] === 'object') {
        for (const ag of gc.agents) {
          const detail = ag.model ? ` (${ag.model})` : '';
          L.push(`  - 🤖 Agent: **${ag.name}**${detail}${ag.description ? ` — ${ag.description.slice(0, 80)}` : ''}`);
        }
      }
      L.push('');
    }
  }

  // ── AI Tool Ecosystem ──────────────────────────────────────────────
  const ANTIGRAVITY_FLAVORS = [
    { key: 'antigravity_desktop', label: 'Antigravity Desktop', data: m.antigravity },
    { key: 'antigravity_cli', label: 'Antigravity CLI', data: m.antigravity_cli },
    { key: 'antigravity_ide', label: 'Antigravity IDE', data: m.antigravity_ide },
  ];
  const ecosystemTools = [
    ...ANTIGRAVITY_FLAVORS,
    { key: 'jetski', label: 'Jetski', data: m.jetski },
    { key: 'agents_hub', label: 'Agents Hub (~/.agents)', data: m.agents_hub },
    { key: 'cursor', label: 'Cursor', data: m.cursor },
    { key: 'codex', label: 'Codex CLI', data: m.codex },
    { key: 'copilot', label: 'GitHub Copilot', data: m.copilot },
    { key: 'cline_roo', label: 'Cline / Roo Code', data: m.cline_roo },
    { key: 'zed', label: 'Zed', data: m.zed },
    { key: 'aider', label: 'Aider', data: m.aider },
    { key: 'continue_dev', label: 'Continue', data: m.continue_dev },
    { key: 'windsurf', label: 'Windsurf', data: m.windsurf },
    { key: 'jetbrains', label: 'JetBrains AI', data: m.jetbrains },
    { key: 'opencode', label: 'OpenCode', data: m.opencode },
  ].filter(t => t.data?.found);

  if (ecosystemTools.length || m.claude?.found) {
    L.push('\n## 🧰 AI Tool Ecosystem\n');
    L.push('| Tool | Status | Skills | Details |', '|:---|:---|---:|:---|');
    if (m.gemini_cli_installed === false) {
      L.push('| Gemini CLI | ❌ Not installed | 0 | Install: [gemini-cli](https://github.com/google-gemini/gemini-cli) |');
    } else {
      L.push(`| Gemini CLI | ✅ Installed | ${(m.skills || []).length} | Primary environment |`);
    }
    if (m.claude?.found) {
      const cParts = [];
      if (m.claude.claude_mds?.length) cParts.push(`${m.claude.claude_mds.length} CLAUDE.md`);
      if (m.claude.mcp_servers?.length) cParts.push(`${m.claude.mcp_servers.length} MCP`);
      if (m.claude.agents?.length) cParts.push(`${m.claude.agents.length} agents`);
      L.push(`| Claude Code | ✅ Found | ${(m.claude.skills || []).length} | ${escapeMdCell(cParts.join(', ') || 'Configured')} |`);
    }
    for (const t of ecosystemTools) {
      const skillCount = (t.data.skills || []).length;
      let details = '';
      if (t.key.startsWith('antigravity_')) {
        const parts = [];
        if (t.data.brain_conversations) parts.push(`${t.data.brain_conversations} brain sessions`);
        if (t.data.mcp_servers?.length) parts.push(`${t.data.mcp_servers.length} MCP servers`);
        if (t.data.knowledge_items) parts.push(`${t.data.knowledge_items} knowledge items`);
        if (t.data.plugins?.length) parts.push(`${t.data.plugins.length} plugins`);
        if (t.data.history_entries) parts.push(`${t.data.history_entries} history entries`);
        details = parts.join(', ');
      } else if (t.key === 'jetbrains') {
        details = t.data.rules?.length ? `${t.data.rules.length} rules` : 'No rules configured';
      } else if (t.key === 'opencode') {
        const parts = [];
        if (t.data.agents?.length) parts.push(`${t.data.agents.length} agents`);
        if (t.data.commands?.length) parts.push(`${t.data.commands.length} commands`);
        if (t.data.custom_tools?.length) parts.push(`${t.data.custom_tools.length} custom tools`);
        if (t.data.config?.mcp_servers?.length) parts.push(`${t.data.config.mcp_servers.length} MCP servers`);
        if (t.data.agents_md) parts.push('AGENTS.md');
        details = parts.join(', ') || 'Configured';
      } else {
        const parts = [];
        if (t.data.mcp_servers?.length) parts.push(`${t.data.mcp_servers.length} MCP servers`);
        if (t.data.rules?.length) parts.push(`${t.data.rules.length} rules`);
        if (t.data.agents_md) parts.push('AGENTS.md');
        details = parts.join(', ') || 'Configured';
      }
      L.push(`| ${escapeMdCell(t.label)} | ✅ Found | ${skillCount} | ${escapeMdCell(details)} |`);
    }

    // Brain intelligence — per-flavor
    for (const flav of ANTIGRAVITY_FLAVORS) {
      const brainI = flav.data?.brain_intelligence;
      if (!brainI || !brainI.total_steps) continue;
      L.push(`\n### 🧠 ${flav.label} — Brain Intelligence\n`);
      L.push(`- **Conversations parsed:** ${brainI.conversations_parsed} / ${flav.data.brain_conversations}`);
      const bts = brainI.timespan || {};
      if (bts.earliest) L.push(`- **Timespan:** ${bts.earliest.slice(0, 10)} → ${(bts.latest || '').slice(0, 10)}`);
      L.push(`- **Total steps:** ${brainI.total_steps.toLocaleString()}`);
      L.push(`- **User prompts:** ${brainI.user_prompt_count}`);
      const arts = brainI.artifacts || {};
      L.push(`- **Artifacts:** ${arts.md || 0} markdown, ${arts.json || 0} JSON, ${arts.other || 0} other\n`);
      if (Object.keys(brainI.tool_usage_top_20 || {}).length) {
        L.push('| Tool | Calls |', '|:---|---:|');
        for (const [t, c] of Object.entries(brainI.tool_usage_top_20 || {})) L.push(`| \`${escapeMdCell(t)}\` | ${c} |`);
      }
    }

    // Antigravity CLI specifics
    const cli = m.antigravity_cli;
    if (cli?.found) {
      if (cli.plugins?.length) {
        L.push(`\n### 🔌 Antigravity CLI Plugins (${cli.plugins.length})\n`);
        for (const p of cli.plugins) L.push(`- **${p}**`);
      }
      if (cli.import_manifest) {
        const im = cli.import_manifest;
        L.push('\n### 📦 Gemini CLI Migration\n');
        L.push(`Imported ${im.imports?.length || 0} extensions from Gemini CLI.\n`);
        L.push('| Extension | Components |', '|:---|:---|');
        for (const imp of (im.imports || [])) {
          L.push(`| ${escapeMdCell(imp.name)} | ${escapeMdCell((imp.components || []).join(', '))} |`);
        }
      }
      if (cli.settings) {
        L.push('\n### ⚙️ CLI Settings\n');
        L.push(`- **Model:** ${cli.settings.model || 'default'}`);
        L.push(`- **Color scheme:** ${cli.settings.colorScheme || 'default'}`);
        L.push(`- **Trusted workspaces:** ${cli.settings.trustedWorkspaces || 0}`);
        L.push(`- **Permission rules:** ${cli.settings.permissionRules || 0}`);
      }
    }

    // Cross-tool skill overlap
    const overlap = computeSkillOverlap(m);
    if (overlap.shared.length) {
      L.push(`\n### 🔄 Cross-Tool Skill Overlap (${overlap.shared.length} shared)\n`);
      for (const s of overlap.shared) L.push(`- **${s.name}** — found in: ${s.sources.join(', ')}`);
    }
    if (overlap.unique.length) {
      L.push('\n### 🎯 Unique Skills by Tool\n');
      const bySource = Object.create(null);
      for (const s of overlap.unique) {
        if (!bySource[s.source]) bySource[s.source] = [];
        bySource[s.source].push(s.name);
      }
      for (const [src, names] of Object.entries(bySource)) {
        L.push(`- **${src}** (${names.length}): ${names.join(', ')}`);
      }
    }
    L.push(`\n> **Total unique skills across all tools:** ${overlap.total}`);
  }

  // ── Best Practices Advisory ────────────────────────────────────────
  if (advisory && advisory.recommendations?.length) {
    L.push('\n## 🩺 Best Practices Advisory\n');
    L.push(`**Maturity Rating:** ${mat.emoji || ''} **${mat.label || 'N/A'}** (${mat.score ?? scoreVal}/${mat.max ?? scoreMax})${mat.capped ? ` — *${mat.cap_reason}*` : ''}\n`);
    L.push('| Metric | Count |', '|:---|---:|');
    L.push(`| Critical | ${critCount} |`);
    L.push(`| Warnings | ${warnCount} |`);
    L.push(`| Info | ${infoCount} |`);
    L.push(`| **Total** | **${advisory.summary?.total ?? advisory.recommendations.length}** |`);

    const SEVERITY_ICON = { critical: '🔴', warning: '⚠️', info: 'ℹ️' };
    const CATEGORY_LABEL = {
      security_hygiene: 'Security & Secret Hygiene',
      policy_hygiene: 'Policy Hygiene',
      mcp_governance: 'MCP Governance',
      gemini_md_quality: 'GEMINI.md Quality',
      memory_architecture: 'Memory & Instruction Audit',
      skills_optimization: 'Skills Optimization & Linting',
      settings_optimization: 'Settings Optimization',
      hooks_utilization: 'Hooks Utilization',
      extension_health: 'Extension Health',
      context_architecture: 'Context Architecture',
    };

    for (const [category, recs] of Object.entries(advisory.by_category || {})) {
      L.push(`\n### ${CATEGORY_LABEL[category] || category}\n`);
      for (const r of recs) {
        const ruleTag = r.rule_id ? ` \`${r.rule_id}\`` : '';
        const liftTag = r.impact_points > 0 ? ` *(+${r.impact_points} pts)*` : '';
        L.push(`#### ${SEVERITY_ICON[r.severity] || ''} ${r.title}${ruleTag}${liftTag}\n`);
        L.push(r.detail);
        if (r.target_path) L.push(`\n- **Target:** \`${r.target_path}${r.line ? `:${r.line}` : ''}\``);
        if (r.remediation) L.push(`- **Quick Fix:** ${r.remediation}`);
        const docLink = r.doc_url || r.reference;
        if (docLink) L.push(`\n🔗 [Documentation](${docLink})`);
        L.push('');
      }
    }
  }

  // ── Doctor Summary ─────────────────────────────────────────────────
  if (m.doctor && Array.isArray(m.doctor.checks) && m.doctor.checks.length > 0) {
    L.push(`\n## 🔧 Doctor Checks (${m.doctor.applied ? 'Applied' : 'Dry Run'})\n`);
    L.push('| Check | Status | Auto-Fixable | Action |', '|:---|:---|:---|:---|');
    for (const c of m.doctor.checks) {
      L.push(`| ${escapeMdCell(c.title || c.id)} | ${escapeMdCell(c.status)} | ${c.auto_fixable ? '✅ Yes' : '— Manual'} | ${escapeMdCell(c.action || c.detail || '')} |`);
    }
  }

  L.push('\n---\n*Generated by gemini-cli-scanner. Review before sharing.*\n');
  return L.join('\n');
}

module.exports = { computeScore, computeSkillOverlap, generateReport, escapeMdCell };
