---
name: env-scanner
description: Scan and audit Gemini CLI, Claude Code, Antigravity (Desktop, CLI, IDE), Jetski, Cursor, Codex CLI, GitHub Copilot, Cline/Roo, Continue, Windsurf, JetBrains AI, OpenCode, Zed, and Aider environments. Checks security and MCP hygiene, audits memory and instruction files, lints SKILL.md files, scores maturity 0-100 across 6 dimensions, generates hybrid skill suggestions, exports SARIF/HTML/Markdown, diffs scans, and runs safe doctor fixes. Privacy-by-default strips raw prompts, contents, secrets, and home paths from JSON manifests. Use when the user wants to audit their AI setup, inspect security posture, lint skills, or generate an environment report.
---

# Environment scanner skill

Runs `gemini-cli-scanner` v4.0.0 with zero runtime dependencies to audit the user's AI coding tool ecosystem.

## When to activate

- The user asks to "scan my environment", "analyze my setup", or "audit my tools".
- The user wants a catalog of installed skills, MCP servers, extensions, custom commands, hooks, or agents.
- The user wants to check MCP servers, instruction files, or skills for hardcoded secrets, unpinned packages, or broken paths.
- The user wants a 0-100 maturity score, top score-lift actions, or a scan diff against a baseline.
- The user wants to lint `SKILL.md` files, check cross-tool rule drift across repositories, or run `doctor` hygiene fixes.
- The user wants offline or AI-generated skill suggestions based on workflow patterns.

## Running the scanner

Use `${extensionPath}` to reference the extension directory.

### Quick scan (no API key needed)

```bash
node ${extensionPath}/scanner.js --output-dir ./scan-results --skip-suggestions
```

### Full scan with hybrid skill suggestions

Runs offline deterministic suggestions even without credentials, and adds the two-stage Gemini REST pipeline when `GEMINI_API_KEY`, `GOOGLE_API_KEY`, or `GOOGLE_CLOUD_PROJECT` is set.

```bash
node ${extensionPath}/scanner.js --output-dir ./scan-results
```

### Scan repositories and emit all formats

```bash
node ${extensionPath}/scanner.js --output-dir ./scan-results --repos ~/Code --format all
node ${extensionPath}/scanner.js --output-dir ./scan-results --repos ~/Code --repo-depth 4 --chat-days 30
```

### Diff, CI gates, and doctor

```bash
# Compare against a prior manifest
node ${extensionPath}/scanner.js --diff ./baseline-manifest.json --skip-suggestions

# Enforce CI thresholds (exits with code 2 on violation)
node ${extensionPath}/scanner.js --skip-suggestions --min-score 70 --fail-on critical

# Inspect hygiene checks (dry-run by default; add --apply for safe fixes with .bak backups)
node ${extensionPath}/scanner.js doctor
node ${extensionPath}/scanner.js doctor --apply
```

### All CLI options

| Flag | Default | Purpose |
|:---|:---|:---|
| `-v`, `--version` | - | Print version and exit |
| `-h`, `--help` | - | Print CLI usage and exit |
| `--gemini-dir PATH` | `<home-dir>/.gemini` | Path to Gemini CLI config directory (derived from `--home-dir` if omitted) |
| `--home-dir PATH` | `~` | Home directory for ecosystem scanners |
| `-o`, `--output`, `--output-dir PATH` | `./scan-results` | Output directory for generated artifacts |
| `--repos PATH [PATH..]` | `[]` | Repo paths or parent directories for recursive discovery |
| `--repo-depth N` | `3` | Max depth for recursive git repo discovery (1-20) |
| `--chat-days N` | all | Limit conversation and Antigravity brain history to last N days |
| `--only LIST` | all | Comma-separated scanner allowlist (`gemini`, `conversations`, `claude`, `antigravity`, `jetski`, `agents`, `continue`, `windsurf`, `jetbrains`, `opencode`, `cursor`, `codex`, `copilot`, `cline`, `zed`, `aider`, `memory`, `admin`, `repos`) |
| `--exclude LIST` | none | Comma-separated scanners to skip |
| `--format FMT` | `md` | Output format: `md`, `json`, `sarif`, `html`, or `all` |
| `--json-only` | `false` | Write JSON manifest only (alias for `--format json`) |
| `--json` | `false` | Emit JSON manifest to stdout (suppresses progress logs) |
| `-q`, `--quiet` | `false` | Suppress progress logs |
| `--diff PATH` | - | Compare current scan against a baseline manifest JSON |
| `--min-score N` | - | CI gate: exit 2 if maturity score is below N (0-100) |
| `--fail-on LEVEL` | - | CI gate: exit 2 on `critical` or `warning` findings |
| `--fix` | `false` | Run doctor checks (equivalent to `doctor` subcommand) |
| `--apply` | `false` | With `doctor` or `--fix`, apply safe non-destructive fixes |
| `--skip-suggestions` | `false` | Skip skill suggestion step |
| `--model ID` | default chain | Override Gemini model ID for AI skill suggestions |
| `--include-prompts` | `false` | Disable privacy collapse in the JSON manifest |
| `--skip-update-check` | `false` | Skip remote release check |

## What gets scanned

| Source | Extracted data |
|:---|:---|
| `~/.gemini/settings.json` | Redacted MCP inventory, security flags, lifecycle hooks summary, MCP allowlist/denylist, model config, `autoMemory` |
| `~/.gemini/commands/*.toml` | Custom Gemini CLI slash commands |
| `~/.gemini/GEMINI.md` | Global Tier 1 instruction file, token estimate, sections, broken refs, secret scan |
| `~/.gemini/skills/`, `agents/`, `extensions/` | Skills with lint metadata, custom agents, enabled/disabled extensions, dangling symlinks |
| `~/.gemini/policies/` and admin dirs | TOML rules (`modes`, `mcpName`, `denyMessage`, `interactive`, `commandRegex`, `subagent`, `toolAnnotations`) plus macOS, Linux, and Windows admin policies |
| `~/.gemini/tmp/*/chats/`, `memory/` | Tool usage, models, tokens, sliding 3-gram `chain_patterns`, shell `command_verbs`, private `MEMORY.md`, skill extraction inbox and stale locks |
| Ecosystem configs | Claude Code, Antigravity (Desktop, CLI, IDE), Jetski, `~/.agents/skills`, Cursor, Codex CLI, GitHub Copilot/VS Code, Cline/Roo Code, Continue, Windsurf, JetBrains AI/Junie, OpenCode, Zed, Aider |
| `--repos` paths | `GEMINI.md`, `CLAUDE.md`, `AGENTS.md`, `.mcp.json`, `.gemini/`, `.claude/`, `.cursor/`, `.github/copilot-instructions.md`, `.clinerules`/`.roorules`, `.windsurfrules`, `.junie/`, ignore files, and repo stacks |

## Output files

- `scan-results/gemini-env-manifest.json`: Privacy-collapsed JSON manifest by default.
- `scan-results/gemini-env-report.md`: Markdown report with full local detail.
- `scan-results/gemini-env-report.sarif`: SARIF 2.1.0 log (when `--format sarif` or `all`).
- `scan-results/gemini-env-report.html`: Standalone zero-CDN HTML report with strict CSP nonce (when `--format html` or `all`).

## Reading and presenting the report

After running, read `scan-results/gemini-env-report.md` and present:

1. Maturity score (0-100), tier, whether a critical finding capped the tier at Intermediate, and the 6-dimension breakdown.
2. Top score-lift actions and any critical or warning security/MCP hygiene findings.
3. Instruction file audit highlights (startup token tax, broken path refs, cross-tool drift, conflicting directives).
4. Skill lint findings and skill extraction health (inbox backlog, stale locks).
5. Detected ecosystem tools and cross-tool skill overlap.
6. Offline or AI-generated skill suggestions and diff/doctor results if requested.

## Gotchas

- Privacy-by-default strips raw settings, markdown file contents, policy TOML contents, raw prompts across all Antigravity/Jetski flavors, and OS home paths from `gemini-env-manifest.json`.
- Use `--repo-depth 2` when pointing `--repos` at a large directory tree.
- `doctor` is dry-run by default and never edits files containing hardcoded secrets. Pass `--apply` only after reviewing the dry-run plan.
- Evidence gating skips LLM calls if fewer than 10 prompts exist or no pattern reaches at least 3 runs across 2 projects (or 6 runs in 1 project). Offline deterministic suggestions still run unless `--skip-suggestions` is passed.

## Validation

```bash
ls -la scan-results/gemini-env-manifest.json scan-results/gemini-env-report.md
node -e "const m = JSON.parse(require('node:fs').readFileSync('scan-results/gemini-env-manifest.json', 'utf8')); console.log('Version:', m.scanner_version, 'Score:', m.sophistication_score?.score + '/' + m.sophistication_score?.max, 'Tier:', m.advisory?.maturity?.label, 'Findings:', m.advisory?.summary?.total)"
```
