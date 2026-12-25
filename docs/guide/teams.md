# For teams

Engineering leads and platform teams use `gemini-cli-scanner` to measure AI tool adoption, catch credential leaks and policy gaps early, and build shared skill and MCP toolkits across the organization.

## Collecting manifests safely

Ask each engineer to run a headless scan and drop their privacy-collapsed `gemini-env-manifest.json` into a shared folder, renamed with their handle and date:

```bash
npx gemini-cli-scanner --repos ~/Code --skip-suggestions
cp scan-results/gemini-env-manifest.json ~/shared-team-reports/alice-2026-06-15.json
```

Because privacy mode runs by default, the JSON manifest contains aggregate counts, score breakdowns, sanitized hygiene findings, and anonymized repo labels (`repo-1`, `repo-2`). Raw user prompts, `GEMINI.md` and `MEMORY.md` contents, raw policy TOML text, secrets, and OS usernames never leave the engineer's machine.

Repeat collection weekly or monthly in the same folder using dated filenames (`alice-2026-06-15.json`, `alice-2026-07-01.json`) to build chronological trend charts and per-engineer sparklines in the [Team dashboard](/guide/dashboard).

## Launching the team dashboard

Point the dashboard at the shared reports directory:

```bash
npx gemini-cli-scanner dashboard --source ~/shared-team-reports/
```

The server binds exclusively to `127.0.0.1:3847`, syncs new or updated manifests into `team-state.json`, and opens the browser view. See the [Team dashboard guide](/guide/dashboard) for every panel, export format, and security guarantee.

## High-signal patterns to watch

| Team signal | What it means | Recommended action |
|:---|:---|:---|
| Recurring critical findings | Multiple engineers have hardcoded MCP secrets or YOLO enabled without deny rules | Ship a team `safety.toml` baseline and rotate affected credentials |
| Unpinned `npx -y` MCP servers | Supply-chain risk across developer machines | Publish a pinned MCP server template and enforce `mcp.allowed` |
| High-adoption skills or MCPs | Workflows several engineers built independently | Select them in Toolkit Candidates and assemble a shared baseline spec |
| Tool adoption split | Team uses a mix of Gemini CLI, Claude Code, Cursor, Codex, and Copilot | Standardize project rules in `AGENTS.md` and monitor cross-tool rule drift |
| Low hook or memory tier usage | Engineers miss lifecycle automation and multi-tier memory | Run a short workshop using top-scoring engineers' setups as examples |
| Stale scans | Engineers have not scanned within `stale_scan_days` (default 7 days) | Automate periodic scans or add a CI check on shared templates |

## Mixed and partial environments

Engineers who have not installed Gemini CLI still produce complete manifests. When `~/.gemini` is absent, the scanner sets `gemini_cli_installed: false`, skips Gemini-only checks, and audits all other installed tools (Claude Code, Antigravity, Cursor, Codex CLI, GitHub Copilot, Cline/Roo, Continue, Windsurf, JetBrains AI, OpenCode, Zed, Aider) plus repository configs.

This supports three common rollout workflows:

- **Pre-rollout inventory.** Map which AI coding tools, MCP servers, and skills your team already runs before standardizing.
- **Migration tracking.** Track adoption and score deltas over time as engineers adopt shared policies and extensions.
- **Multi-tool governance.** Enforce secret hygiene, MCP pinning, and `SKILL.md` quality across every tool in the team's stack, not just Gemini CLI.

## Enterprise governance patterns

- **System-level admin policies.** Deploy org-wide deny rules to `/Library/Application Support/GeminiCli/policies/` (macOS), `/etc/gemini-cli/policies/` (Linux), or `%ProgramData%\gemini-cli\policies\` (Windows).
- **CI gates on shared repos.** Run `npx gemini-cli-scanner --repos . --skip-suggestions --format sarif --min-score 75 --fail-on critical` in CI to block committed secrets, broken instruction references, or invalid skill frontmatter.
- **Versioned toolkit baselines.** Export assembled toolkit specs from the Team Dashboard and check them into an internal developer-experience repository.
- **v3 and v4 migration.** The team aggregator normalizes both legacy v3 (`/67`) manifests and v4 (`/100`) manifests to percentages so mixed-version folders aggregate cleanly while engineers upgrade.
