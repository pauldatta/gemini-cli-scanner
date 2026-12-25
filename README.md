# gemini-cli-scanner

[![Tests](https://github.com/pauldatta/gemini-cli-scanner/actions/workflows/test.yml/badge.svg)](https://github.com/pauldatta/gemini-cli-scanner/actions/workflows/test.yml)
[![npm version](https://img.shields.io/npm/v/gemini-cli-scanner)](https://www.npmjs.com/package/gemini-cli-scanner)
[![Node.js](https://img.shields.io/badge/node-%E2%89%A518-brightgreen)](https://nodejs.org)
[![License](https://img.shields.io/github/license/pauldatta/gemini-cli-scanner)](LICENSE)

Zero-dependency security, MCP hygiene, and maturity auditor across 17 AI coding tools: Gemini CLI, Claude Code, Antigravity 2.0 (Desktop, CLI, IDE), Jetski, Agents Hub, Cursor, OpenAI Codex CLI, GitHub Copilot, Cline/Roo Code, Continue, Windsurf, JetBrains AI/Junie, OpenCode, Zed, and Aider.

<p align="center">
  <img src="docs/public/images/tui-main-menu.png" alt="gemini-cli-scanner TUI" width="520">
</p>

## Quick start

```bash
npx gemini-cli-scanner
```

No install required, zero runtime npm dependencies, Node.js 18+. Running with no flags in an interactive terminal launches the TUI:

| Menu item | What it does |
|:---|:---|
| Quick Scan | Audits local tools and optional repos without skill suggestions (fast, no API key) |
| Full Scan | Runs the environment audit plus the two-stage Gemini REST skill suggestion pipeline |
| View Report | Opens the Markdown report with `t` section jump and `/` search |
| Maturity Dashboard | Displays the 0-100 6-dimension rubric, security and MCP summary, and `a`/`c`/`w` filters |
| Team Dashboard | Starts the local loopback web dashboard on `127.0.0.1:3847` |
| Auth Settings | Switches Vertex AI and API key credentials with masked input |

### Headless mode, CI gates, diff, and doctor

Passing any flag or subcommand (or running in a non-TTY shell) routes directly to headless mode:

```bash
# Quick scan (privacy-collapsed JSON + Markdown)
npx gemini-cli-scanner --skip-suggestions

# Scan code repos recursively and emit JSON, Markdown, SARIF 2.1.0, and HTML
npx gemini-cli-scanner --repos ~/Code --chat-days 30 --format all

# Compare against a prior scan manifest
npx gemini-cli-scanner --skip-suggestions --diff ./baseline-manifest.json

# CI gate (exits with code 2 on violation)
npx gemini-cli-scanner --skip-suggestions --format sarif --min-score 75 --fail-on critical

# Environment doctor (dry-run by default; pass --apply for safe fixes with .bak backups)
npx gemini-cli-scanner doctor
npx gemini-cli-scanner doctor --apply
```

## What v4.0 audits

1. **17 AI coding tools and repositories.** Scans global configs plus repo-level `GEMINI.md`, `CLAUDE.md`, `AGENTS.md`, `.mcp.json`, `.gemini/`, `.claude/`, `.cursor/`, `.github/copilot-instructions.md`, `.clinerules`/`.roorules`, `.windsurfrules`, `.junie/`, ignore files, and tech stacks.
2. **Pre-redaction security and MCP hygiene.** Flags hardcoded credentials across 24 patterns, unpinned `npx`/`uvx`/Docker MCP packages, broken local MCP paths, cross-tool MCP conflicts, dangling symlinks, and unsafe permission defaults without ever storing secret values.
3. **Instruction file audit and `SKILL.md` linter.** Measures always-on startup token tax, finds dead local links and `@include` refs, catches cross-tool rule drift and conflicting directives, and lints `SKILL.md` frontmatter, size, links, secrets, and tool lock-in.
4. **0-100 governance scoring.** Scores 6 weighted dimensions with prioritized Top Score-Lift Actions and caps maturity at Intermediate when critical findings stay open.
5. **Hybrid skill suggestions.** Generates offline deterministic `SKILL.md` templates with no API key, and adds a zero-SDK two-stage Gemini REST pipeline when credentials are configured.
6. **Multi-format reporting and Team Dashboard.** Exports privacy-collapsed JSON, Markdown, SARIF 2.1.0, standalone strict-CSP HTML, and aggregates team manifests in a hardened local web dashboard.

Read the full breakdown in [What changed in v4.0](docs/guide/v4-enhancements.md).

## Maturity model

The 0-100 rubric evaluates 6 dimensions (`security_policy` 25, `mcp_governance` 15, `context_memory` 20, `skill_workflow` 20, adaptive `cross_tool` 10, `ops_readiness` 10) and assigns a tier:

| Tier | Score | Meaning |
|:---|:---|:---|
| 🟢 Expert | 90-100 | Hardened policies, governed MCP servers, clean memory and skills, active hooks, zero critical findings |
| 🔵 Advanced | 70-89 | Strong policies, structured context, healthy MCP and skills, zero critical findings |
| 🟡 Intermediate | 50-69 | Active usage with partial governance, or capped here by an unresolved critical finding |
| 🟠 Getting Started | 0-49 | Initial install or minimal governance config |

Unresolved `critical` findings cap the tier at `🟡 Intermediate` regardless of raw score.

See [Advisory engine and maturity rubric](docs/reference/advisory-engine.md) for all 6 dimensions and the complete `GCS-*` rule ID catalog.

## Install as agent skill or Gemini CLI extension

```bash
# Agent skill (works across Gemini CLI, Claude Code, Cursor, Codex, and more)
npx skills add pauldatta/gemini-cli-scanner@scan -g -y

# Gemini CLI extension (/scan and /scan-repos slash commands, zero install step)
gemini extensions install https://github.com/pauldatta/gemini-cli-scanner
```

## Partial environments

When `~/.gemini` does not exist, the scanner sets `gemini_cli_installed: false`, skips Gemini-only checks, and audits all other installed tools and repositories cleanly with exit code `0`.

## Optional AI credentials

Offline deterministic skill suggestions work with no credentials. To enable the two-stage Gemini REST pipeline, set one of:

```bash
# Option A: Gemini Developer API (GEMINI_API_KEY or GOOGLE_API_KEY)
export GEMINI_API_KEY="your-key"

# Option B: Vertex AI via gcloud ADC
export GOOGLE_CLOUD_PROJECT="your-gcp-project"
```

See [Skill suggestions](docs/reference/skill-suggestions.md) for live model chains, `--model` overrides, and clustering thresholds.

## CLI options

```
gemini-cli-scanner [scan | doctor | diff | dashboard] [OPTIONS]

-v, --version              Show version and exit
-h, --help                 Show usage help and exit
--gemini-dir PATH          Path to .gemini dir (defaults to <home-dir>/.gemini)
--home-dir PATH            Home directory for ecosystem scans (default: ~)
-o, --output, --output-dir Output directory (default: ./scan-results)
--repos PATH [PATH..]      Code repo paths or parent directories to scan
--repo-depth N             Max recursive repo discovery depth (default: 3, 1-20)
--chat-days N              Limit conversation and Antigravity history to last N days
--only LIST                Comma-separated scanner allowlist
--exclude LIST             Comma-separated scanners to skip
--format FMT               Output format: md | json | sarif | html | all (default: md)
--json-only                Write JSON manifest only (alias for --format json)
--json                     Write JSON manifest to stdout (implies --quiet)
-q, --quiet                Suppress progress output
--diff PATH                Compare against a baseline manifest JSON
--min-score N              CI gate: exit 2 if maturity score < N (0-100)
--fail-on LEVEL            CI gate: exit 2 on critical or warning findings
--fix                      Run environment doctor checks (dry-run by default)
--apply                    With doctor/--fix, apply safe non-destructive fixes (.bak backups)
--skip-suggestions         Skip skill suggestion step
--model ID                 Override Gemini model ID for AI skill suggestions
--include-prompts          Disable privacy collapse in JSON manifest
--skip-update-check        Skip remote release check
```

See [CLI and TUI reference](docs/reference/cli-tui.md) for every flag, exit code, and keyboard shortcut.

## Team dashboard

Aggregate privacy-collapsed engineer manifests in a local web dashboard bound to `127.0.0.1:3847`:

```bash
npx gemini-cli-scanner dashboard --source ~/team-reports/
```

Features include chronological maturity trend charts, Security and MCP Hygiene rollups, Top Recurring Findings, tabbed CLI Detection / Engineer x Tool / Gap matrices, interactive Toolkit Candidates sliders and assembly, searchable/sortable Scorecards with sparklines, Light/Dark themes, and formula-safe CSV/JSON/Markdown exports. Protected with loopback-only default bind, per-request nonce CSP, zero external CDNs, zero `innerHTML`, `Host` DNS-rebinding checks, and same-origin `POST` CSRF protection.

See [Team dashboard](docs/guide/dashboard.md) for setup, naming conventions, and security details.

## Privacy and redaction

- **24 secret patterns and substring key matching (`lib/redact.js`):** Redacts Google, Anthropic, OpenAI (`sk-proj-`, `sk-`), GitHub (`gh[pousr]_`, `github_pat_`), AWS, PEM private keys, JWTs, `Bearer`/`Basic` auth, credentialed URLs, Slack, HuggingFace, GitLab, npm, PyPI, Notion, Linear, Tavily, and Perplexity secrets while preserving `${ENV_VAR}` indirections.
- **Privacy by default (`lib/privacy.js`):** Strips raw settings, markdown contents, raw policy TOML files, Antigravity CLI import manifests, and raw prompts/tool chains across Gemini CLI, Antigravity Desktop/CLI/IDE, and Jetski before writing `gemini-env-manifest.json`. Replaces OS home paths with `~` and anonymizes repo and private project names. Pass `--include-prompts` only for local uncollapsed analysis.

## Documentation

| Guide or reference | What it covers |
|:---|:---|
| [What changed in v4.0](docs/guide/v4-enhancements.md) | Root causes of v3.x bugs fixed, architecture, new features, migration notes |
| [Quick start](docs/guide/quick-start.md) | `npx`, headless scans, SARIF/HTML, CI gates, doctor, extension install |
| [Team dashboard](docs/guide/dashboard.md) | Launch flags, naming, trends, adoption matrices, toolkit assembly, security model |
| [For teams](docs/guide/teams.md) | Multi-engineer collection, mixed environments, enterprise governance |
| [What gets scanned](docs/reference/scanning.md) | All 17 AI tools, repo configs, pre-redaction MCP hygiene, privacy guarantees |
| [CLI and TUI reference](docs/reference/cli-tui.md) | Every CLI flag, subcommand, exit code, env var, and TUI shortcut |
| [Advisory engine](docs/reference/advisory-engine.md) | 0-100 6-dimension rubric, tier cap, full `GCS-*` rule ID catalog |
| [Skill suggestions](docs/reference/skill-suggestions.md) | Offline deterministic engine, live Gemini REST pipeline, clustering, self-linting |
| [Sample report](reports/SAMPLE_REPORT.md) | Genuine v4.0 Markdown output generated from a synthetic fixture |
| [Full docs site](https://pauldatta.github.io/gemini-cli-scanner/) | VitePress documentation site with local search and dark mode |

## Developer install

```bash
git clone https://github.com/pauldatta/gemini-cli-scanner.git
cd gemini-cli-scanner
npm test      # Native node --test suite (zero npm install needed)
make          # Interactive TUI
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Issues are triaged by [GitHub Actions](.github/workflows/issue-triage.yml). Use the [bug report](.github/ISSUE_TEMPLATE/bug_report.yml) and [feature request](.github/ISSUE_TEMPLATE/feature_request.yml) templates.

## License

Apache 2.0
