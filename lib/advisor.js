/** Best Practices Advisory & Audit Engine (v4.0).
 * Pure functions — takes a scan manifest, returns severity-ranked actionable findings
 * with stable rule IDs (GCS-*), impact estimates, remediation guidance, and doc links.
 * Consumes v4 redacted metadata (`settings.security_flags`, `mcp_inventory`,
 * `security_findings`, `instruction_files`) while gracefully tolerating v3 manifests.
 */
'use strict';

const { parsePolicyToml } = require('./toml-lite');
const {
  getSecurityFlags,
  getMcpInventory,
  ruleDeniesDestructive,
  ruleCoversYoloDeny,
} = require('./scoring');

const GCLI_DOCS = 'https://github.com/google-gemini/gemini-cli/blob/main/docs';

// ─── Maturity Rating ─────────────────────────────────────────────────

const MATURITY_TIERS = [
  { min: 90, label: 'Expert',          emoji: '🟢' },
  { min: 70, label: 'Advanced',        emoji: '🔵' },
  { min: 50, label: 'Intermediate',    emoji: '🟡' },
  { min: 0,  label: 'Getting Started', emoji: '🟠' },
];

const SEVERITY_ORDER = { critical: 0, warning: 1, info: 2 };

function computeMaturity(recommendations, sophisticationScore) {
  const scoreVal = sophisticationScore?.score ?? sophisticationScore?.total ?? 0;
  const max = sophisticationScore?.max || 100;
  const pct = max > 0 ? Math.round((scoreVal / max) * 100) : 0;
  const rawTier = MATURITY_TIERS.find(t => pct >= t.min) || MATURITY_TIERS[MATURITY_TIERS.length - 1];

  const criticalCount = (recommendations || []).filter(r => r.severity === 'critical').length;
  let finalTier = rawTier;
  let capped = false;
  let capReason = null;

  // Unresolved critical findings cap maturity at Intermediate (cannot earn Expert/Advanced)
  if (criticalCount > 0 && (rawTier.label === 'Expert' || rawTier.label === 'Advanced')) {
    finalTier = MATURITY_TIERS.find(t => t.label === 'Intermediate');
    capped = true;
    capReason = `Capped at Intermediate due to ${criticalCount} unresolved critical finding(s)`;
  }

  return {
    score: scoreVal,
    max,
    percentage: pct,
    label: finalTier.label,
    emoji: finalTier.emoji,
    ...(capped ? { capped: true, uncapped_label: rawTier.label, cap_reason: capReason } : {}),
  };
}

// ─── Recommendation Builder ──────────────────────────────────────────

function rec(rule_id, category, severity, title, detail, docPath, opts = {}) {
  const url = docPath ? `${GCLI_DOCS}/${docPath}` : null;
  return {
    rule_id,
    category,
    severity,
    title,
    detail,
    reference: url,
    doc_url: url,
    impact_points: opts.impact_points ?? (severity === 'critical' ? 6 : severity === 'warning' ? 3 : 1),
    ...(opts.target_path ? { target_path: opts.target_path } : {}),
    ...(opts.line ? { line: opts.line } : {}),
    ...(opts.remediation ? { remediation: opts.remediation } : {}),
  };
}

// ─── 1. Security & Supply-Chain Hygiene ──────────────────────────────

function checkSecurityHygiene(manifest) {
  const recs = [];
  const seenKeys = new Set();
  const mcpCovered = new Set();

  const mcpInv = getMcpInventory(manifest);
  for (const srv of mcpInv) {
    const toolTag = srv.tool || 'global';
    const scopeLabel = srv.scope === 'repo' && srv.repo ? `${srv.repo} (${toolTag})` : toolTag;
    const targetPath = srv.scope === 'repo' && srv.repo ? `${srv.repo}/.gemini/settings.json` : '~/.gemini/settings.json';

    if (srv.has_hardcoded_secret) {
      const fields = (srv.secret_fields || []).map(f => `${f.field} (${f.secret_type})`).join(', ');
      mcpCovered.add(`GCS-SEC-001:${srv.name}:${toolTag}`);
      mcpCovered.add(`GCS-SEC-001:${srv.name}`);
      recs.push(rec('GCS-SEC-001', 'security_hygiene', 'critical',
        `Hardcoded secret in MCP server "${srv.name}"`,
        `MCP server "${srv.name}" in ${scopeLabel} contains hardcoded credential material${fields ? ` in ${fields}` : ''}. Replace literals with environment variable references (\${VAR_NAME}) and rotate the exposed credential.`,
        'cli/enterprise.md',
        {
          impact_points: 8,
          target_path: targetPath,
          remediation: `Move the credential out of settings.json into an environment variable (e.g. "API_KEY": "\${MY_API_KEY}") and rotate the exposed key.`,
        }));
    }

    if (srv.pinned === false) {
      mcpCovered.add(`GCS-SEC-004:${srv.name}:${toolTag}`);
      mcpCovered.add(`GCS-SEC-004:${srv.name}`);
      recs.push(rec('GCS-SEC-004', 'security_hygiene', 'warning',
        `Unpinned package in MCP server "${srv.name}"`,
        `MCP server "${srv.name}" (${scopeLabel}) runs an unpinned command${srv.unpinned_reason ? ` (${srv.unpinned_reason})` : ''}. Pin an explicit version (e.g. pkg@1.2.3) to mitigate supply-chain drift.`,
        'cli/enterprise.md',
        {
          impact_points: 2,
          target_path: targetPath,
          remediation: `Pin an explicit package version in "${srv.name}" args (e.g. "@scope/mcp-server@1.2.3" instead of unpinned npx -y / :latest).`,
        }));
    }

    if (srv.path_valid === false) {
      mcpCovered.add(`GCS-SEC-005:${srv.name}:${toolTag}`);
      mcpCovered.add(`GCS-SEC-005:${srv.name}`);
      recs.push(rec('GCS-SEC-005', 'security_hygiene', 'warning',
        `Broken local path in MCP server "${srv.name}"`,
        `MCP server "${srv.name}" (${scopeLabel}) points to a missing local executable or script${srv.broken_path ? ` (${srv.broken_path})` : ''}. It will fail to start at runtime.`,
        'reference/configuration.md',
        {
          impact_points: 2,
          target_path: targetPath,
          remediation: `Verify the command/script path for MCP server "${srv.name}" or remove the stale server entry.`,
        }));
    }
  }

  // Detect whether instruction_files and scanned skill lists already carry secret_hits
  // (those are reported with richer context by checkInstructionAudit and checkSkillsOptimization)
  const hasInstSecrets = Array.isArray(manifest.instruction_files) &&
    manifest.instruction_files.some(f => Array.isArray(f.secret_hits) && f.secret_hits.length > 0);
  const allSkillArrays = [
    manifest.skills,
    manifest.claude?.skills,
    manifest.antigravity?.skills,
    manifest.antigravity_cli?.skills,
    manifest.antigravity_ide?.skills,
    manifest.jetski?.skills,
    manifest.agents_hub?.skills,
    manifest.continue_dev?.skills,
    manifest.windsurf?.skills,
    manifest.opencode?.skills,
    manifest.cursor?.skills,
    manifest.codex?.skills,
    ...(manifest.repos || []).flatMap(r => [r.gemini_config?.skills, r.claude_config?.skills]),
  ];
  const hasSkillSecrets = allSkillArrays.some(
    arr => Array.isArray(arr) && arr.some(s => Array.isArray(s?.secret_hits) && s.secret_hits.length > 0)
  );

  // Pass through any scanner-discovered security_findings not already emitted by specialized checks
  for (const f of (manifest.security_findings || [])) {
    const rid = f.rule_id || 'GCS-SEC-006';

    // Skip MCP findings already emitted from mcp_inventory (both global and repo scopes)
    if (f.server && (rid === 'GCS-SEC-001' || rid === 'GCS-SEC-004' || rid === 'GCS-SEC-005')) {
      const toolKey = `${rid}:${f.server}:${f.tool || 'global'}`;
      if (mcpCovered.has(toolKey) || mcpCovered.has(`${rid}:${f.server}`)) continue;
    }
    // Skip instruction-file secrets already emitted by checkInstructionAudit (GCS-SEC-002)
    if (rid === 'GCS-SEC-002' && hasInstSecrets) continue;
    // Skip skill secrets already emitted by checkSkillsOptimization (GCS-SEC-003)
    if (rid === 'GCS-SEC-003' && hasSkillSecrets) continue;

    // Include detail in dedup key so distinct findings in the same file both survive
    const dedup = `${rid}:${f.server || ''}:${f.target_path || ''}:${f.detail || ''}`;
    if (seenKeys.has(dedup)) continue;
    seenKeys.add(dedup);

    const category = rid.startsWith('GCS-MCP-')
      ? 'mcp_governance'
      : rid.startsWith('GCS-SKL-')
        ? 'skills_optimization'
        : (f.category && f.category !== 'secrets' ? f.category : 'security_hygiene');
    const docPath = rid.startsWith('GCS-SKL-')
      ? 'cli/skills.md'
      : rid.startsWith('GCS-MCP-')
        ? 'reference/configuration.md'
        : 'cli/enterprise.md';
    const title = f.title
      || (f.secret_type ? `Potential ${f.secret_type} exposed in ${f.source || f.tool || 'config'}` : null)
      || (f.detail ? f.detail.slice(0, 96) : `Security finding in ${f.source || f.tool || 'config'}`);

    recs.push(rec(rid, category, f.severity || 'warning',
      title,
      f.detail || 'Potential security hygiene issue detected by scanner.',
      docPath,
      {
        impact_points: f.severity === 'critical' ? 8 : 3,
        target_path: f.target_path,
        line: f.line,
        remediation: f.remediation || 'Review and remediate the flagged configuration entry.',
      }));
  }

  return recs;
}

// ─── 2. Policy Hygiene ───────────────────────────────────────────────

function normalizePolicyRules(policies) {
  // Single source of truth: prefer scanner-parsed parsed_rules; fall back to parsing policies.files for v3/test fixtures
  if (Array.isArray(policies.parsed_rules) && policies.parsed_rules.length > 0) {
    return policies.parsed_rules;
  }
  const rules = [];
  for (const [filename, content] of Object.entries(policies.files || {})) {
    const parsed = parsePolicyToml(content);
    for (const r of parsed) {
      if (r._table && r._table !== 'rule') continue;
      rules.push({ ...r, filename });
    }
  }
  return rules;
}

function buildRuleDedupKey(r) {
  const prefix = Array.isArray(r.commandPrefix) ? [...r.commandPrefix].sort().join('|') : (r.commandPrefix || '');
  const modes = Array.isArray(r.modes) ? [...r.modes].sort().join(',') : '';
  return [
    r.toolName || '',
    r.mcpName || '',
    prefix,
    r.commandRegex || '',
    r.argsPattern || '',
    modes,
    r.interactive === null || r.interactive === undefined ? '' : String(r.interactive),
  ].join('::');
}

function checkPolicyHygiene(manifest) {
  const recs = [];
  const policies = manifest.policies || {};
  const settings = manifest.settings || {};
  const flags = getSecurityFlags(manifest);
  const parsedRules = normalizePolicyRules(policies);

  // No policy files at all
  if (!policies.found || parsedRules.length === 0) {
    recs.push(rec('GCS-POL-001', 'policy_hygiene', 'warning',
      'No policy files configured',
      'Create ~/.gemini/policies/safety.toml with baseline rules. The policy engine lets you deny destructive commands (rm -rf, git push --force), require approval for sensitive operations, and scope tool access by project.',
      'reference/policy-engine.md',
      {
        impact_points: 5,
        target_path: '~/.gemini/policies/safety.toml',
        remediation: 'Run `gemini-cli-scanner doctor --apply` or create ~/.gemini/policies/safety.toml with deny rules for rm -rf and git push --force.',
      }));
  }

  // YOLO / auto-accept safeguards — check ALWAYS (fixes paradox where 0 policies had 0 criticals!)
  const hasYoloDeny = parsedRules.some(ruleCoversYoloDeny);
  if (!flags.yoloDisabled && !hasYoloDeny && (flags.approvalMode === 'yolo' || flags.autoAccept || !policies.found || parsedRules.length > 0)) {
    // Only fire critical when YOLO is not disabled AND there is NO deny rule covering yolo mode
    // (Note: rules with no `modes` apply to ALL modes including yolo, so they satisfy this check!)
    if (!policies.found || parsedRules.length === 0 || !hasYoloDeny) {
      // If user has NO policies and settings isn't explicitly yolo/autoAccept, only fire critical if settings found
      if (settings.found || policies.found) {
        recs.push(rec('GCS-POL-002', 'policy_hygiene', 'critical',
          'YOLO mode enabled without safeguards',
          'YOLO mode is not disabled and no deny rules cover yolo mode (neither global deny rules nor modes = ["yolo"]). Tool executions in yolo mode bypass approval without guardrails. Add deny rules or set security.disableYoloMode = true.',
          'reference/policy-engine.md',
          {
            impact_points: 6,
            target_path: '~/.gemini/settings.json',
            remediation: 'Set `"security": { "disableYoloMode": true }` in ~/.gemini/settings.json or add `[[rule]]` with `decision = "deny"` in ~/.gemini/policies/safety.toml.',
          }));
      }
    }
  }

  if (parsedRules.length > 0) {
    // Check for destructive-command deny rule (handles string, array, and commandRegex!)
    const hasDenyDestructive = parsedRules.some(ruleDeniesDestructive);
    if (!hasDenyDestructive) {
      recs.push(rec('GCS-POL-003', 'policy_hygiene', 'warning',
        'No deny rule for destructive commands',
        'Add a policy rule to deny rm -rf, git push --force, or other destructive commands. Example: decision = "deny", toolName = "ShellTool", commandPrefix = ["rm -rf", "git push --force"].',
        'reference/policy-engine.md',
        {
          impact_points: 5,
          target_path: '~/.gemini/policies/safety.toml',
          remediation: 'Add `[[rule]]\\ntoolName = "ShellTool"\\ndecision = "deny"\\ncommandPrefix = ["rm -rf", "git push --force"]\\ndenyMessage = "Blocked destructive shell command."`',
        }));
    }

    // Check for true duplicate rules (scoped by toolName + mcpName + commandPrefix + commandRegex + argsPattern + modes)
    const ruleKeys = Object.create(null);
    for (const r of parsedRules) {
      const key = buildRuleDedupKey(r);
      if (key === '::::::') continue;
      if (!ruleKeys[key]) ruleKeys[key] = [];
      ruleKeys[key].push(r.filename || r._filename || 'policy.toml');
    }
    for (const [key, files] of Object.entries(ruleKeys)) {
      if (files.length > 1) {
        const display = key.split('::').filter(Boolean).join(':');
        recs.push(rec('GCS-POL-004', 'policy_hygiene', 'info',
          `Duplicate policy rule: ${display}`,
          `Identical rule matcher "${display}" is defined ${files.length} times (${[...new Set(files)].join(', ')}). Consolidate duplicates so priority overrides remain predictable.`,
          'reference/policy-engine.md',
          {
            impact_points: 1,
            target_path: `~/.gemini/policies/${files[0]}`,
            remediation: `Deduplicate rule "${display}" across ${[...new Set(files)].join(', ')}.`,
          }));
      }
    }

    // Mode coverage
    const anyModes = parsedRules.some(r => Array.isArray(r.modes) && r.modes.length > 0);
    if (!anyModes) {
      recs.push(rec('GCS-POL-006', 'policy_hygiene', 'warning',
        'No approval mode coverage',
        'None of your policy rules specify `modes`. All rules apply uniformly across default, plan, and yolo modes. Add mode-specific rules (e.g., stricter denials in yolo and plan modes).',
        'reference/policy-engine.md',
        {
          impact_points: 2,
          target_path: '~/.gemini/policies/safety.toml',
          remediation: 'Add `modes = ["yolo", "plan"]` to high-risk policy rules.',
        }));
    }

    // Plan mode unprotected
    const hasPlanRule = parsedRules.some(r => Array.isArray(r.modes) && r.modes.includes('plan'));
    if (!hasPlanRule && anyModes) {
      recs.push(rec('GCS-POL-007', 'policy_hygiene', 'warning',
        'Plan mode has no specific rules',
        'You have mode-specific policy rules but none targeting plan mode. Plan mode auto-approves tool calls within an approved plan — add deny rules for destructive commands in plan mode.',
        'reference/policy-engine.md',
        {
          impact_points: 2,
          target_path: '~/.gemini/policies/safety.toml',
          remediation: 'Include `"plan"` in `modes = ["yolo", "plan"]` on destructive deny rules.',
        }));
    }

    // MCP servers without policy rules
    const mcpNames = [...new Set(getMcpInventory(manifest).filter(s => s.tool === 'gemini').map(s => s.name))];
    if (mcpNames.length > 0) {
      const governedServers = new Set(parsedRules.filter(r => r.mcpName).map(r => r.mcpName));
      const ungoverned = mcpNames.filter(s => !governedServers.has(s));
      if (ungoverned.length > 0) {
        recs.push(rec('GCS-POL-008', 'policy_hygiene', 'warning',
          `${ungoverned.length} MCP server(s) have no policy rules`,
          `Servers without mcpName-scoped rules: ${ungoverned.join(', ')}. Add rules with mcpName to enforce per-server governance.`,
          'reference/policy-engine.md',
          {
            impact_points: 2,
            target_path: '~/.gemini/policies/mcp.toml',
            remediation: `Add [[rule]] entries with mcpName = "${ungoverned[0]}" to govern MCP tool execution.`,
          }));
      }
    }

    // Missing denyMessage
    const denyWithoutMsg = parsedRules.filter(r => r.decision === 'deny' && !r.denyMessage);
    if (denyWithoutMsg.length > 0) {
      recs.push(rec('GCS-POL-009', 'policy_hygiene', 'info',
        `${denyWithoutMsg.length} deny rule(s) missing denyMessage`,
        'When a deny rule blocks a tool call, denyMessage explains why to the model so it adjusts course instead of retrying blindly.',
        'reference/policy-engine.md',
        {
          impact_points: 1,
          target_path: '~/.gemini/policies/safety.toml',
          remediation: 'Add a clear `denyMessage = "..."` to each `decision = "deny"` rule.',
        }));
    }

    // No headless-mode rules
    const hasInteractiveRule = parsedRules.some(r => r.interactive !== null && r.interactive !== undefined);
    if (!hasInteractiveRule && (manifest.conversations?.total_sessions || 0) > 0) {
      recs.push(rec('GCS-POL-010', 'policy_hygiene', 'info',
        'No headless-mode policy rules',
        'You have conversation history but no rules with interactive = false. Headless (CI/scripted) runs inherit interactive permissions unless constrained.',
        'reference/policy-engine.md',
        {
          impact_points: 1,
          target_path: '~/.gemini/policies/safety.toml',
          remediation: 'Add headless-only guardrails with `interactive = false` in your policy TOML.',
        }));
    }

    // commandRegex usage note
    const regexRules = parsedRules.filter(r => r.commandRegex);
    if (regexRules.length > 0) {
      recs.push(rec('GCS-POL-011', 'policy_hygiene', 'info',
        `${regexRules.length} rule(s) use commandRegex`,
        'commandRegex patterns can be brittle against flag reordering or shell quoting. Verify they match only intended commands and anchor patterns carefully.',
        'reference/policy-engine.md',
        {
          impact_points: 0,
          target_path: '~/.gemini/policies/safety.toml',
          remediation: 'Prefer commandPrefix arrays where possible and test commandRegex patterns against edge cases.',
        }));
    }
  }

  // Deprecated tools.exclude still in use (v4 security_flags OR legacy _raw_settings)
  if (settings.found && flags.hasToolsExclude) {
    const legacyList = manifest._raw_settings?.tools?.exclude || [];
    const count = manifest.settings?.security_flags?.tools_exclude_count ?? legacyList.length;
    recs.push(rec('GCS-POL-005', 'policy_hygiene', 'warning',
      'Deprecated tools.exclude in use',
      `tools.exclude is deprecated. Migrate to the Policy Engine for mode-aware, granular control. You have ${count} excluded tool(s)${legacyList.length ? `: ${legacyList.join(', ')}` : ''}.`,
      'reference/policy-engine.md',
      {
        impact_points: 2,
        target_path: '~/.gemini/settings.json',
        remediation: 'Remove `tools.exclude` from settings.json and replace with `decision = "deny"` rules in ~/.gemini/policies/.',
      }));
  }

  // Admin policies check
  const adminPolicies = manifest.admin_policies || {};
  if (!adminPolicies.found) {
    if (adminPolicies.skipped_reason) {
      recs.push(rec('GCS-POL-012', 'policy_hygiene', 'info',
        'Admin policies not accessible',
        adminPolicies.skipped_reason,
        'reference/policy-engine.md',
        { impact_points: 0 }));
    } else {
      recs.push(rec('GCS-POL-012', 'policy_hygiene', 'info',
        'No admin (system-level) policies detected',
        'System-level policies in /Library/Application Support/GeminiCli/policies/ or /etc/gemini-cli/policies/ are not present. In enterprise environments, these enforce org-wide baselines.',
        'reference/policy-engine.md',
        { impact_points: 1 }));
    }
  }

  return recs;
}

// ─── 3. MCP Governance ───────────────────────────────────────────────

function checkMcpGovernance(manifest) {
  const recs = [];
  const settings = manifest.settings || {};
  const globalServers = settings.mcp_servers || {};
  const globalNames = Object.keys(globalServers);
  const mcpInv = getMcpInventory(manifest);
  const repoGeminiServers = [];

  for (const repo of (manifest.repos || [])) {
    const repoMcp = repo.gemini_config?.mcp_details || {};
    for (const name of Object.keys(repoMcp)) {
      repoGeminiServers.push({ name, repo: repo.name });
    }
  }

  const allGeminiNames = [...new Set([...globalNames, ...repoGeminiServers.map(r => r.name)])];
  if (allGeminiNames.length === 0 && mcpInv.length === 0) return recs;

  // Check allowlist whenever ANY global OR repo Gemini MCP server exists
  const mcpGov = settings.mcp_governance || {};
  const mcpAllowed = mcpGov.has_allowlist
    ? (mcpGov.allowed || [])
    : (manifest._raw_settings?.mcp?.allowed || null);

  if (allGeminiNames.length > 0) {
    if (!mcpAllowed) {
      recs.push(rec('GCS-MCP-001', 'mcp_governance', 'warning',
        'No MCP allowlist configured',
        'Without mcp.allowed, any settings layer (user or cloned workspace .gemini/settings.json) can add MCP servers. Define an explicit allowlist to prevent unauthorized server execution.',
        'cli/enterprise.md',
        {
          impact_points: 3,
          target_path: '~/.gemini/settings.json',
          remediation: `Add \`"mcp": { "allowed": ${JSON.stringify(allGeminiNames)} }\` to ~/.gemini/settings.json.`,
        }));
    } else {
      for (const name of allGeminiNames) {
        if (!mcpAllowed.includes(name)) {
          recs.push(rec('GCS-MCP-002', 'mcp_governance', 'info',
            `MCP server "${name}" not in allowlist`,
            `Server "${name}" is defined in settings but not listed in mcp.allowed. It will be blocked at runtime when allowlist enforcement is active.`,
            'cli/enterprise.md',
            {
              impact_points: 1,
              target_path: '~/.gemini/settings.json',
              remediation: `Either add "${name}" to mcp.allowed or remove its mcpServers entry.`,
            }));
        }
      }
    }
  }

  // Servers without includeTools/excludeTools (over-permissioned)
  for (const name of globalNames) {
    const cfg = manifest._raw_settings?.mcpServers?.[name] || globalServers[name] || {};
    if (!cfg.includeTools && !cfg.excludeTools) {
      recs.push(rec('GCS-MCP-003', 'mcp_governance', 'info',
        `MCP server "${name}" has no tool filtering`,
        `Server "${name}" exposes all of its tools to the model. Use includeTools (or excludeTools) to restrict to only required tools (principle of least privilege).`,
        'cli/enterprise.md',
        {
          impact_points: 1,
          target_path: '~/.gemini/settings.json',
          remediation: `Add \`"includeTools": ["..."]\` under mcpServers["${name}"] in ~/.gemini/settings.json.`,
        }));
    }
  }

  // Cross-reference with repo-level MCP for duplication — FIXED precedence wording!
  for (const { name: repoServer, repo } of repoGeminiServers) {
    if (globalNames.includes(repoServer)) {
      recs.push(rec('GCS-MCP-004', 'mcp_governance', 'info',
        `Duplicate MCP server: "${repoServer}"`,
        `Server "${repoServer}" is defined in both global ~/.gemini/settings.json and project "${repo}" (.gemini/settings.json). Workspace settings override user settings — verify this override is intentional to avoid configuration drift.`,
        'reference/configuration.md',
        {
          impact_points: 1,
          target_path: `${repo}/.gemini/settings.json`,
          remediation: `Remove the redundant "${repoServer}" entry from either global or project settings unless a workspace-specific override is intended.`,
        }));
    }
  }

  return recs;
}

// ─── 4. GEMINI.md Quality & Deep Instruction File Audit ──────────────

function checkGeminiMdQuality(manifest) {
  const recs = [];
  const gmd = manifest.global_gemini_md || {};

  if (!gmd.found) {
    recs.push(rec('GCS-MEM-001', 'gemini_md_quality', 'warning',
      'No global GEMINI.md found',
      'Create ~/.gemini/GEMINI.md to provide default instructions for all projects. This is loaded automatically in every session for coding preferences, testing standards, and guardrails.',
      'cli/gemini-md.md',
      {
        impact_points: 5,
        target_path: '~/.gemini/GEMINI.md',
        remediation: 'Run `gemini-cli-scanner doctor --apply` or create ~/.gemini/GEMINI.md with Coding Style, Testing, and Guardrails sections.',
      }));
    return recs;
  }

  // Thin global GEMINI.md
  if ((gmd.word_count || 0) < 50) {
    recs.push(rec('GCS-MEM-002', 'gemini_md_quality', 'info',
      'Global GEMINI.md is thin',
      `Your global GEMINI.md has only ${gmd.word_count} words. Add concise sections for coding style, testing preferences, and guardrails to improve response consistency.`,
      'cli/gemini-md.md',
      {
        impact_points: 2,
        target_path: '~/.gemini/GEMINI.md',
        remediation: 'Expand ~/.gemini/GEMINI.md to 100–600 words covering Coding Style, Testing Preferences, and Do-Not-Touch guardrails.',
      }));
  }

  // Missing recommended sections
  const sections = (gmd.sections || []).map(s => s.toLowerCase());
  const recommended = [
    { pattern: /style|convention|format/i, label: 'Coding Style / Conventions' },
    { pattern: /test/i, label: 'Testing Preferences' },
  ];
  for (const { pattern, label } of recommended) {
    if (!sections.some(s => pattern.test(s))) {
      recs.push(rec('GCS-MEM-003', 'gemini_md_quality', 'info',
        `Global GEMINI.md missing "${label}" section`,
        `Adding a "${label}" section to ~/.gemini/GEMINI.md helps the model follow your standards consistently without repeated prompting.`,
        'cli/gemini-md.md',
        {
          impact_points: 1,
          target_path: '~/.gemini/GEMINI.md',
          remediation: `Add a \`## ${label}\` heading to ~/.gemini/GEMINI.md.`,
        }));
    }
  }

  return recs;
}

function checkInstructionAudit(manifest) {
  const recs = [];
  const files = Array.isArray(manifest.instruction_files) ? manifest.instruction_files : [];
  if (files.length === 0) return recs;

  let totalStartupTokens = 0;

  for (const f of files) {
    const label = f.rel_path || `${f.repo ? f.repo + '/' : ''}${f.kind || 'instruction'}`;
    const tokens = f.est_tokens ?? Math.round((f.word_count || 0) * 1.33);
    if (f.scope === 'global' || f.scope === 'private_memory') totalStartupTokens += tokens;

    // Secret exposure in instruction/memory files
    if (Array.isArray(f.secret_hits) && f.secret_hits.length > 0) {
      const types = [...new Set(f.secret_hits.map(h => h.type))].join(', ');
      const firstLine = f.secret_hits[0]?.line;
      recs.push(rec('GCS-SEC-002', 'security_hygiene', 'critical',
        `Potential secret in instruction file: ${label}`,
        `Detected ${f.secret_hits.length} potential secret pattern(s) (${types}) in ${label}${firstLine ? ` (line ${firstLine})` : ''}. Instruction files are injected into every model prompt and often committed to git. Remove and rotate immediately.`,
        'cli/gemini-md.md',
        {
          impact_points: 8,
          target_path: label,
          line: firstLine,
          remediation: `Remove hardcoded credentials from ${label}, replace with placeholder/env var names, and rotate exposed tokens.`,
        }));
    }

    // Token bloat check
    if (tokens > 6000) {
      recs.push(rec('GCS-MEM-004', 'memory_architecture', 'critical',
        `Severe context bloat in ${label} (~${tokens.toLocaleString()} tokens)`,
        `${label} is estimated at ~${tokens.toLocaleString()} tokens (${f.word_count || 0} words). Oversized always-loaded instructions inflate latency, cost, and reduce model adherence. Split reference material into on-demand skills or linked docs.`,
        'cli/gemini-md.md',
        {
          impact_points: 4,
          target_path: label,
          remediation: `Trim ${label} below 2,500 tokens and offload specialized workflows to SKILL.md files.`,
        }));
    } else if (tokens > 2500) {
      recs.push(rec('GCS-MEM-004', 'memory_architecture', 'warning',
        `Instruction file bloat in ${label} (~${tokens.toLocaleString()} tokens)`,
        `${label} consumes ~${tokens.toLocaleString()} tokens on every turn (${f.word_count || 0} words). Consider pruning stale rules or moving deep guides into on-demand skills.`,
        'cli/gemini-md.md',
        {
          impact_points: 2,
          target_path: label,
          remediation: `Condense ${label} to stay under 2,500 tokens (~1,800 words).`,
        }));
    }

    // Broken local file / @include references
    if (Array.isArray(f.broken_refs) && f.broken_refs.length > 0) {
      const sample = f.broken_refs.slice(0, 4).join(', ');
      recs.push(rec('GCS-MEM-006', 'memory_architecture', 'warning',
        `${f.broken_refs.length} stale/broken path reference(s) in ${label}`,
        `${label} references path(s) that do not exist on disk: ${sample}${f.broken_refs.length > 4 ? ` (+${f.broken_refs.length - 4} more)` : ''}. Broken paths mislead the agent into wasted file lookups.`,
        'cli/gemini-md.md',
        {
          impact_points: 2,
          target_path: label,
          remediation: `Update or remove dead path references (${sample}) in ${label}.`,
        }));
    }

    // Missing key project sections on repo instruction files
    if (f.scope === 'repo' && (f.word_count || 0) >= 30) {
      const secs = (f.sections || []).map(s => s.toLowerCase());
      const hasBuildOrTest = secs.some(s => /test|build|command|run|dev|setup|verify/i.test(s));
      const hasArchOrLayout = secs.some(s => /arch|struct|layout|overview|dir|module/i.test(s));
      if (!hasBuildOrTest && !hasArchOrLayout && secs.length < 3) {
        recs.push(rec('GCS-MEM-011', 'memory_architecture', 'info',
          `Project instruction file ${label} lacks build/test or architecture sections`,
          `Repo instruction files work best when they document exact build/test commands and key directory boundaries so agents avoid guesswork.`,
          'cli/gemini-md.md',
          {
            impact_points: 1,
            target_path: label,
            remediation: `Add \`## Build & Test Commands\` and \`## Architecture\` sections to ${label}.`,
          }));
      }
    }
  }

  // Total always-on startup token tax across global + private memory
  if (totalStartupTokens > 8000) {
    recs.push(rec('GCS-MEM-005', 'memory_architecture', 'warning',
      `High always-on memory token tax (~${totalStartupTokens.toLocaleString()} tokens)`,
      `Global and private memory tiers collectively load ~${totalStartupTokens.toLocaleString()} tokens. Consolidate overlapping facts and prune outdated memory entries.`,
      'tools/memory.md',
      {
        impact_points: 2,
        remediation: 'Review ~/.gemini/GEMINI.md and ~/.gemini/tmp/*/memory/MEMORY.md to bring combined always-on context under 8,000 tokens.',
      }));
  }

  // Cross-tool drift & contradictory directives grouped by repo
  const byRepo = Object.create(null);
  for (const f of files) {
    if (f.scope !== 'repo' || !f.repo) continue;
    if (!byRepo[f.repo]) byRepo[f.repo] = [];
    byRepo[f.repo].push(f);
  }

  for (const [repoName, repoFiles] of Object.entries(byRepo)) {
    const kinds = new Set(repoFiles.map(f => (f.kind || '').toUpperCase()));
    const hasGemini = kinds.has('GEMINI.MD');
    const otherDocs = repoFiles.filter(f => (f.kind || '').toUpperCase() !== 'GEMINI.MD');

    // Missing GEMINI.md when CLAUDE.md / AGENTS.md / .cursorrules / copilot-instructions exists (only when Gemini CLI is installed)
    if (manifest.gemini_cli_installed !== false && !hasGemini && otherDocs.length > 0) {
      const othersList = otherDocs.map(f => f.kind || f.rel_path).join(', ');
      recs.push(rec('GCS-MEM-007', 'memory_architecture', 'warning',
        `Cross-tool rule drift in "${repoName}": missing GEMINI.md`,
        `Repo "${repoName}" has instruction file(s) for other tools (${othersList}) but no GEMINI.md (or AGENTS.md bridge). Gemini CLI sessions will miss project conventions.`,
        'cli/gemini-md.md',
        {
          impact_points: 2,
          target_path: `${repoName}/GEMINI.md`,
          remediation: `Create ${repoName}/GEMINI.md (or symlink/import shared AGENTS.md rules) so all AI coding tools stay aligned.`,
        }));
    }

    // Size divergence or mtime drift between sibling instruction files in same repo
    if (repoFiles.length >= 2) {
      const sortedByWords = [...repoFiles].sort((a, b) => (b.word_count || 0) - (a.word_count || 0));
      const biggest = sortedByWords[0];
      const smallest = sortedByWords[sortedByWords.length - 1];
      if ((biggest.word_count || 0) >= 150 && (smallest.word_count || 0) > 0 && (biggest.word_count / smallest.word_count) >= 4) {
        recs.push(rec('GCS-MEM-007', 'memory_architecture', 'warning',
          `Instruction parity drift in "${repoName}" (${biggest.kind} vs ${smallest.kind})`,
          `${biggest.kind} has ${biggest.word_count} words while ${smallest.kind} has only ${smallest.word_count} words. Significant divergence causes inconsistent behavior across AI tools.`,
          'cli/gemini-md.md',
          {
            impact_points: 2,
            target_path: smallest.rel_path || `${repoName}/${smallest.kind}`,
            remediation: `Consolidate shared project rules into AGENTS.md and reference it from both ${biggest.kind} and ${smallest.kind}.`,
          }));
      }

      // mtime divergence > 30 days
      const dated = repoFiles
        .map(f => ({ f, ts: f.mtime_iso ? Date.parse(f.mtime_iso) : NaN }))
        .filter(x => Number.isFinite(x.ts))
        .sort((a, b) => b.ts - a.ts);
      if (dated.length >= 2) {
        const daysApart = Math.round((dated[0].ts - dated[dated.length - 1].ts) / 86400000);
        if (daysApart > 30) {
          const newest = dated[0].f;
          const oldest = dated[dated.length - 1].f;
          recs.push(rec('GCS-MEM-007', 'memory_architecture', 'info',
            `Stale sibling instructions in "${repoName}" (${daysApart}d apart)`,
            `${oldest.kind || oldest.rel_path} hasn't been updated in ${daysApart} days since ${newest.kind || newest.rel_path} was modified.`,
            'cli/gemini-md.md',
            {
              impact_points: 1,
              target_path: oldest.rel_path || `${repoName}/${oldest.kind}`,
              remediation: `Sync recent rule updates from ${newest.kind || newest.rel_path} into ${oldest.kind || oldest.rel_path}.`,
            }));
        }
      }

      // Contradictory directives (e.g. different package managers or test runners)
      const pkgMap = Object.create(null);
      const testMap = Object.create(null);
      for (const f of repoFiles) {
        for (const pm of (f.directives?.pkg_managers || [])) {
          if (!pkgMap[pm]) pkgMap[pm] = [];
          pkgMap[pm].push(f.kind || f.rel_path);
        }
        for (const tr of (f.directives?.test_runners || [])) {
          if (!testMap[tr]) testMap[tr] = [];
          testMap[tr].push(f.kind || f.rel_path);
        }
      }
      // Flag when file A exclusively mandates one pkg manager and file B exclusively mandates another
      const distinctExclusive = (map) => {
        const entries = Object.entries(map);
        if (entries.length < 2) return null;
        const exclusive = entries.filter(([, fileList]) => fileList.length === 1);
        const fileSet = new Set(exclusive.map(([, fl]) => fl[0]));
        return exclusive.length >= 2 && fileSet.size >= 2 ? exclusive : null;
      };
      const pkgConflict = distinctExclusive(pkgMap);
      if (pkgConflict) {
        const summary = pkgConflict.map(([tool, fl]) => `${fl[0]}→${tool}`).join(' vs ');
        recs.push(rec('GCS-MEM-008', 'memory_architecture', 'warning',
          `Conflicting package-manager directives in "${repoName}"`,
          `Sibling instruction files specify different package managers (${summary}). Align them to prevent agents from corrupting lockfiles.`,
          'cli/gemini-md.md',
          {
            impact_points: 2,
            target_path: `${repoName}/GEMINI.md`,
            remediation: `Standardize on one package manager across all instruction files in "${repoName}".`,
          }));
      }
      const testConflict = distinctExclusive(testMap);
      if (testConflict) {
        const summary = testConflict.map(([tool, fl]) => `${fl[0]}→${tool}`).join(' vs ');
        recs.push(rec('GCS-MEM-008', 'memory_architecture', 'warning',
          `Conflicting test-runner directives in "${repoName}"`,
          `Sibling instruction files reference conflicting test runners (${summary}). Align test instructions across tools.`,
          'cli/gemini-md.md',
          {
            impact_points: 2,
            target_path: `${repoName}/GEMINI.md`,
            remediation: `Document the single canonical test command across all instruction files in "${repoName}".`,
          }));
      }
    }
  }

  return recs;
}

// ─── 5. Memory Hygiene ───────────────────────────────────────────────

function checkMemoryHygiene(manifest) {
  const recs = [];
  const mem = manifest.memory_tiers;
  if (!mem) return recs;

  // NOTE: Missing global GEMINI.md is already emitted by checkGeminiMdQuality (GCS-MEM-001) — do NOT duplicate!

  // Private memory bloat
  for (const proj of (mem.private_projects || [])) {
    const projLabel = proj.project_name || `${(proj.project_hash || 'unknown').slice(0, 8)}...`;
    if (proj.memory_md?.found && proj.memory_md.word_count > 5000) {
      recs.push(rec('GCS-MEM-004', 'memory_architecture', 'warning',
        `Private memory bloat: project ${projLabel}`,
        `MEMORY.md for project ${projLabel} has ${proj.memory_md.word_count} words. Large memory files slow context loading. Split into focused sibling files or prune stale facts.`,
        'tools/memory.md',
        {
          impact_points: 2,
          target_path: `~/.gemini/tmp/${proj.project_hash}/memory/MEMORY.md`,
          remediation: 'Prune stale entries from MEMORY.md or split topic-specific facts into sibling .md files.',
        }));
    }
  }

  // Unused private tier
  const hasAnyPrivateMemory = (mem.private_projects || []).some(p => p.memory_md?.found || p.sibling_files?.length);
  if (!hasAnyPrivateMemory && (manifest.conversations?.total_sessions || 0) > 10) {
    recs.push(rec('GCS-MEM-010', 'memory_architecture', 'info',
      'No private project memory files detected',
      'With over 10 sessions, auto-memory can capture project-specific facts into per-project MEMORY.md files. Verify autoMemory is enabled in settings.json.',
      'tools/memory.md',
      {
        impact_points: 1,
        target_path: '~/.gemini/settings.json',
        remediation: 'Set `"autoMemory": true` in ~/.gemini/settings.json.',
      }));
  }

  // Cross-tier duplication (global vs private — supports both block_hashes and bullet matching)
  const extractItems = (content) => {
    if (!content) return [];
    return (content.match(/^(?:[-*]|\d+\.)\s+.+$/gm) || [])
      .map(b => b.replace(/^(?:[-*]|\d+\.)\s+/, '').trim().slice(0, 60).toLowerCase())
      .filter(b => b.length >= 12);
  };

  if (mem.global?.found && mem.global.content) {
    const globalItems = new Set(extractItems(mem.global.content));
    for (const proj of (mem.private_projects || [])) {
      if (!proj.memory_md?.found || !proj.memory_md.content) continue;
      const projItems = extractItems(proj.memory_md.content);
      const dupes = projItems.filter(b => globalItems.has(b));
      if (dupes.length > 0) {
        const projLabel = proj.project_name || `${(proj.project_hash || 'unknown').slice(0, 8)}...`;
        recs.push(rec('GCS-MEM-009', 'memory_architecture', 'warning',
          `${dupes.length} duplicate fact(s) between global and project memory`,
          `Project ${projLabel} repeats ${dupes.length} item(s) already present in ~/.gemini/GEMINI.md. Deduplicate to save context tokens.`,
          'tools/memory.md',
          {
            impact_points: 2,
            target_path: `~/.gemini/tmp/${proj.project_hash}/memory/MEMORY.md`,
            remediation: `Remove duplicated global rules from project ${projLabel}'s MEMORY.md.`,
          }));
      }
    }
  }

  // autoMemory not configured
  if (mem.autoMemory?.enabled === null) {
    recs.push(rec('GCS-MEM-010', 'memory_architecture', 'info',
      'autoMemory not configured',
      'The autoMemory setting controls whether the CLI automatically extracts and saves facts from sessions. Explicitly configure autoMemory in settings.json.',
      'tools/memory.md',
      {
        impact_points: 1,
        target_path: '~/.gemini/settings.json',
        remediation: 'Add `"autoMemory": true` (or `false` if managed manually) in ~/.gemini/settings.json.',
      }));
  }

  // Only 1 tier in use
  if (mem.summary?.tiers_in_use === 1 && (manifest.conversations?.total_sessions || 0) > 5) {
    recs.push(rec('GCS-MEM-010', 'memory_architecture', 'info',
      'Only 1 memory tier in use',
      'You are using only one of the four memory tiers (Global → Extension → Project → Private). Adding project-level GEMINI.md files improves task precision.',
      'tools/memory.md',
      {
        impact_points: 1,
        remediation: 'Add project-scoped GEMINI.md files in your most frequently used repositories.',
      }));
  }

  return recs;
}

// ─── 6. Cross-Tool SKILL.md Linter & Optimization ────────────────────

const KEBAB_CASE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TRIGGER_HINT_RE = /\b(use when|when |trigger|diagnos|debug|deploy|audit|generat|review|triage|format|test|build|migrat|creat|analyz|extract|convert|manag|scan|check|validat|automat|help|for )\b/i;
const TOOL_LOCKIN_MAP = {
  run_shell_command: 'Gemini CLI',
  Bash: 'Claude Code',
  replace_file_content: 'Antigravity',
  multi_replace_file_content: 'Antigravity',
  Edit: 'Claude Code',
};

function checkSkillsOptimization(manifest) {
  const recs = [];
  const geminiSkills = manifest.skills || [];

  // Gather skills across all tools (mark source so we lint everything cleanly)
  const toolSkillLists = [
    { source: 'gemini', list: geminiSkills },
    { source: 'claude', list: manifest.claude?.skills || [] },
    { source: 'antigravity', list: manifest.antigravity?.skills || [] },
    { source: 'antigravity-cli', list: manifest.antigravity_cli?.skills || [] },
    { source: 'antigravity-ide', list: manifest.antigravity_ide?.skills || [] },
    { source: 'jetski', list: manifest.jetski?.skills || [] },
    { source: 'agents-hub', list: manifest.agents_hub?.skills || [] },
    { source: 'continue', list: manifest.continue_dev?.skills || [] },
    { source: 'windsurf', list: manifest.windsurf?.skills || [] },
    { source: 'opencode', list: manifest.opencode?.skills || [] },
    { source: 'cursor', list: manifest.cursor?.skills || [] },
    { source: 'codex', list: manifest.codex?.skills || [] },
    ...(manifest.repos || []).flatMap(r => [
      { source: `repo:${r.name || 'project'}`, list: r.gemini_config?.skills || [] },
      { source: `repo:${r.name || 'project'}:claude`, list: r.claude_config?.skills || [] },
    ]),
  ];

  // Track which skill names are shared across multiple tools for portability checks
  const skillTools = Object.create(null);
  for (const { source, list } of toolSkillLists) {
    for (const sk of list) {
      if (!sk || !sk.name) continue;
      if (!skillTools[sk.name]) skillTools[sk.name] = new Set();
      skillTools[sk.name].add(source);
    }
  }

  for (const { source, list } of toolSkillLists) {
    const isPrimary = source === 'gemini';
    for (const skill of list) {
      if (!skill || !skill.name) continue;
      const qualified = isPrimary ? `"${skill.name}"` : `"${skill.name}" (${source})`;
      const target = skill.rel_path || (isPrimary ? `~/.gemini/skills/${skill.name}/SKILL.md` : `${source}/skills/${skill.name}/SKILL.md`);

      // Secret exposure in SKILL.md
      if (Array.isArray(skill.secret_hits) && skill.secret_hits.length > 0) {
        const types = [...new Set(skill.secret_hits.map(h => h.type))].join(', ');
        recs.push(rec('GCS-SEC-003', 'security_hygiene', 'critical',
          `Potential secret in skill ${qualified}`,
          `Skill ${qualified} contains ${skill.secret_hits.length} potential credential pattern(s) (${types}). Remove secrets from SKILL.md and use environment variables.`,
          'cli/skills.md',
          {
            impact_points: 8,
            target_path: target,
            line: skill.secret_hits[0]?.line,
            remediation: `Strip hardcoded tokens from ${target} and rotate the exposed secret.`,
          }));
      }

      // Missing description
      if (!skill.description || !String(skill.description).trim()) {
        recs.push(rec('GCS-SKL-001', 'skills_optimization', 'warning',
          `Skill ${qualified} has no description`,
          'Without a description in YAML frontmatter, the agent cannot reliably discover when to activate this skill. Add a trigger-focused description.',
          'cli/skills.md',
          {
            impact_points: 2,
            target_path: target,
            remediation: `Add \`description: <What it does>. Use when <trigger scenario>.\` to frontmatter in ${target}.`,
          }));
      } else if (skill.frontmatter_valid !== undefined) {
        // Trigger description quality check (only when extended lint metadata is present so legacy minimal mocks aren't noisy)
        const desc = String(skill.description).trim();
        if (desc.length < 20 || !TRIGGER_HINT_RE.test(desc)) {
          recs.push(rec('GCS-SKL-003', 'skills_optimization', 'info',
            `Skill ${qualified} has a weak trigger description`,
            `Description "${desc.slice(0, 60)}" is brief or lacks activation criteria. Specify concrete trigger scenarios ("Use when...") so the agent activates it accurately.`,
            'cli/skills.md',
            {
              impact_points: 1,
              target_path: target,
              remediation: `Rewrite description in ${target} to include explicit "Use when..." trigger criteria.`,
            }));
        }
      }

      // Frontmatter validity & kebab-case name alignment
      const dirName = String(skill.dir_name || skill.name || '');
      const kebabDir = dirName
        .replace(/_/g, '-')
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '') || dirName.replace(/_/g, '-');

      if (skill.frontmatter_valid === false) {
        recs.push(rec('GCS-SKL-002', 'skills_optimization', 'warning',
          `Skill ${qualified} has invalid YAML frontmatter`,
          `SKILL.md for ${qualified} is missing valid \`---\` YAML frontmatter delimiters or required metadata fields.`,
          'cli/skills.md',
          {
            impact_points: 2,
            target_path: target,
            remediation: `Start ${target} with valid \`---\\nname: ${kebabDir}\\ndescription: ...\\n---\`.`,
          }));
      } else if (skill.frontmatter_name) {
        const fmName = String(skill.frontmatter_name);
        const isKebab = KEBAB_CASE_RE.test(fmName);
        const matchesDir = fmName === dirName || fmName === kebabDir;
        if (!isKebab || !matchesDir) {
          const detail = kebabDir !== dirName
            ? `Frontmatter name "${fmName}" should be kebab-case ("${kebabDir}") for directory "${dirName}".`
            : `Frontmatter name "${fmName}" should be kebab-case and match directory name "${dirName}".`;
          recs.push(rec('GCS-SKL-002', 'skills_optimization', 'warning',
            `Skill ${qualified} frontmatter name mismatch`,
            detail,
            'cli/skills.md',
            {
              impact_points: 1,
              target_path: target,
              remediation: `Set \`name: ${kebabDir}\` (kebab-case) in ${target}.`,
            }));
        }
      }

      // Oversized monolithic SKILL.md (>500 lines or >3000 est_tokens without progressive disclosure)
      const lineCount = skill.line_count || 0;
      const estTokens = skill.est_tokens || 0;
      if ((lineCount > 500 || estTokens > 3000) && !skill.has_references_dir && !skill.has_scripts_dir) {
        recs.push(rec('GCS-SKL-006', 'skills_optimization', 'warning',
          `Oversized monolithic skill ${qualified} (${lineCount} lines)`,
          `SKILL.md for ${qualified} is ${lineCount} lines (~${estTokens.toLocaleString()} tokens) with no references/ or scripts/ split. Move dense reference tables into references/ for progressive disclosure.`,
          'cli/skills.md',
          {
            impact_points: 2,
            target_path: target,
            remediation: `Keep ${target} under 500 lines and move detailed lookup docs into a sibling references/ folder.`,
          }));
      }

      // Broken local script/reference links
      if (Array.isArray(skill.broken_local_refs) && skill.broken_local_refs.length > 0) {
        recs.push(rec('GCS-SKL-007', 'skills_optimization', 'warning',
          `Skill ${qualified} has ${skill.broken_local_refs.length} broken local reference(s)`,
          `Dead file path(s) inside ${qualified}: ${skill.broken_local_refs.slice(0, 4).join(', ')}.`,
          'cli/skills.md',
          {
            impact_points: 2,
            target_path: target,
            remediation: `Create or fix referenced path(s) (${skill.broken_local_refs[0]}) inside the skill directory.`,
          }));
      }

      // Cross-tool portability lock-in on shared skills
      if (skillTools[skill.name]?.size > 1 && Array.isArray(skill.tool_refs) && skill.tool_refs.length > 0) {
        const lockedTools = skill.tool_refs.filter(t => TOOL_LOCKIN_MAP[t]);
        if (lockedTools.length > 0) {
          recs.push(rec('GCS-SKL-008', 'skills_optimization', 'info',
            `Shared skill ${qualified} hardcodes tool-specific names`,
            `Skill "${skill.name}" is shared across ${[...skillTools[skill.name]].join(', ')} but hardcodes tool-specific identifier(s): ${lockedTools.join(', ')}. Use abstract action descriptions for cross-tool portability.`,
            'cli/skills.md',
            {
              impact_points: 1,
              target_path: target,
              remediation: `Replace hardcoded tool names (${lockedTools.join(', ')}) with portable procedural descriptions.`,
            }));
        }
      }

      // Best-practice sections (Gotchas & Validation) for Gemini skills (and repo skills)
      if (isPrimary && skill.has_skill_md) {
        if (!skill._has_gotchas) {
          recs.push(rec('GCS-SKL-004', 'skills_optimization', 'info',
            `Skill "${skill.name}" missing Gotchas section`,
            'Add a "## Gotchas" section to document environment-specific traps, edge cases, and known pitfalls.',
            'cli/skills.md',
            {
              impact_points: 1,
              target_path: target,
              remediation: `Append a \`## Gotchas\` section to ${target}.`,
            }));
        }
        if (!skill._has_validation) {
          recs.push(rec('GCS-SKL-005', 'skills_optimization', 'info',
            `Skill "${skill.name}" missing Validation section`,
            'Add a "## Validation" section with verification commands so the agent can confirm multi-step workflows succeeded.',
            'cli/skills.md',
            {
              impact_points: 1,
              target_path: target,
              remediation: `Append a \`## Validation\` section with concrete check commands to ${target}.`,
            }));
        }
      }
    }
  }

  // Cross-tier duplicates (workspace vs user)
  const repoSkillNames = new Set();
  for (const repo of (manifest.repos || [])) {
    for (const sk of (repo.gemini_config?.skills || [])) {
      if (geminiSkills.some(s => s.name === sk.name)) {
        repoSkillNames.add(sk.name);
      }
    }
  }
  for (const name of repoSkillNames) {
    recs.push(rec('GCS-SKL-009', 'skills_optimization', 'info',
      `Skill "${name}" exists in both user and workspace`,
      'Workspace skills override user skills with the same name. If intentional, document the override; otherwise remove the redundant copy.',
      'cli/skills.md',
      {
        impact_points: 1,
        target_path: `~/.gemini/skills/${name}/SKILL.md`,
        remediation: `Deduplicate skill "${name}" between ~/.gemini/skills/ and project .gemini/skills/.`,
      }));
  }

  return recs;
}

// ─── 7. Skill Extraction Health ──────────────────────────────────────

function checkSkillExtraction(manifest) {
  const recs = [];
  const ext = manifest.skill_extraction;
  if (!ext) return recs;

  if ((ext.inbox?.skills?.length || 0) >= 3) {
    recs.push(rec('GCS-SKL-010', 'skills_optimization', 'warning',
      `${ext.inbox.skills.length} skills awaiting approval in inbox`,
      `The auto-extraction agent proposed ${ext.inbox.skills.length} skills that have not been reviewed. Run \`gemini memory\` to approve or reject candidates.`,
      'cli/skills.md',
      {
        impact_points: 2,
        remediation: 'Run `gemini memory` (or `/memory` in Gemini CLI) to triage inbox skill candidates.',
      }));
  }

  if (ext.found && ext.last_run) {
    const parsedTs = Date.parse(ext.last_run);
    if (Number.isFinite(parsedTs)) {
      const daysSinceRun = (Date.now() - parsedTs) / (1000 * 60 * 60 * 24);
      if (daysSinceRun > 14) {
        recs.push(rec('GCS-SKL-011', 'skills_optimization', 'warning',
          'Skill extraction inactive for 14+ days',
          `Last extraction run was ${Math.round(daysSinceRun)} days ago. Verify autoMemory is enabled and check for lock/error issues.`,
          'cli/skills.md',
          {
            impact_points: 1,
            remediation: 'Verify `"autoMemory": true` in ~/.gemini/settings.json and clear any stale lock files.',
          }));
      }
    }
  }

  if (!ext.found && (manifest.conversations?.total_sessions || 0) > 10) {
    recs.push(rec('GCS-SKL-011', 'skills_optimization', 'info',
      'Skill extraction has never run',
      'No .extraction-state.json found. Enable autoMemory so the background extraction agent can turn repeating workflows into reusable skills.',
      'cli/skills.md',
      {
        impact_points: 1,
        target_path: '~/.gemini/settings.json',
        remediation: 'Set `"autoMemory": true` in ~/.gemini/settings.json.',
      }));
  }

  if (ext.stale_lock) {
    const lockTarget = ext.stale_lock_paths?.[0] || '~/.gemini/tmp/*/memory/.extraction.lock';
    recs.push(rec('GCS-SKL-012', 'skills_optimization', 'warning',
      'Stale skill extraction lock detected',
      'An .extraction.lock file older than 30 minutes was found, indicating a crashed extraction run. Remove the lock to resume automatic extraction.',
      'cli/skills.md',
      {
        impact_points: 2,
        target_path: lockTarget,
        remediation: 'Run `gemini-cli-scanner doctor --apply` to safely remove stale .extraction.lock files.',
      }));
  }

  if ((ext.inbox?.patches?.length || 0) > 0) {
    recs.push(rec('GCS-SKL-013', 'skills_optimization', 'info',
      `${ext.inbox.patches.length} skill patch(es) pending`,
      `Pending updates for existing skills: ${ext.inbox.patches.map(p => p.target).join(', ')}. Review and apply diffs to keep skills current.`,
      'cli/skills.md',
      {
        impact_points: 1,
        remediation: 'Run `/memory` in Gemini CLI to inspect and apply pending skill diffs.',
      }));
  }

  return recs;
}

// ─── 8. Settings, Hooks, Extensions, Context ─────────────────────────

function checkSettingsOptimization(manifest) {
  const recs = [];
  const flags = getSecurityFlags(manifest);

  if (!flags.yoloDisabled) {
    recs.push(rec('GCS-OPS-001', 'settings_optimization', 'info',
      'YOLO mode not disabled',
      'Set security.disableYoloMode: true to require explicit confirmation for tool executions. Strongly recommended in enterprise environments.',
      'cli/enterprise.md',
      {
        impact_points: 3,
        target_path: '~/.gemini/settings.json',
        remediation: 'Add `"security": { "disableYoloMode": true }` to ~/.gemini/settings.json.',
      }));
  }

  if (flags.autoAccept) {
    recs.push(rec('GCS-OPS-002', 'settings_optimization', 'warning',
      'Permanent tool approval is enabled',
      'Permanent tool approval / auto-accept allows tools to run without future prompts. Disable this for stronger least-privilege security posture.',
      'cli/settings.md',
      {
        impact_points: 3,
        target_path: '~/.gemini/settings.json',
        remediation: 'Set `"security": { "enablePermanentToolApproval": false }` in ~/.gemini/settings.json.',
      }));
  }

  const modelName = manifest.settings?.model?.name || manifest._raw_settings?.model?.name;
  if (!modelName) {
    recs.push(rec('GCS-OPS-003', 'settings_optimization', 'info',
      'No explicit model configured',
      'You are relying on default model routing. Set model.name in settings.json if you need deterministic model behavior or cost control.',
      'cli/settings.md',
      {
        impact_points: 1,
        target_path: '~/.gemini/settings.json',
        remediation: 'Set `"model": { "name": "gemini-3.1-pro-preview" }` (or preferred Flash model) in ~/.gemini/settings.json.',
      }));
  }

  return recs;
}

function checkHooksUtilization(manifest) {
  const recs = [];
  const flags = getSecurityFlags(manifest);

  if (flags.hookCount === 0) {
    recs.push(rec('GCS-OPS-004', 'hooks_utilization', 'info',
      'No lifecycle hooks configured',
      'Hooks let you inject context, validate tool arguments, enforce policies, and log interactions across lifecycle events (SessionStart, BeforeAgent, BeforeTool, AfterTool, etc.).',
      'hooks/index.md',
      {
        impact_points: 4,
        target_path: '~/.gemini/settings.json',
        remediation: 'Add a `hooks` block (e.g. BeforeTool validation or AfterTool formatter) in ~/.gemini/settings.json.',
      }));
  }

  if (flags.hooksDisabled) {
    recs.push(rec('GCS-OPS-005', 'hooks_utilization', 'warning',
      'Hooks are globally disabled',
      'hooksConfig.enabled is set to false, disabling all configured hooks. Re-enable to activate your hook pipeline.',
      'hooks/index.md',
      {
        impact_points: 3,
        target_path: '~/.gemini/settings.json',
        remediation: 'Set `"hooksConfig": { "enabled": true }` in ~/.gemini/settings.json.',
      }));
  }

  return recs;
}

function checkExtensionHealth(manifest) {
  const recs = [];
  const ext = manifest.extensions || {};
  if (!ext.found) return recs;

  const exts = ext.extensions || [];
  const enablement = ext.enablement || {};

  for (const name of exts) {
    if (enablement[name]?.enabled === false) {
      recs.push(rec('GCS-OPS-006', 'extension_health', 'info',
        `Extension "${name}" is installed but disabled`,
        'Disabled extensions still occupy disk space and clutter configuration. Uninstall if unused or re-enable.',
        'cli/settings.md',
        {
          impact_points: 1,
          target_path: `~/.gemini/extensions/${name}`,
          remediation: `Run \`gemini extensions uninstall ${name}\` or re-enable it.`,
        }));
    }
  }

  if (exts.length === 0) {
    recs.push(rec('GCS-OPS-007', 'extension_health', 'info',
      'Extension directory exists but is empty',
      'The ~/.gemini/extensions/ directory exists but contains no extensions. Install useful extensions or remove the empty directory.',
      'cli/settings.md',
      {
        impact_points: 0,
        target_path: '~/.gemini/extensions',
        remediation: 'Run `gemini extensions install <url>` to add extensions.',
      }));
  }

  return recs;
}

function checkContextArchitecture(manifest) {
  const recs = [];
  const repos = manifest.repos || [];
  const anyIgnore = repos.some(r => r._has_geminiignore || r.has_geminiignore);
  if (repos.length > 0 && !anyIgnore && manifest.gemini_cli_installed !== false) {
    recs.push(rec('GCS-OPS-008', 'context_architecture', 'info',
      'No .geminiignore files found in scanned projects',
      'A .geminiignore file works like .gitignore for Gemini CLI context indexing. Use it to exclude build artifacts, lockfiles, and sensitive directories.',
      'cli/gemini-md.md',
      {
        impact_points: 2,
        target_path: `${repos[0].name || '.'}/.geminiignore`,
        remediation: 'Run `gemini-cli-scanner doctor --apply` or add a `.geminiignore` excluding node_modules/, dist/, coverage/, and .env*.',
      }));
  }
  return recs;
}

// ─── Main Advisory Function ──────────────────────────────────────────

function runAdvisory(manifest) {
  const m = manifest || {};
  const geminiInstalled = m.gemini_cli_installed !== false;

  const recommendations = [
    ...checkSecurityHygiene(m),
    ...(geminiInstalled ? checkPolicyHygiene(m) : []),
    ...checkMcpGovernance(m),
    ...(geminiInstalled ? checkGeminiMdQuality(m) : []),
    ...checkInstructionAudit(m),
    ...(geminiInstalled ? checkMemoryHygiene(m) : []),
    ...checkSkillsOptimization(m),
    ...(geminiInstalled ? checkSkillExtraction(m) : []),
    ...(geminiInstalled ? checkSettingsOptimization(m) : []),
    ...(geminiInstalled ? checkHooksUtilization(m) : []),
    ...(geminiInstalled ? checkExtensionHealth(m) : []),
    ...checkContextArchitecture(m),
  ];

  // Sort deterministically by severity (critical -> warning -> info), then impact_points desc
  recommendations.sort((a, b) => {
    const sDiff = (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9);
    if (sDiff !== 0) return sDiff;
    return (b.impact_points || 0) - (a.impact_points || 0);
  });

  const maturity = computeMaturity(recommendations, m.sophistication_score);

  const byCategory = Object.create(null);
  for (const r of recommendations) {
    if (!byCategory[r.category]) byCategory[r.category] = [];
    byCategory[r.category].push(r);
  }
  // Convert to plain object for clean JSON serialization
  const byCategoryPlain = { ...byCategory };

  const critical = recommendations.filter(r => r.severity === 'critical').length;
  const warnings = recommendations.filter(r => r.severity === 'warning').length;
  const info = recommendations.filter(r => r.severity === 'info').length;

  return {
    maturity,
    recommendations,
    summary: {
      total: recommendations.length,
      critical,
      warnings,
      info,
      categories: Object.keys(byCategoryPlain).length,
    },
    by_category: byCategoryPlain,
  };
}

module.exports = { runAdvisory, computeMaturity, MATURITY_TIERS };
