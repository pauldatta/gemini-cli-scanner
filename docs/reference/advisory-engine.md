# Advisory engine and maturity rubric

The v4.0 advisory and scoring engines (`lib/advisor.js` and `lib/scoring.js`) evaluate your AI coding environment using pure, I/O-free functions. Every finding carries a stable `GCS-*` rule ID, severity level, estimated point lift (`impact_points`), copy-paste remediation text, and documentation URL.

## 0-100 6-dimension maturity rubric

v4.0 replaces the legacy 0-67 volume-only score with 6 transparent dimensions that sum directly to 100 points:

| Dimension | Key | Max points | What earns points |
|:---|:---|---:|:---|
| Security and Policy Hygiene | `security_policy` | 25 | Policy TOML rules (5), destructive-command deny rules (5), YOLO disabled or deny-guarded (5), approval-mode/headless/admin policy depth (3), clean settings with no permanent auto-accept or deprecated `tools.exclude` (2), zero exposed secrets or critical security findings (5; penalized up to -10 when secrets or criticals exist) |
| MCP Health and Governance | `mcp_governance` | 15 | MCP server adoption up to 3 servers (6), `mcp.allowed` allowlist active (3), least-privilege `includeTools`/`excludeTools` or `mcpName` policy coverage (3), supply-chain and path hygiene deducting for unpinned packages, broken paths, or hardcoded secrets (3) |
| Context and Memory Quality | `context_memory` | 20 | Global `GEMINI.md` sized 50+ words and <= 4,000 est. tokens (4), recommended sections for style, testing, and architecture/guardrails (3), project context files across repos (4), `.geminiignore` or multi-tier coverage (2), 2+ memory tiers in use (3), non-bloated memory tiers with explicit `autoMemory` (2), zero broken path refs or secrets in instruction files (2) |
| Skill and Workflow Automation | `skill_workflow` | 20 | Installed skills weighted by descriptions (6), average skill quality across frontmatter, Gotchas, Validation, and clean links/secrets (4), active lifecycle hooks (4), custom agents and slash commands (3), active extensions (2), skill extraction health (1) |
| Cross-Tool Hygiene | `cross_tool` | 10 | Adaptive rubric. Single-tool environments earn full 10/10 for internal consistency (4), zero user/workspace shadow conflicts (3), and clean enabled extensions and frontmatter (3). Multi-tool environments earn points for shared portable skills (4), zero cross-tool rule drift or conflicting directives (3), and zero tool lock-in or shadow MCP conflicts (3) |
| Operational and Team Readiness | `ops_readiness` | 10 | Distinct tools used across Gemini CLI and Antigravity sessions (4), session volume (3), explicit `model.name`, project-scoped configs, and admin policies or multi-repo/hub setup (3) |

Single-tool Gemini CLI users can reach 100/100 (Expert) without installing competing tools, because `cross_tool` switches to internal consistency scoring when only one AI tool is detected.

Every scan also populates `sophistication_score.top_lift_actions`, listing up to 5 highest-impact actions ranked by `impact_points` and severity.

## Maturity tiers and critical-finding cap

`computeMaturity(recommendations, sophisticationScore)` maps percentage score to four tiers:

| Tier | Score range | What it means |
|:---|:---|:---|
| 🟢 Expert | 90-100% | Hardened policies, governed MCP servers, clean memory and skills, automation hooks active, zero critical findings |
| 🔵 Advanced | 70-89% | Strong policies, structured context, healthy MCP and skills, zero critical findings |
| 🟡 Intermediate | 50-69% | Active usage with partial governance, or capped here by an unresolved critical finding |
| 🟠 Getting Started | 0-49% | Initial install or sparse governance configuration |

**Critical-finding tier cap.** If any unresolved `critical` finding exists (such as a hardcoded MCP secret, a secret inside `GEMINI.md` or `SKILL.md`, or YOLO mode enabled with no deny rules), `computeMaturity()` caps the tier at `🟡 Intermediate` regardless of the raw numeric score. The manifest records `capped: true`, `uncapped_label`, and `cap_reason`.

## Complete `GCS-*` rule ID catalog

Every finding from `lib/advisor.js` and `lib/scanners.js` uses a stable ID for SARIF 2.1.0 output, scan diffs, and team dashboard rollups.

### Security and secret hygiene (`GCS-SEC-*`)

| Rule ID | Severity | Trigger |
|:---|:---|:---|
| `GCS-SEC-001` | critical | Hardcoded credential detected in MCP server `env`, `headers`, or `args` |
| `GCS-SEC-002` | critical | Potential secret pattern detected in an instruction or memory file |
| `GCS-SEC-003` | critical | Potential secret pattern detected in a `SKILL.md` file |
| `GCS-SEC-004` | warning | MCP server runs an unpinned `npx -y`, `uvx`, or `:latest` package |
| `GCS-SEC-005` | warning | MCP server references a missing local executable or script path |
| `GCS-SEC-006` | critical / warning | Unsafe cross-tool permission default (Claude `bypassPermissions` or `Bash(*)`, Codex `approval_policy = "never"` with `sandbox_mode = "danger-full-access"`) |

### Policy hygiene (`GCS-POL-*`)

| Rule ID | Severity | Trigger |
|:---|:---|:---|
| `GCS-POL-001` | warning | No policy TOML files configured in `~/.gemini/policies/` |
| `GCS-POL-002` | critical | YOLO mode is not disabled and no deny rules cover yolo mode (fires even when zero policies exist) |
| `GCS-POL-003` | warning | Policies exist, but no rule denies destructive commands (`rm -rf`, `git push --force`, etc. via `commandPrefix` string/array or `commandRegex`) |
| `GCS-POL-004` | info | Duplicate policy rule with identical `toolName`, `mcpName`, `commandPrefix`, `commandRegex`, `argsPattern`, `modes`, and `interactive` tuple |
| `GCS-POL-005` | warning | Deprecated `tools.exclude` is still configured in `settings.json` |
| `GCS-POL-006` | warning | Policy rules exist, but none specify approval `modes` |
| `GCS-POL-007` | warning | Mode-specific rules exist, but none cover `plan` mode |
| `GCS-POL-008` | warning | One or more Gemini MCP servers lack `mcpName`-scoped policy rules |
| `GCS-POL-009` | info | One or more `decision = "deny"` rules omit `denyMessage` |
| `GCS-POL-010` | info | Active sessions exist, but no rules set `interactive = false` for headless runs |
| `GCS-POL-011` | info | One or more rules rely on `commandRegex` (fragility reminder) |
| `GCS-POL-012` | info | System-level admin policies absent or unreadable due to permissions |

### MCP governance (`GCS-MCP-*`)

| Rule ID | Severity | Trigger |
|:---|:---|:---|
| `GCS-MCP-001` | warning | Global or repository Gemini MCP servers exist with no `mcp.allowed` allowlist |
| `GCS-MCP-002` | info | Configured MCP server is not listed in `mcp.allowed` |
| `GCS-MCP-003` | info | Global MCP server defines neither `includeTools` nor `excludeTools` |
| `GCS-MCP-004` | info | Same MCP server defined in global `~/.gemini/settings.json` and repo `.gemini/settings.json` (workspace settings override user settings) |
| `GCS-MCP-005` | info | Same MCP server name defined across tools or scopes with conflicting transport, command, or args |

### Memory and instruction file audit (`GCS-MEM-*`)

| Rule ID | Severity | Trigger |
|:---|:---|:---|
| `GCS-MEM-001` | warning | Missing global `~/.gemini/GEMINI.md` (emitted once, never duplicated) |
| `GCS-MEM-002` | info | Global `GEMINI.md` has fewer than 50 words |
| `GCS-MEM-003` | info | Global `GEMINI.md` misses recommended Coding Style or Testing Preferences sections |
| `GCS-MEM-004` | warning / critical | Instruction file exceeds 2,500 est. tokens (`warning`) or 6,000 est. tokens (`critical`), or private `MEMORY.md` exceeds 5,000 words (`warning`) |
| `GCS-MEM-005` | warning | Combined global and private memory startup tax exceeds 8,000 est. tokens |
| `GCS-MEM-006` | warning | Broken relative markdown links or `@path/to/file` imports in an instruction file |
| `GCS-MEM-007` | warning / info | Cross-tool rule drift in a repo: missing `GEMINI.md` alongside sibling tool docs, 4x word-count divergence, or sibling files modified more than 30 days apart (`info`) |
| `GCS-MEM-008` | warning | Sibling instruction files in the same repo mandate conflicting package managers or test runners |
| `GCS-MEM-009` | warning | Duplicate bullet facts repeated between global `GEMINI.md` and private project `MEMORY.md` |
| `GCS-MEM-010` | info | Missing private memory after 10+ sessions, unconfigured `autoMemory`, or only 1 memory tier in use |
| `GCS-MEM-011` | info | Repository instruction file lacks Build/Test or Architecture sections |

### Skills linter and extraction health (`GCS-SKL-*`)

| Rule ID | Severity | Trigger |
|:---|:---|:---|
| `GCS-SKL-001` | warning | Skill has no `description` in YAML frontmatter |
| `GCS-SKL-002` | warning | Skill has invalid YAML frontmatter or `name` is not kebab-case / mismatches directory name |
| `GCS-SKL-003` | info | Skill description is shorter than 20 characters or lacks concrete trigger phrasing |
| `GCS-SKL-004` | info | Gemini skill is missing a `## Gotchas` section |
| `GCS-SKL-005` | info | Gemini skill is missing a `## Validation` section |
| `GCS-SKL-006` | warning | Monolithic `SKILL.md` exceeds 500 lines or 3,000 est. tokens with no `references/` or `scripts/` split |
| `GCS-SKL-007` | warning | Dead relative file or script links inside `SKILL.md` |
| `GCS-SKL-008` | info | Skill shared across multiple tools hardcodes tool-specific identifiers (`run_shell_command`, `Bash`, `Edit`, `replace_file_content`, etc.) |
| `GCS-SKL-009` | info | Same skill name exists in both `~/.gemini/skills/` and repo `.gemini/skills/` |
| `GCS-SKL-010` | warning | Skill extraction inbox has 3 or more unreviewed skills |
| `GCS-SKL-011` | warning / info | Skill extraction inactive for over 14 days (`warning`) or never run after 10+ sessions (`info`) |
| `GCS-SKL-012` | warning | Stale `.extraction.lock` file older than 30 minutes |
| `GCS-SKL-013` | info | Pending skill patches awaiting review |
| `GCS-SKL-014` | warning | Dangling symlink inside a skill or extension directory |

### Operations, settings, hooks, extensions, and context (`GCS-OPS-*`)

| Rule ID | Severity | Trigger |
|:---|:---|:---|
| `GCS-OPS-001` | info | `security.disableYoloMode` is not enabled |
| `GCS-OPS-002` | warning | Permanent tool approval / auto-accept is enabled |
| `GCS-OPS-003` | info | No explicit `model.name` configured in `settings.json` |
| `GCS-OPS-004` | info | No lifecycle hooks configured |
| `GCS-OPS-005` | warning | `hooksConfig.enabled` is set to `false` |
| `GCS-OPS-006` | info | Installed extension is currently disabled |
| `GCS-OPS-007` | info | `~/.gemini/extensions/` exists but is empty |
| `GCS-OPS-008` | info | Scanned repositories have no `.geminiignore` file |

When `gemini_cli_installed` is `false`, `runAdvisory()` suppresses Gemini-CLI-only checks while still running cross-tool security hygiene, instruction file auditing, and `SKILL.md` linting.

## Output JSON schema

In `gemini-env-manifest.json`, scoring and advisory data appear under two top-level keys:

```json
{
  "sophistication_score": {
    "score": 85,
    "total": 85,
    "max": 100,
    "percentage": 85,
    "version": "4.0",
    "breakdown": {
      "security_policy": { "earned": 25, "max": 25, "label": "Security & Policy Hygiene", "detail": "..." },
      "mcp_governance":  { "earned": 11, "max": 15, "label": "MCP Health & Governance", "detail": "..." },
      "context_memory":  { "earned": 20, "max": 20, "label": "Context & Memory Quality", "detail": "..." },
      "skill_workflow":  { "earned": 18, "max": 20, "label": "Skill & Workflow Automation", "detail": "..." },
      "cross_tool":      { "earned": 8,  "max": 10, "label": "Cross-Tool Hygiene", "detail": "..." },
      "ops_readiness":   { "earned": 3,  "max": 10, "label": "Operational & Team Readiness", "detail": "..." }
    },
    "top_lift_actions": [
      { "title": "...", "rule_id": "GCS-SEC-004", "potential_points": 2, "category": "security_hygiene", "severity": "warning" }
    ]
  },
  "advisory": {
    "maturity": { "score": 85, "max": 100, "percentage": 85, "label": "Advanced", "emoji": "🔵" },
    "summary": { "total": 6, "critical": 0, "warnings": 2, "info": 4, "categories": 4 },
    "recommendations": [
      { "rule_id": "GCS-SEC-004", "category": "security_hygiene", "severity": "warning", "title": "...", "detail": "...", "target_path": "...", "remediation": "...", "doc_url": "...", "impact_points": 2 }
    ],
    "by_category": {}
  }
}
```

`total` stays alongside `score` so legacy v3 consumers continue reading manifests without breaking.
