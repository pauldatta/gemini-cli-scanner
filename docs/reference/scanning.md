# What gets scanned

`gemini-cli-scanner` reads local AI coding tool configuration directories without modifying any files (unless you explicitly run `doctor --apply`). Every directory walk follows symlinks safely (`isDirOrSymlinkDir`), guards against symlink loops, and applies depth limits so large home directories never hang.

## Pipeline architecture

![Scanner Pipeline](/images/scanner-pipeline.png)

## Scanned AI tools (17 targets)

| Tool | Global paths scanned | What is extracted |
|:---|:---|:---|
| Gemini CLI | `~/.gemini/settings.json`, `commands/*.toml`, `GEMINI.md`, `skills/`, `agents/`, `extensions/`, `policies/`, `tmp/*/chats/*.jsonl`, `tmp/*/logs.json`, `tmp/*/memory/`, `projects.json` | Redacted settings, `security_flags`, `hooks_summary`, `mcp_governance`, MCP inventory, custom commands, skills with lint metadata, agents, extensions, v0.40+ policies, conversations, 4-tier memory, skill extraction state |
| Admin policies | `/Library/Application Support/GeminiCli/policies/` (macOS), `/etc/gemini-cli/policies/` (Linux), `%ProgramData%\gemini-cli\policies\` (Windows) | System-level policy presence and rule count (silently skipped if unreadable) |
| Claude Code | `~/.claude/settings.json`, `~/.claude.json`, `~/.claude/CLAUDE.md`, `~/.claude/{skills,agents,commands,rules}/` | Hooks, permissions (`defaultMode`, wildcard bash checks, bypass checks), enabled plugins, MCP servers, skills, agents, commands, rules, `CLAUDE.md` |
| Antigravity Desktop | `~/.gemini/antigravity/` | Brain sessions (`transcript.jsonl` / `transcript_full.jsonl`), tool chains, prompts with project tags, skills, knowledge items, MCP servers |
| Antigravity CLI | `~/.gemini/antigravity-cli/` | Brain sessions, skills, plugins, settings, history count, import manifest (stripped in privacy mode), cached projects, MCP servers |
| Antigravity IDE | `~/.gemini/antigravity-ide/` | Brain sessions, skills, plugins, MCP servers |
| Jetski | `~/.gemini/jetski/`, `~/.gemini/jetski/builtin/skills/`, `~/.gemini/config/skills/` | Brain intelligence, skills, MCP servers |
| Agents Hub | `~/.agents/skills/` | Universal `npx skills add` cross-agent skills with lint metadata |
| Cursor | `~/.cursor/mcp.json`, `~/.cursor/rules/*.{mdc,md}`, `~/.cursor/skills/` | MCP servers, rules (`alwaysApply`, `globs`), skills |
| OpenAI Codex CLI | `~/.codex/config.toml`, `~/.codex/AGENTS.md`, `~/.codex/skills/` | Model, `approval_policy`, `sandbox_mode` (flags unsafe `never` + `danger-full-access`), MCP servers, `AGENTS.md`, skills |
| GitHub Copilot / VS Code | `~/.copilot/{skills,mcp-config.json}`, VS Code user `mcp.json` (macOS, Linux, Windows) | Copilot skills and MCP servers |
| Cline / Roo Code | `~/.cline/`, `~/.roo/`, VS Code globalStorage `cline_mcp_settings.json` and `mcp_settings.json` | MCP servers, rules, skills |
| Continue | `~/.continue/{config.json,config.yaml,skills/,rules/}` | Models count, MCP servers, skills, rules |
| Windsurf | `~/.codeium/windsurf/{skills/,mcp_config.json,memories/global_rules.md}` | Skills, MCP servers, global rules |
| JetBrains AI / Junie | macOS/Linux/Windows `JetBrains/Air/rules/`, `~/.junie/{guidelines.md,mcp/mcp.json}` | Rules, Junie guidelines, MCP servers |
| OpenCode | `~/.opencode/` or `~/.config/opencode/` (`opencode.jsonc`/`opencode.json`, `agent/`, `skills/`, `command/`, `tool/`, `plugins/`, `themes/`, `glossary/`, `tui.json`, `AGENTS.md`) | Providers, MCP servers, disabled/enabled tools, redacted permissions, agents, skills, commands, custom tools, plugins, themes, glossary |
| Zed | `~/.config/zed/settings.json` (or Windows `AppData/Roaming/Zed/settings.json`) | `context_servers` normalized into MCP inventory |
| Aider | `~/.aider.conf.yml`, `~/.aider.model.settings.yml`, `~/.aiderignore` | Presence of global Aider config, model settings, and ignore file |

## Repository-level scanning (`--repos`)

Pass specific repo paths or a parent directory such as `--repos ~/Code`. The scanner discovers git repositories recursively up to `--repo-depth` levels (default `3`, max `20`) while skipping build and cache directories (`node_modules`, `.git`, `vendor`, `__pycache__`, `dist`, `build`, `.next`, `.venv`, `venv`, `.cache`, `.npm`, `.yarn`, `coverage`, `.terraform`).

For every discovered repository, `scanRepos()` inspects:

- **Root instruction files:** `GEMINI.md`, `CLAUDE.md`, `AGENTS.md`, `AGENTS.override.md`, `CONVENTIONS.md`.
- **Universal MCP config:** `.mcp.json`.
- **Tool directories:** `.gemini/` (`settings.json`, `skills/`, `agents/`, `commands/`, nested `GEMINI.md`), `.claude/` (`settings.json`, `skills/`, `agents/`, `commands/`, `rules/`, root `.md`), `.cursor/` (`rules/*.mdc`, `mcp.json`, `skills/`) plus legacy `.cursorrules`, `.github/copilot-instructions.md` + `.github/instructions/*.instructions.md` + `.github/prompts/*.prompt.md` + `.github/agents/*.agent.md` + `.vscode/mcp.json`, `.clinerules` + `.roorules` + `.roo/`, `.windsurfrules` + `.windsurf/`, and `.junie/`.
- **Ignore files:** `.geminiignore`, `.cursorignore`, `.aiignore`, `.aiderignore`.
- **Tech stack indicators:** Node.js, Python, Go, Rust, Terraform, Kubernetes, Docker, Java, Ruby, and more (used by offline deterministic skill suggestions).

## Pre-redaction security and MCP hygiene

Before redacting configuration objects, `lib/scanners.js` extracts structured, value-free security metadata into `m.mcp_inventory` and `m.security_findings`:

- **Hardcoded secrets.** Inspects MCP `env`, `headers`, and `args` (plus instruction files and `SKILL.md` files) against 24 credential regex patterns in `lib/redact.js` and substring-matched sensitive key names. Skips environment variable indirections (`${VAR}`, `$VAR`, `env:VAR`, `{{VAR}}`, `process.env.VAR`) and obvious placeholders (`<your-key>`, `changeme`). Records only server, field name, and `secret_type`, never the credential value.
- **Supply-chain pinning.** Flags unpinned `npx -y <pkg>`, `uvx <pkg>`, and Docker `:latest` MCP commands.
- **Path validation.** Checks local script and binary paths referenced in stdio MCP server definitions and flags missing executables or scripts.
- **Duplicate and conflicting MCPs.** `detectDuplicateMcps()` detects MCP servers defined in multiple tools or scopes with divergent transport/command/args signatures.
- **Dangling symlinks.** Detects broken symlinks in skill and extension directories.
- **Unsafe permission defaults.** Flags Claude Code `bypassPermissions` / wildcard bash allowances and Codex CLI `approval_policy = "never"` paired with `sandbox_mode = "danger-full-access"`.

## Instruction files and 4-tier memory

Every global, private memory, and repository instruction file is normalized into `m.instruction_files[]` with:

- `word_count`, `line_count`, `bytes`, and estimated token tax (`est_tokens`)
- Markdown headings (`sections`) and modification timestamp (`mtime_iso`)
- Dead local markdown links and `@path/to/file` imports (`broken_refs`, ignoring fenced code blocks)
- Value-free secret hits (`secret_hits: [{ type, line }]`)
- Extracted package manager, test runner, and language directives (`directives`) for cross-tool contradiction checks

For Gemini CLI, `scanMemoryTiers()` maps all four tiers:

| Tier | Scope | Location |
|:---|:---|:---|
| 1. Global Personal | All sessions | `~/.gemini/GEMINI.md` |
| 2. Extension Context | Extension-scoped | `~/.gemini/extensions/*/context/` |
| 3. Project Shared | Team repo | `<repo>/GEMINI.md` and `<repo>/.gemini/GEMINI.md` |
| 4. Private Project | User per-project | `~/.gemini/tmp/<hash>/memory/MEMORY.md` and sibling files |

## Cross-tool `SKILL.md` metadata

`parseSkillsDir()` runs across Gemini CLI, Claude Code, Antigravity (all 3 flavors), Jetski, Agents Hub, Cursor, Codex CLI, Continue, Windsurf, OpenCode, and repository skills. For each skill, it records:

- `line_count`, `word_count`, `est_tokens`
- `frontmatter_valid`, `frontmatter_name`, `description`
- `_has_gotchas`, `_has_validation`
- `has_references_dir`, `has_scripts_dir`
- `broken_local_refs`, `secret_hits`, and hardcoded `tool_refs` (for portability linting)

## Policy engine v0.40+ and TOML parsing

`lib/toml-lite.js` parses Gemini policy TOML files (`parsePolicyToml`) and structured configs like Codex `config.toml` (`parseTomlDocument`) with quote-aware `#` comment stripping, multiline arrays and triple-quoted strings, escaped strings, dotted/hyphenated table headers, and inline tables with quoted commas or `=`.

Extracted policy fields include `toolName`, `decision`, `commandPrefix` (string or array), `commandRegex`, `argsPattern`, `priority`, `modes`, `mcpName`, `denyMessage`, `interactive`, `subagent`, and `toolAnnotations`.

## Conversation and behavioral intelligence

`scanConversations()` and `scanAntigravityFlavor()` respect `--chat-days N` across `logs.json`, `chats/session-*.jsonl`, and Antigravity `transcript.jsonl` / `transcript_full.jsonl` using timezone-safe `Date.parse()` comparisons and bounded file reads.

Extracted signals include:

- Top 20 tools, models used, token totals (`input`, `output`, `cached`, `thoughts`), and session counts (counting only sessions matching the `--chat-days` window)
- Deduplicated sliding 3-gram behavioral chains (`chain_patterns`), preserved safely in privacy mode
- Shell executable names only (`command_verbs`, zero arguments or flags) for offline skill suggestions

## Partial environments and privacy guarantees

When `~/.gemini` does not exist, the scanner sets `gemini_cli_installed: false`, skips Gemini-only sub-scans, and completes all other ecosystem and repository scans with exit code `0`.

Before writing `gemini-env-manifest.json`, `collapseForPrivacy()` in `lib/privacy.js` deep-clones the manifest and strips:

- `_raw_settings` and `settings._raw` (never created in v4.0, also stripped defensively)
- All raw markdown `content` fields (`global_gemini_md.content`, `memory_tiers.*.content`)
- Raw `policies.files` TOML text and `antigravity_cli.import_manifest`
- `user_prompts`, `thought_topics_top_15`, `projects`, and raw `tool_chains` across Gemini CLI, Antigravity Desktop/CLI/IDE, and Jetski
- OS home directory paths (rewritten to `~`) and real repository names/paths (rewritten to `repo-1`, `repo-2`, and so on across every section)

Pass `--include-prompts` only when you explicitly want uncollapsed local output.
