# Changelog

All notable changes to gemini-cli-scanner will be documented in this file.

## [4.0.0] - 2026-12-25

### Breaking changes
- **True zero runtime dependencies:** Removed `@google/genai` from `package.json` and deleted the 505 broken tracked files under `node_modules/`. AI skill suggestions now use a zero-dependency Node 18+ `fetch` REST client (`lib/gemini-client.js`) supporting Gemini Developer API (`x-goog-api-key` header) and Vertex AI (`gcloud` ADC and GCE metadata).
- **0-100 6-dimension governance rubric:** Replaced the legacy 0-67 volume score with `lib/scoring.js` summing directly to 100 (`security_policy` 25, `mcp_governance` 15, `context_memory` 20, `skill_workflow` 20, adaptive `cross_tool` 10, `ops_readiness` 10). Unresolved `critical` findings cap the maturity tier at Intermediate. `sophistication_score.total` stays populated alongside `score` for backward compatibility, and both v3 (`/67`) and v4 (`/100`) manifests remain supported in the dashboard, diff engine, and TUI.
- **Privacy-by-default hardening:** Removed `settings._raw` and `m._raw_settings` completely and extracted pure deep-clone `collapseForPrivacy()` and `sanitizePath()` into `lib/privacy.js`. JSON manifests now strip raw markdown contents, policy TOML files, Antigravity CLI import manifests, all 3 Antigravity flavors plus Jetski prompts/tool chains, OS home paths, and private project or repo names across all sections.
- **Dashboard loopback security:** `lib/dashboard/server.js` binds exclusively to `127.0.0.1` by default (use `--host` to override), removes `Access-Control-Allow-Origin: *`, and enforces `Host`, same-origin `POST` CSRF, and per-request nonce CSP headers.

### Added
- **17-tool ecosystem and deep repo scanning:** Added Cursor, OpenAI Codex CLI, GitHub Copilot / VS Code, Cline / Roo Code, Zed, Aider, Jetski, and Agents Hub (`~/.agents/skills`). Deepened Claude Code (`settings.json` hooks/permissions, `~/.claude.json` MCP servers, agents, commands, rules), Gemini CLI custom commands (`~/.gemini/commands/*.toml`) and hooks, Continue, Windsurf, JetBrains (Linux/Windows + Junie), OpenCode (`~/.config/opencode/`, `opencode.json`), Windows admin policies, and repo-level `.mcp.json`, `AGENTS.md`, `.cursor/rules/*.mdc`, `.github/copilot-instructions.md`, `.clinerules`/`.roorules`, `.windsurfrules`, `.junie/`, ignore files, and repo stacks.
- **Pre-redaction security and MCP hygiene:** Scans MCP configs, instruction files, and skills before redaction against 24 credential patterns (`lib/redact.js` `detectSecrets`) and flags hardcoded secrets, unpinned `npx`/`uvx`/Docker packages, broken local MCP paths, cross-tool MCP conflicts, dangling symlinks, and unsafe Claude/Codex permissions.
- **Instruction file auditor and cross-tool `SKILL.md` linter:** Measures always-on startup token tax, dead local links and `@include` refs, cross-tool parity and staleness drift, conflicting package-manager or test-runner directives, YAML frontmatter validity, trigger quality, monolithic size, and tool-specific lock-in across all scanned tools.
- **Canonical `GCS-*` rule IDs and Top Score-Lift Actions:** Every finding carries a stable `GCS-SEC-*`, `GCS-POL-*`, `GCS-MCP-*`, `GCS-MEM-*`, `GCS-SKL-*`, or `GCS-OPS-*` rule ID, `impact_points`, `target_path`, `remediation`, and `doc_url`.
- **Hybrid offline + AI skill suggestions (`lib/suggest.js`):** Added offline deterministic suggestions (unported cross-tool skills, recurring shell `command_verbs`, MCP tool clusters, repo stack gaps), live GA Gemini model chains (`gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, `gemini-3.1-pro-preview`, `gemini-3-flash-preview`), `--model` / `GEMINI_MODEL` override, structured JSON schemas, balanced-brace JSON extraction, stopword/number prompt clustering, deduplicated sliding 3-gram chains, single-monorepo `>= 6` override, all-3-flavor Antigravity merge, bounded concurrency (3), auth fail-fast, and `lintSkillMarkdown()` self-linting.
- **Multi-format reporting (`--format md|json|sarif|html|all`):** Added SARIF 2.1.0 (`lib/reporters/sarif.js`) for GitHub Code Scanning and standalone zero-CDN strict-CSP HTML reports (`lib/reporters/html.js`) with inline SVG charts, Light/Dark toggle, and live filtering.
- **Scan diffing (`lib/diff.js`), doctor (`lib/doctor.js`), and CI gates:** Added `--diff` / `diff` subcommand, dry-run-by-default `doctor` / `--fix` with opt-in `--apply` (`.bak` backups for stale locks, safe starter scaffolding), `--min-score N` and `--fail-on critical|warning` CI gates (exit code `2`), `--only`/`--exclude`, `--json`, `-q`/`--quiet`, `-o`/`--output`, and `-h`/`--help`.
- **Team Dashboard v2:** Added inline SVG Team Maturity Trend chart, per-reporter sparklines, Security and MCP Hygiene rollup, Top Recurring Findings, tabbed CLI Detection / Engineer x Tool / Gap matrices, interactive threshold sliders, Light/Dark toggle, formula-safe CSV/JSON/Markdown exports, toast error alerts, Copy/Download on Toolkit Spec, and `Esc`/`/`/`r` keyboard shortcuts.
- **TUI upgrades:** Fixed `npx` headless CLI flag and non-TTY routing (`resolveCliRoute`), masked API key input (`askMasked`), `GEMINI_API_KEY` parity, alt-screen buffer with `SIGINT`/`SIGTERM` restore, ANSI column-aware wrapping and `resize` handling, `/` search (`n`/`N`), `a`/`c`/`w` severity filter, v4 6-dimension and Security/MCP views, quote-aware repo paths, and Team Dashboard launcher.
- **Documentation and CI/CD:** Added VitePress guides (`dashboard.md`, `v4-enhancements.md`, `cli-tui.md`), regenerated `reports/SAMPLE_REPORT.md` from live v4.0 scanner output, updated `test.yml` to Node 20/22/24 with zero-dep and version-parity checks, upgraded `docs.yml` actions with PR build verification, hardened `issue-triage.yml` (`coreTools: []`, sanitized prompt boundaries, `area/dashboard` and `area/security`), and added `/docs` npm tracking to `dependabot.yml`.

### Fixed
- Fixed critical privacy leaks where `settings._raw`, `_raw_settings`, markdown file contents, policy files, Antigravity CLI/IDE prompts, OS home paths, and private project or repo names leaked into `gemini-env-manifest.json`.
- Fixed dashboard XSS vectors (SSR `</script>` and `$&` injection, inline `onclick` JS injection, unescaped `innerHTML`), `/api/manifest/:file` file disclosure and symlink traversal, prototype pollution on `constructor.json` / `__proto__.json`, invisible `var(--green)22` CSS chart bars, singular `warning` vs plural `warnings`, privacy-mode tool chain fallback, and `assembleToolkit()` denominator math.
- Fixed YOLO critical paradox (zero policies now properly triggers `GCS-POL-002` critical), inverted workspace-vs-user MCP precedence wording, repo-only MCP blind spot, duplicate missing `GEMINI.md` warnings, `gemini_cli_installed === false` advisory spam, `Set` serialization on `auto_created_names`, symlink skipping across extensions/skills/repos, `--chat-days` filtering on `logs.json` and `totalSessions`, TOML parser bugs in `lib/toml-lite.js`, and cross-platform `Makefile` report opening.

## [3.6.0] - 2026-06-15

### Added
- **Antigravity 2.0 Support:** Scanner now discovers all three Antigravity flavors — Desktop (`~/.gemini/antigravity/`), CLI (`~/.gemini/antigravity-cli/`), and IDE (`~/.gemini/antigravity-ide/`) — with per-flavor brain intelligence, skill counts, and MCP server detection
- **CLI-Specific Data:** Extracts plugins (14 detected), settings (model, permissions, trusted workspaces), history entries, import manifest (Gemini CLI migration status), and cached project mappings from the Antigravity CLI directory
- **Transcript Parsing Fix:** Brain intelligence now reads `transcript.jsonl` (the actual file) instead of `overview.txt` (which never existed in Antigravity brain directories), with fallback to `transcript_full.jsonl`
- **Per-Flavor Report Sections:** Ecosystem table shows separate rows for Desktop, CLI, and IDE with flavor-specific details (plugins, history entries). Brain Intelligence section is generated per-flavor
- **CLI Migration Section:** Report includes a "Gemini CLI Migration" table showing what extensions were imported and their component types
- **CLI Settings Section:** Report shows the active model, color scheme, trusted workspace count, and permission rule count
- 7 new tests for `scanAntigravityFlavor`: CLI flavor scanning, transcript.jsonl parsing, transcript_full.jsonl fallback, and backward compatibility
- 263 tests across 12 test files (up from 258)

### Changed
- Report title changed from "Gemini CLI Environment Scan Report" to "AI Coding Environment Scan Report" to reflect the multi-tool nature of the scanner
- `scanAntigravity` refactored to `scanAntigravityFlavor(gdir, flavor)` with `scanAntigravity` preserved as a backward-compatible alias
- Maturity scorer counts "has Antigravity" as a single ecosystem point (not triple-counted across flavors)
- Skill overlap analysis aggregates skills from all three Antigravity flavors
- Manifest keys: `m.antigravity` (Desktop, backward compat), `m.antigravity_cli` (new), `m.antigravity_ide` (new)

## [3.5.8] - 2026-05-08

### Added
- **Graceful Degradation:** Scanner no longer crashes when `~/.gemini` is missing — skips Gemini-specific sub-scans, continues with all other ecosystem scanners and repo scanning
- **CLI Detection Dashboard:** New 🛠️ "CLI Detection" section in the team dashboard shows which AI coding tools (Gemini CLI, Claude Code, Antigravity, Continue, Windsurf, JetBrains AI, OpenCode) each reporter has installed, with adoption percentages and clickable reporter flyouts
- **Installation Banner:** Markdown report displays a prominent warning banner and ecosystem table status (`❌ Not installed`) when Gemini CLI is missing
- **Manifest Flag:** `gemini_cli_installed` boolean in JSON manifest for downstream consumers
- **`detected_tools` Array:** Summary extraction now tracks per-reporter AI CLI inventory for team aggregation
- 18 new tests for graceful degradation, report banners, CLI detection, and tool ecosystem cross-referencing
- 258 tests across 12 test files (up from 240 across 11)
- Documentation: "Partial Environments" section in README, "CLI Detection & Mixed Environments" in teams.md

### Changed
- Scanner exits cleanly with partial results instead of `process.exit(1)` when `~/.gemini` not found

## [3.4.0] - 2026-04-30

### Added
- **Documentation Site:** Docsify-based GitHub Pages site at [pauldatta.github.io/gemini-cli-scanner](https://pauldatta.github.io/gemini-cli-scanner/) — custom landing page with promo video, "How It Works" cards, and full docs navigation
- **Back to Menu:** Type `b` or `back` at any scan prompt (repos, chat days) to return to the main menu without starting a scan
- **Comma-Separated Repos:** TUI now accepts both space-separated and comma-separated repo paths (e.g. `~/proj-a, ~/proj-b`)
- **TUI Tests:** 18 new tests for `promptRepos` and `promptChatDays` covering BACK navigation, input parsing, delimiter handling, and edge cases
- **Issue Triage:** Automated GitHub issue labeling via Gemini CLI action (`issue-triage.yml`)
- **Dependabot:** Enabled for GitHub Actions dependency updates

### Changed
- README restructured: slim quick-start overview with deep-links to docs site for technical details
- TUI screenshot added to README hero section
- Docs: advisory-engine, scanning reference, skill-suggestions, teams usage, quick-start guide
- 173 tests across 9 test files (up from 155)

## [3.3.1] - 2026-04-30

### Added
- **Maturity Dashboard:** Renamed "View Score" → "Maturity Dashboard" — unified view combining maturity tier, capability score breakdown, quick stats, and all advisory recommendations grouped by category
- **Scrollable Viewer:** Full-screen scrollable viewer for both Report and Dashboard with ↑/↓/j/k (line), f/b/PgUp/PgDn (page), g/G/Home/End (top/bottom), Esc/q (exit)
- **Report TOC Navigation:** Press `t` in View Report to open a section-jump overlay — dynamically built from report headings, arrow keys to select, Enter to jump
- **Auth Export Hints:** When entering a new API key or GCP project, the TUI shows the `export` command to persist it across terminal sessions
- **Resilient Skill Pipeline:** `callModel` retries on all errors across the full model chain; failed generation produces a procedural SKILL.md template instead of dead-end text

### Changed
- Report and Dashboard viewers exit cleanly to the main menu (no "press any key" interruption)
- Built-in report viewer replaces glow/bat external tools for consistent UX across all environments
- "Sophistication Score" renamed to "Maturity Score" in report, scanner output, and TUI
- Auth Settings: entered credentials are cached in session snapshot for instant re-switching
- 155 tests (consolidated report viewer cascade tests)

## [3.3.0] - 2026-04-30

### Added
- **Best Practices Advisor:** New advisory engine evaluates Gemini CLI configs against 8 categories of documented best practices (Policy Hygiene, MCP Governance, GEMINI.md Quality, Skills Optimization, Settings Optimization, Hooks Utilization, Extension Health, Context Architecture)
- **Maturity Rating:** Environment health displayed as Getting Started → Intermediate → Advanced → Expert (internal score for CI gating)
- **Doc Links:** Every recommendation links directly to the relevant Gemini CLI repo documentation
- `lib/advisor.js` — pure-function advisory engine
- `lib/toml-lite.js` — minimal TOML parser for policy file analysis (zero dependencies)
- `test/advisor.test.js` — 28 advisory engine tests
- `test/toml-lite.test.js` — 10 TOML parser tests
- 156 total tests (up from 118)

### Changed
- Scanners enriched: `scanSettings` preserves raw settings, `scanPolicies` parses TOML into structured rules, `parseSkillsDir` checks for Gotchas/Validation sections, `scanRepos` detects `.geminiignore`
- TUI score view now includes advisory section with top 5 recommendations
- Markdown report includes full advisory section grouped by category
- API key and GCP project input validation in TUI
- TUI keypress guard prevents input during active scans

## [3.2.1] - 2026-04-30

### Fixed
- TUI header now reads version from `package.json` — no more hardcoded version drift
- Update check suggests `npx gemini-cli-scanner@latest` for npx users

### Changed
- ASCII art GEMINI banner replaces box-style TUI header

## [3.2.0] - 2026-04-30

### Added
- Multi-tool AI ecosystem scanning: Antigravity, Continue, Windsurf, JetBrains AI, Claude Code
- Cross-tool skill overlap analysis
- Two-stage AI skill pipeline: `gemini-3.1-flash-lite-preview` for pattern identification, `gemini-3.1-pro-preview` for parallel skill generation
- In-place TUI progress bar for parallel skill writes
- Auto-detect report viewer cascade: glow → bat → built-in pager
- Skill quality standards: Gotchas sections, Validation loops, procedural documentation per [agentskills.io](https://agentskills.io)
- `docs/skill-identification.md` — full methodology documentation
- 118 tests across 7 test files (scanners, features, ecosystem, pipeline, report, redact, TUI)
- GitHub Actions CI: test suite on Node 18/20/22 for pushes and PRs
- GitHub Actions Release: auto-creates GitHub Release on `v*` tag push
- README badges: test status, latest release, npm version, Node.js, license
- Apache 2.0 `LICENSE` file

### Changed
- Sophistication score normalized to 0–67 scale (was raw 115)

## [3.1.0] - 2026-04-30

### Added
- Recursive repo discovery under parent directories (up to 3 levels deep, configurable via `--repo-depth`)
- `--chat-days N` flag to filter conversation history to last N days
- Model fallback chain for skill suggestions (region-aware)
- TUI credential prompt and arrow-key navigation fix
- 47 tests

## [3.0.0] - 2026-04-30

### Changed
- **BREAKING:** Rewritten from Python to Node.js — zero external dependencies
- Install is now truly one command: `gemini extensions install <url>` (no pip, no venv)
- Gemini API skill suggestions use native `https` + `gcloud auth print-access-token` for Vertex AI ADC
- API key auth uses Gemini REST API directly via `fetch` (no google-generativeai SDK)
- Replaced `Makefile` with `package.json` scripts
- Removed `requirements.txt`, Python venv support

### Added
- `package.json` with npm scripts (`npm run scan`, `npm run scan:no-ai`, etc.)
- Modular source: `lib/scanners.js`, `lib/suggest.js`, `lib/report.js`, `lib/redact.js`

### Fixed
- README install instructions now match official `gemini extensions install` workflow
- Extension auto-enables on install (removed incorrect `gemini extensions enable` step)

## [2.3.0] - 2026-04-30

### Added
- Gemini CLI extension support: `gemini-extension.json`, `scanner-GEMINI.md` context file
- Custom commands: `/scan` and `/scan-repos` via `commands/` directory
- Extension settings: `Google Cloud Project` and `Google API Key` (stored in system keychain)
- Agent skill: `skills/env-scanner/SKILL.md` for natural language invocation
- Deep repo scanning: extracts GEMINI.md/CLAUDE.md content, MCP server commands+args, skill content, agent frontmatter
- Repo configs now fed into AI skill suggestion prompt for cross-project pattern detection
- Rich report: MCP commands, skill descriptions, agent models per repo
- Developer install path: `gemini extensions link .`

## [2.2.0] - 2026-04-30

### Added
- `--repos PATH [PATH...]` flag to scan code repo project-level configs
- Auto-update check against GitHub releases on every scan
- `--version` flag to print current version
- `--skip-update-check` flag for offline/CI usage

### Changed
- Version tracking now embedded in JSON manifest as `scanner_version`
- Sophistication score max raised to 105 (repos bonus)

## [2.0.0] - 2026-04-30

### Added
- Claude Code (`~/.claude/`) scanning — skills catalog
- Custom agents scanning from `.gemini/agents/` and extension agents
- AI-powered skill suggestions via Gemini API (Vertex AI + API key auth)
- Sophistication score includes Claude skills bonus

### Changed
- Restructured as standalone repo with its own git history
- Auth: Vertex AI with ADC as primary, API key as fallback

## [1.0.0] - 2026-04-30

### Added
- Initial scanner: settings.json, skills, extensions, policies, GEMINI.md
- Conversation JSONL parsing for tool usage, models, thought topics
- Credential auto-redaction
- Sophistication score (0-100)
- JSON manifest + Markdown report output
