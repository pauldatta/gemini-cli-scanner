# AI Coding Environment Scan Report

**Scan Date:** 2026-12-25T00:36:22.103Z  |  **Scanner:** v4.0.0

## Executive Summary

| Metric | Value |
|:---|:---|
| **Maturity Score** | **88/100** (88%) — 🔵 Advanced |
| **Advisory Findings** | 🔴 0 critical · ⚠️ 3 warnings · ℹ️ 4 info |
| **Detected AI Tools** | Gemini CLI, Claude Code, Antigravity, Cursor, Codex CLI |
| **MCP Servers / Skills** | 2 MCP server(s) · 2 Gemini skill(s) |
| **Startup Context Tax** | ~247 est. tokens |

## Maturity Score: 88/100

| Dimension | Earned | Max | Details |
|:---|---:|---:|:---|
| Security & Policy Hygiene | 25 | 25 | 3 policy rule(s), destructive-cmd deny, YOLO disabled, mode/admin depth, 0 secrets exposed |
| MCP Health & Governance | 11 | 15 | 2 server(s), allowlist active, 1/2 least-priv, 1 unpinned, 0 broken, 0 secret |
| Context & Memory Quality | 18 | 20 | global MD (95w), 2 project context file(s), .geminiignore active, 2 memory tiers, 1 broken path ref(s) |
| Skill & Workflow Automation | 18 | 20 | 2 skill(s) (90% quality), 2 hook(s), 1 agents, 2 commands, 2 active ext(s) |
| Cross-Tool Hygiene | 8 | 10 | 5 AI tools, 1 shared skill(s), no rule drift |
| Operational & Team Readiness | 8 | 10 | 6 tools used, 6 sessions |

### 🚀 Top Score-Lift Actions

| Action | Rule | Est. Lift |
|:---|:---|---:|
| Unpinned package in MCP server "terraform-mcp" | `GCS-SEC-004` | +2 pts |
| 1 MCP server(s) have no policy rules | `GCS-POL-008` | +2 pts |
| 1 stale/broken path reference(s) in GEMINI.md | `GCS-MEM-006` | +2 pts |
| No admin (system-level) policies detected | `GCS-POL-012` | +1 pts |
| MCP server "terraform-mcp" has no tool filtering | `GCS-MCP-003` | +1 pts |

## 🛡️ Security, Policy & Hooks Posture

| Control | Status |
|:---|:---|
| Policy Engine Rules | ✅ 3 rule(s) |
| Admin Policies | — Not detected |
| YOLO Mode | ✅ Disabled |
| Permanent Tool Approval | ✅ Disabled |
| MCP Allowlist | ✅ Configured |
| Lifecycle Hooks | ✅ 2 hook(s) (AfterTool, BeforeTool) |
| Explicit Model | `gemini-3.1-pro-preview` |

### 🔐 Security Findings (1)

| Severity | Rule | Source | Detail |
|:---|:---|:---|:---|
| ⚠️ warning | `GCS-SEC-004` | terraform-mcp | MCP server "terraform-mcp" (gemini) executes an unpinned package (unpinned_npx: npx -y @hashicorp/terraform-mcp-server). |

## MCP Servers (2)

| Server | Tool | Scope | Transport | Command | Pinned | Path | Secrets |
|:---|:---|:---|:---|:---|:---|:---|:---|
| **github-mcp** | gemini | global | stdio | `npx` | ✅ Yes | ✅ OK | ✅ Clean |
| **terraform-mcp** | gemini | global | stdio | `npx` | ⚠️ No | ✅ OK | ✅ Clean |

## Gemini Skills (2)

| Skill | Origin | Lint | Description |
|:---|:---|:---|:---|
| **pr-reviewer** | 🤖 Auto | ✅ OK | Reviews pull request diffs for correctness, security, and test gaps. Use when re |
| **release-notes** | ✍️ User | ✅ OK | Drafts release notes. |

### 📊 Extraction Activity

- **Last run:** 2026-12-23
- **Total runs:** 2
- **Skills created:** 1
- **Sessions processed:** 10

## Claude Code Skills (2)

- **pr-reviewer** — Reviews pull requests for security and test gaps. Use when reviewing code.
- **sql-explainer** — Explains slow SQL query plans and index choices. Use when optimizing database queries.

## Custom Agents (1)

- **security-auditor** (agents) — Reviews config files and PRs for credential leaks and unsafe permissions.

## Custom Commands (2)

- `/audit`
- `/release-check`

## Extensions (2)

- ✅ **code-review**
- ✅ **gemini-cli-scanner**

## Conversation Intelligence

- **Sessions:** 6
- **Timespan:** 2026-12-19 → 2026-12-24
- **Total Tokens:** 203,520

### Top Tools
| Tool | Calls |
|:---|---:|
| `run_shell_command` | 12 |
| `read_file` | 6 |
| `mcp_github-mcp_get_pull_request` | 6 |
| `write_file` | 6 |
| `grep_search` | 6 |
| `replace_file_content` | 6 |

### Models Used

- `gemini-3-flash-preview`: 9 turns
- `gemini-3.1-pro-preview`: 3 turns

## 💡 Suggested Skills (4)

These skills were identified from your environment, tool workflows, and conversation patterns.

### `sql-explainer` *(offline deterministic)*

**Description:** Explains slow SQL query plans and index choices. Use when optimizing database queries.

**Rationale:** Already configured in Claude Code but missing from ~/.gemini/skills/. Porting keeps your workflows portable across tools.

**Install Path:** `~/.gemini/skills/sql-explainer/SKILL.md`

```markdown
---
name: sql-explainer
description: Explains slow SQL query plans and index choices. Use when optimizing database queries.
---
# sql-explainer

## When to Use
Already configured in Claude Code but missing from ~/.gemini/skills/. Porting keeps your workflows portable across tools.

## Procedure
1. Review the existing Claude Code skill instructions for `sql-explainer`.
2. Replace any tool-specific identifiers with portable procedural steps.
3. Test activation in a Gemini CLI session with representative prompts.

## Gotchas
- Verify any scripts or references from Claude Code are copied alongside SKILL.md.
- Confirm destructive operations require explicit user confirmation.

## Validation
- Verify `~/.gemini/skills/sql-explainer/SKILL.md` loads cleanly and activates on trigger phrases.

```

### `k8s-workload-debugger` *(offline deterministic)*

**Description:** Diagnoses failing Kubernetes pods, events, and logs. Use when debugging CrashLoopBackOff, OOMKilled, or rollout failures.

**Rationale:** Detected 6 `kubectl` invocations across recorded sessions without a dedicated Gemini skill.

**Install Path:** `~/.gemini/skills/k8s-workload-debugger/SKILL.md`

```markdown
---
name: k8s-workload-debugger
description: Diagnoses failing Kubernetes pods, events, and logs. Use when debugging CrashLoopBackOff, OOMKilled, or rollout failures.
---
# k8s-workload-debugger

## When to Use
Detected 6 `kubectl` invocations across recorded sessions without a dedicated Gemini skill.

## Procedure
1. Inspect workload status with `kubectl get pods -A` or scoped `-n <namespace>`.
2. Inspect recent events with `kubectl describe pod <pod> -n <namespace>`.
3. Fetch current and previous logs with `kubectl logs <pod> --previous --tail=200`.
4. Check resource pressure (`kubectl top pods`) before proposing manifest edits.

## Gotchas
- Always verify `kubectl config current-context` before mutating cluster state.
- Never run `kubectl delete` or `kubectl apply` against production without explicit user confirmation.

## Validation
- Re-run `kubectl get pods -n <namespace>` and confirm `Ready` and `0` new restarts.

```

### `terraform-safe-plan` *(offline deterministic)*

**Description:** Validates, formats, and plans Terraform changes safely. Use when editing .tf files or reviewing infrastructure diffs.

**Rationale:** Detected 6 `terraform` invocations across recorded sessions without a dedicated Gemini skill.

**Install Path:** `~/.gemini/skills/terraform-safe-plan/SKILL.md`

```markdown
---
name: terraform-safe-plan
description: Validates, formats, and plans Terraform changes safely. Use when editing .tf files or reviewing infrastructure diffs.
---
# terraform-safe-plan

## When to Use
Detected 6 `terraform` invocations across recorded sessions without a dedicated Gemini skill.

## Procedure
1. Run `terraform fmt -check -recursive` and `terraform validate`.
2. Run `terraform plan -out=tfplan` and summarize creates, updates, and destroys.
3. Flag any destructive replacements (`-/+`) or IAM/network changes explicitly.

## Gotchas
- Never run `terraform apply -auto-approve` without explicit human approval.
- Never inspect or commit `.tfstate` files or `.tfvars` containing secrets.

## Validation
- Confirm `terraform validate` exits 0 and plan summary matches intended resource delta.

```

### `github-mcp-workflow` *(offline deterministic)*

**Description:** Standardizes repeatable github-mcp MCP operations. Use when automating multi-step github-mcp tasks.

**Rationale:** Called github-mcp MCP tools 6 times (mcp_github-mcp_get_pull_request).

**Install Path:** `~/.gemini/skills/github-mcp-workflow/SKILL.md`

```markdown
---
name: github-mcp-workflow
description: Standardizes repeatable github-mcp MCP operations. Use when automating multi-step github-mcp tasks.
---
# github-mcp-workflow

## When to Use
Called github-mcp MCP tools 6 times (mcp_github-mcp_get_pull_request).

## Procedure
1. Confirm the `github-mcp` MCP server is reachable with a read-only call first.
2. Execute the scoped workflow using: `mcp_github-mcp_get_pull_request`.
3. Summarize state changes and verify outputs before completing.

## Gotchas
- Restrict `github-mcp` with `includeTools` in settings.json to enforce least privilege.
- Confirm write/mutating MCP calls with the user before execution.

## Validation
- Re-query state using a read-only `github-mcp` MCP tool to confirm expected results.

```


## 🧠 Memory Architecture

| Tier | Status | Words | Files |
|:---|:---|---:|---:|
| Global Personal | ✅ Active | 95 | 1 |
| Extension Context | — Not detected | — | — |
| Project Shared | ✅ Active (1 repos) | 17 | 1 |
| Private Project | ✅ Active (1 projects) | 19 | 1 |

**Auto-Memory:** Enabled
**Total memory footprint:** 131 words across 3 file(s) (~174 est. tokens)

### 📄 Instruction File Audit (10)

| File | Scope | Tool | Words | Est. Tokens | Issues |
|:---|:---|:---|---:|---:|:---|
| `GEMINI.md` | global | gemini | 95 | 164 | ✅ Clean |
| `CLAUDE.md` | global | claude | 10 | 14 | ✅ Clean |
| `GEMINI.md` | repo | gemini | 17 | 23 | ✅ Clean |
| `rules/typescript.mdc` | global | cursor | 13 | 24 | ✅ Clean |
| `AGENTS.md` | global | codex | 8 | 12 | ✅ Clean |
| `tmp/a1b2c3d4e5f6/memory/MEMORY.md` | private_memory | gemini | 19 | 33 | ✅ Clean |
| `GEMINI.md` | repo | gemini | 20 | 42 | ⚠️ 1 broken ref(s) |
| `CLAUDE.md` | repo | claude | 14 | 18 | ✅ Clean |
| `AGENTS.md` | repo | universal | 10 | 17 | ✅ Clean |
| `GEMINI.md` | repo | gemini | 14 | 24 | ✅ Clean |

## Code Repositories (2)

### 📁 cloud-platform-api

`~/Code/cloud-platform-api`

- **Stack:** node
- **Context Filter:** ✅ `.geminiignore` present
- **GEMINI.md** — 20 words, sections: Cloud Platform API, Build and Test
- **CLAUDE.md** — 14 words, sections: Cloud Platform API, Commands
- **AGENTS.md** — 10 words

### 📁 infra-terraform

`~/Code/infra-terraform`

- **Stack:** terraform
- **GEMINI.md** — 14 words, sections: Infra Terraform, Commands


## 🧰 AI Tool Ecosystem

| Tool | Status | Skills | Details |
|:---|:---|---:|:---|
| Gemini CLI | ✅ Installed | 2 | Primary environment |
| Claude Code | ✅ Found | 2 | 1 CLAUDE.md |
| Antigravity Desktop | ✅ Found | 1 |  |
| Agents Hub (~/.agents) | ✅ Found | 1 | Configured |
| Cursor | ✅ Found | 0 | 1 rules |
| Codex CLI | ✅ Found | 0 | AGENTS.md |

### 🔄 Cross-Tool Skill Overlap (1 shared)

- **pr-reviewer** — found in: gemini, claude, antigravity, agents-hub

### 🎯 Unique Skills by Tool

- **gemini** (1): release-notes
- **claude** (1): sql-explainer

> **Total unique skills across all tools:** 3

## 🩺 Best Practices Advisory

**Maturity Rating:** 🔵 **Advanced** (88/100)

| Metric | Count |
|:---|---:|
| Critical | 0 |
| Warnings | 3 |
| Info | 4 |
| **Total** | **7** |

### Security & Secret Hygiene

#### ⚠️ Unpinned package in MCP server "terraform-mcp" `GCS-SEC-004` *(+2 pts)*

MCP server "terraform-mcp" (gemini) runs an unpinned command (unpinned_npx). Pin an explicit version (e.g. pkg@1.2.3) to mitigate supply-chain drift.

- **Target:** `~/.gemini/settings.json`
- **Quick Fix:** Pin an explicit package version in "terraform-mcp" args (e.g. "@scope/mcp-server@1.2.3" instead of unpinned npx -y / :latest).

🔗 [Documentation](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/enterprise.md)


### Policy Hygiene

#### ⚠️ 1 MCP server(s) have no policy rules `GCS-POL-008` *(+2 pts)*

Servers without mcpName-scoped rules: terraform-mcp. Add rules with mcpName to enforce per-server governance.

- **Target:** `~/.gemini/policies/mcp.toml`
- **Quick Fix:** Add [[rule]] entries with mcpName = "terraform-mcp" to govern MCP tool execution.

🔗 [Documentation](https://github.com/google-gemini/gemini-cli/blob/main/docs/reference/policy-engine.md)

#### ℹ️ No admin (system-level) policies detected `GCS-POL-012` *(+1 pts)*

System-level policies in /Library/Application Support/GeminiCli/policies/ or /etc/gemini-cli/policies/ are not present. In enterprise environments, these enforce org-wide baselines.

🔗 [Documentation](https://github.com/google-gemini/gemini-cli/blob/main/docs/reference/policy-engine.md)


### Memory & Instruction Audit

#### ⚠️ 1 stale/broken path reference(s) in GEMINI.md `GCS-MEM-006` *(+2 pts)*

GEMINI.md references path(s) that do not exist on disk: docs/missing-runbook.md. Broken paths mislead the agent into wasted file lookups.

- **Target:** `GEMINI.md`
- **Quick Fix:** Update or remove dead path references (docs/missing-runbook.md) in GEMINI.md.

🔗 [Documentation](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/gemini-md.md)


### MCP Governance

#### ℹ️ MCP server "terraform-mcp" has no tool filtering `GCS-MCP-003` *(+1 pts)*

Server "terraform-mcp" exposes all of its tools to the model. Use includeTools (or excludeTools) to restrict to only required tools (principle of least privilege).

- **Target:** `~/.gemini/settings.json`
- **Quick Fix:** Add `"includeTools": ["..."]` under mcpServers["terraform-mcp"] in ~/.gemini/settings.json.

🔗 [Documentation](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/enterprise.md)


### Skills Optimization & Linting

#### ℹ️ Skill "release-notes" has a weak trigger description `GCS-SKL-003` *(+1 pts)*

Description "Drafts release notes." is brief or lacks activation criteria. Specify concrete trigger scenarios ("Use when...") so the agent activates it accurately.

- **Target:** `release-notes/SKILL.md`
- **Quick Fix:** Rewrite description in release-notes/SKILL.md to include explicit "Use when..." trigger criteria.

🔗 [Documentation](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/skills.md)

#### ℹ️ Skill "release-notes" missing Validation section `GCS-SKL-005` *(+1 pts)*

Add a "## Validation" section with verification commands so the agent can confirm multi-step workflows succeeded.

- **Target:** `release-notes/SKILL.md`
- **Quick Fix:** Append a `## Validation` section with concrete check commands to release-notes/SKILL.md.

🔗 [Documentation](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/skills.md)


---
*Generated by gemini-cli-scanner. Review before sharing.*
