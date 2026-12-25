# Gemini CLI Scanner Extension (v4.0.0)

Provides the `env-scanner` skill and `/scan` commands for auditing AI coding tool environments. Runs with zero runtime dependencies on Node.js 18 or later.

## Capabilities

- Scan 17 AI coding tool targets: Gemini CLI, Claude Code, Antigravity Desktop, Antigravity CLI, Antigravity IDE, Jetski, Agents Hub (`~/.agents/skills`), Cursor, Codex CLI, GitHub Copilot, Cline/Roo Code, Continue, Windsurf, JetBrains AI/Junie, OpenCode, Zed, and Aider.
- Run pre-redaction security and MCP supply-chain hygiene checks for hardcoded secrets across 24 patterns, unpinned `npx`/`uvx`/Docker packages, broken local paths, dangling symlinks, and duplicate MCP server definitions.
- Audit instruction and memory files (`GEMINI.md`, `CLAUDE.md`, `AGENTS.md`, `.cursorrules`, `.cursor/rules/*.mdc`, `.github/copilot-instructions.md`, and private `MEMORY.md`) for startup token tax, broken local path references, secret hits, cross-tool drift, and conflicting directives.
- Lint `SKILL.md` files across all scanned tools for YAML frontmatter validity, kebab-case naming, trigger descriptions, monolithic size, dead local links, secrets, and tool-specific lock-in.
- Score governance and maturity on an explainable 0-100 scale across 6 dimensions, with unresolved critical findings capping the tier at Intermediate.
- Audit v0.40+ policy engine rules (`modes`, `mcpName`, `denyMessage`, `interactive`, `commandRegex`, `subagent`, `toolAnnotations`) and system-level admin policies on macOS, Linux, and Windows.
- Generate hybrid skill suggestions: offline deterministic suggestions run without API credentials, and a two-stage Gemini REST pipeline runs when `GEMINI_API_KEY`, `GOOGLE_API_KEY`, or `GOOGLE_CLOUD_PROJECT` is configured.
- Export Markdown, JSON, SARIF 2.1.0, and standalone strict-CSP HTML reports (`--format md|json|sarif|html|all`).
- Compare scans with `--diff`, enforce CI thresholds with `--min-score` and `--fail-on` (exit code 2), and run dry-run or safe `--apply` remediation with `doctor`.
- Aggregate team manifests in a local loopback (`127.0.0.1`) Team Scanner Dashboard.

## Activation triggers

- "Scan my environment", "audit my tools", or "analyze my setup"
- "What skills do I have?" or "show my MCP servers"
- "Check for hardcoded MCP secrets" or "audit my policies"
- "Suggest skills based on my workflow"
- "Check my memory setup" or "lint my skills"
- "Scan my repos for AI configs" or "run scanner doctor"

## Requirements

- Node.js 18 or later (ships with Gemini CLI; zero external npm packages required).
- Optional for AI skill suggestions: `GEMINI_API_KEY`, `GOOGLE_API_KEY`, or `GOOGLE_CLOUD_PROJECT` with gcloud ADC.

## Privacy

Privacy-by-default is enforced by `lib/privacy.js`. The serialized JSON manifest contains aggregate statistics and sanitized hygiene metadata only. It strips raw settings, markdown file contents, policy files, raw prompts across Gemini CLI and all Antigravity/Jetski flavors, and OS home paths, and replaces repository names with `repo-1`, `repo-2`, and so on. Pass `--include-prompts` only for local analysis. The Markdown and HTML reports keep full local detail.
