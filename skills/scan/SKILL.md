---
name: scan
description: Scan your AI coding tool ecosystem across 17 tools including Gemini CLI, Claude Code, Antigravity (Desktop, CLI, IDE), Jetski, Cursor, Codex CLI, GitHub Copilot, Cline/Roo, Continue, Windsurf, JetBrains AI, OpenCode, Zed, and Aider. Audits security and MCP hygiene, instruction files, and SKILL.md quality, computes a 0-100 maturity score across 6 dimensions, exports Markdown/SARIF/HTML, diffs baselines, and runs safe doctor checks. Use when the user asks to audit their environment, check their setup, scan their tools, or get skill suggestions.
---

# Scan AI coding environment

Audit your AI coding tool ecosystem, check security and MCP hygiene, and discover reusable skills. Runs with zero runtime dependencies on Node.js 18 or later.

## When to use

- The user asks to "scan my environment", "audit my setup", or "check my tools".
- The user wants their 0-100 maturity score, security findings, or prioritized remediation steps.
- The user wants to check MCP configs for hardcoded secrets, unpinned `npx -y` packages, or broken paths.
- The user wants to lint `SKILL.md` files or detect rule drift across `GEMINI.md`, `CLAUDE.md`, and `AGENTS.md`.
- The user wants reusable skill suggestions from usage patterns.

## Quick scan (no API key)

Run a headless environment scan without AI calls:

```bash
npx gemini-cli-scanner@latest --skip-suggestions
```

Output lands in `scan-results/`:
- `gemini-env-manifest.json` (privacy-collapsed JSON manifest)
- `gemini-env-report.md` (full local Markdown report)

## Full scan (hybrid skill suggestions)

Offline deterministic suggestions run with no credentials. To add the two-stage Gemini REST pipeline, set one of these:

```bash
echo "$GEMINI_API_KEY"
echo "$GOOGLE_API_KEY"
echo "$GOOGLE_CLOUD_PROJECT"
```

Then run:

```bash
npx gemini-cli-scanner@latest --format all
```

## Scan with repositories, diff, CI gates, and doctor

```bash
# Discover git repos recursively under ~/Code
npx gemini-cli-scanner@latest --repos ~/Code --skip-suggestions

# Override discovery depth and lookback window
npx gemini-cli-scanner@latest --repos ~/Code --repo-depth 4 --chat-days 30 --format all

# Compare against a prior manifest
npx gemini-cli-scanner@latest --diff ./baseline-manifest.json --skip-suggestions

# Enforce CI thresholds (exit code 2 on violation)
npx gemini-cli-scanner@latest --skip-suggestions --min-score 70 --fail-on critical

# Dry-run hygiene checks (pass --apply for safe scaffolding and stale lock cleanup)
npx gemini-cli-scanner@latest doctor
```

## Read and present results

After scanning, inspect the generated outputs:

1. Read `scan-results/gemini-env-report.md` (and `scan-results/gemini-env-manifest.json` if summarizing structured counts).
2. Present to the user:
   - Maturity score (0-100), tier, any critical-finding tier cap, and the 6-dimension breakdown.
   - Top score-lift actions and critical or warning findings (MCP secrets, unpinned packages, YOLO without deny rules, broken refs, skill lint issues).
   - Detected ecosystem tools and cross-tool skill overlap.
   - Offline or AI-generated skill suggestions with install paths.

## Common CLI options

| Flag | Purpose |
|:---|:---|
| `--skip-suggestions` | Skip skill suggestions |
| `--repos PATH` | Scan code repositories (recursive up to `--repo-depth`, default 3) |
| `--chat-days N` | Limit conversation and Antigravity brain history to the last N days |
| `--format FMT` | Output format: `md`, `json`, `sarif`, `html`, or `all` |
| `--diff PATH` | Compare against a baseline manifest JSON (also `diff <baseline.json>`) |
| `--min-score N` | Exit code 2 if score is below N (0-100) |
| `--fail-on LEVEL` | Exit code 2 on `critical` or `warning` findings |
| `--only LIST` / `--exclude LIST` | Filter specific scanner modules |
| `--model ID` | Override Gemini model ID for AI suggestions |
| `--json` | Write JSON manifest to stdout |
| `--include-prompts` | Disable privacy collapse in the JSON manifest |
| `-o`, `--output`, `--output-dir PATH` | Output directory (default: `./scan-results`) |
| `doctor [--apply]` | Inspect or apply safe non-destructive fixes |
| `dashboard [--source DIR]` | Launch local Team Scanner Dashboard on `127.0.0.1:3847` |

## What gets scanned

- **Gemini CLI:** Settings, MCP inventory, hooks, custom commands, skills, agents, extensions, v0.40+ and admin policies, conversations, 4-tier memory, and skill extraction state.
- **Claude Code:** Settings, hooks, permissions, MCP servers (`~/.claude.json`), skills, agents, commands, rules, and `CLAUDE.md`.
- **Antigravity and Jetski:** Desktop, CLI, and IDE flavors (brain intelligence, skills, plugins, settings, MCP servers), Jetski skills, and `~/.agents/skills`.
- **Other ecosystems:** Cursor, Codex CLI, GitHub Copilot/VS Code, Cline/Roo Code, Continue, Windsurf, JetBrains AI/Junie, OpenCode, Zed, and Aider.
- **Repositories:** `GEMINI.md`, `CLAUDE.md`, `AGENTS.md`, `.mcp.json`, tool config folders, ignore files, and detected tech stacks.

## Gotchas

- Everything runs locally with zero runtime dependencies. No external calls happen unless AI credentials are set (for skill suggestions) or the release update check runs (disable with `--skip-update-check`).
- The JSON manifest strips raw settings, markdown contents, policy files, raw prompts across all Antigravity/Jetski flavors, secrets, and OS home paths by default.
- Non-TTY runs route directly to the headless scanner rather than opening the interactive TUI.

## Validation

After presenting the report, ask the user:
1. Which critical or warning findings they want to fix first (or whether to run `doctor --apply`).
2. Whether any suggested skills should be installed into `~/.gemini/skills/`.
