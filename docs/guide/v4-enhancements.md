# What changed in v4.0

`gemini-cli-scanner` v4.0 turns the tool from a Gemini-centric inventory script into a zero-dependency security, MCP hygiene, and governance auditor across 17 AI coding tools. This document explains the project's purpose, every critical bug and vulnerability we found and fixed in v3.x, the architectural decisions behind v4.0, every new capability, migration guidance for v3.x users, and how we verified the release.

## Why this repository exists

Modern engineering teams rarely use a single AI coding assistant. One developer's machine often mixes Gemini CLI, Claude Code, Antigravity, Cursor, Codex CLI, GitHub Copilot, and a half-dozen MCP servers, each with its own configuration file, permission policy, and instruction markdown. Three failures happen quickly in that setup:

1. Plaintext API keys and unpinned `npx -y` commands creep into MCP configs and `GEMINI.md` / `CLAUDE.md` files.
2. Instruction files drift across tools, bloat startup context tokens, or accumulate dead file links.
3. Repeating multi-step workflows stay trapped inside individual developers' chat histories instead of becoming shared skills and policies.

`gemini-cli-scanner` audits those local configurations read-only, scores governance maturity on a transparent scale, flags concrete security and hygiene fixes, extracts reusable skill candidates, and aggregates privacy-safe manifests across teams.

## Critical bugs and security vulnerabilities fixed from v3.x

An audit of the v3.6.0 baseline uncovered severe packaging, privacy, web security, scoring, and CLI defects. Every one of them is fixed in v4.0.

### 1. Broken fresh-clone installs from committed `node_modules/`

- **Root cause:** v3.x depended on `@google/genai` and committed 505 files (6.0 MB) inside `node_modules/` so `gemini extensions install` would work without an `npm install` hook. Unanchored Python rules (`dist/`, `build/`) in `.gitignore` silently excluded the compiled `dist/` and `build/` entrypoints of 9 committed packages, including `@google/genai/dist/node/index.cjs`. CI masked the breakage by running `npm ci`. On a fresh clone or `gemini extensions install`, even `node scanner.js --version` crashed with `MODULE_NOT_FOUND`. Worse, `@google/genai@1.52.0` required Node `>=20`, breaking the declared `engines.node >=18.0.0`.
- **Fix:** Replaced `@google/genai` with a 355-line zero-dependency REST client (`lib/gemini-client.js`) using Node 18+ `fetch` and `gcloud` ADC. Removed `@google/genai` from `package.json`, anchored `/dist/` and `/build/` in `.gitignore`, and deleted all 505 tracked files from `node_modules/`. Fresh clones and `gemini extensions install` now run with zero install step.

### 2. Plaintext secret leaks in privacy-collapsed manifests

- **Root cause:** `scanSettings()` attached an unredacted `settings._raw` object, and `scanner.js` copied it to `m._raw_settings` so `lib/advisor.js` could inspect security flags. `collapseForPrivacy()` never deleted either field, dumping plaintext MCP `env` keys and tokens twice into the supposedly privacy-safe `gemini-env-manifest.json`. `collapseForPrivacy()` also forgot to strip `user_prompts` from `antigravity_cli` and `antigravity_ide`, left raw `global_gemini_md.content`, `memory_tiers.*.content`, `policies.files`, and `antigravity_cli.import_manifest` intact, and leaked OS usernames inside file paths.
- **Why tests missed it:** `scanner.js` had no `require.main === module` guard, so `test/privacy.test.js` copy-pasted a stale copy of `collapseForPrivacy()` instead of importing production code.
- **Fix:** Eliminated `settings._raw` and `m._raw_settings` completely. Extracted pure `collapseForPrivacy()` and `sanitizePath()` into `lib/privacy.js`, stripped all raw content, policy text, import manifests, and prompts across all Antigravity and Jetski flavors, scrubbed OS home paths and repository/private-project identifiers across every manifest section (including advisory titles and doctor checks), fixed `safeClone()` cycle tracking so shared non-circular references in `advisory.by_category` never turn into `null`, and wired `test/privacy.test.js` directly to `lib/privacy.js` with adversarial leak assertions.

### 3. Redaction blind spots for modern credential formats

- **Root cause:** `lib/redact.js` matched `/sk-[a-zA-Z0-9]{20,}/` (missing hyphens in OpenAI `sk-proj-...` and Anthropic `sk-ant-api03-...` keys), checked only `ghp_` for GitHub tokens, and used exact key matching in `SENSITIVE_KEYS` (missing `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GITHUB_TOKEN`, `AWS_SECRET_ACCESS_KEY`, `DATABASE_URL`, and `POSTGRES_PASSWORD`).
- **Fix:** Expanded `lib/redact.js` to 24 ordered secret patterns (adding OpenAI project/service keys, Anthropic, Google `AQ.`, all GitHub `gh[pousr]_` and `github_pat_`, AWS `AKIA`/`ASIA`, PEM private keys, JWTs, `Bearer`/`Basic`, credentialed URLs, Slack, HuggingFace, GitLab, npm, PyPI, Notion, Linear, Tavily, and Perplexity), switched `isSensitiveKey()` to case-insensitive substring matching with a safe metadata allowlist (`total_tokens`, `auth_type`, `secret_hits`, etc.), added `isEnvVarRef()` and `looksLikePlaceholder()`, and added value-free `detectSecrets(text)` returning `{ type, line }`.

### 4. Team dashboard XSS, exposed LAN bind, wildcard CORS, and arbitrary file read

- **Root cause:** `lib/dashboard/server.js` listened on all interfaces (`0.0.0.0`/`::`), sent `Access-Control-Allow-Origin: *`, lacked CSP/Host/CSRF headers, injected unescaped `JSON.stringify` into `<script>` via `String.prototype.replace` (allowing `</script>` breakouts and `$&` corruption), served arbitrary files from `sourceDir` on `/api/manifest/:file` without `.json` or symlink containment checks, had no `POST` body cap, opened browsers through a shell `exec()`, and crashed on `constructor.json` or `null` JSON files via plain-object prototype lookups. `dashboard.html` injected unescaped strings into `innerHTML` and inline `onclick="..."` handlers, loaded Google Fonts externally, and used invalid CSS (`var(--green)22`) that made chart bars invisible.
- **Fix:** Bound exclusively to `127.0.0.1` by default (`--host` optional), removed wildcard CORS, added `Host` DNS-rebinding checks and same-origin `POST` CSRF checks, enforced per-request 128-bit nonce CSP with zero external CDNs, escaped `<`, `>`, `&`, `\u2028`, `\u2029` using function replacers, rewrote `dashboard.html` with pure `document.createElement`/`textContent`/`addEventListener` (zero `innerHTML`, zero inline `onclick`, zero inline `style` attrs), hardened `/api/manifest/:file` with `.json`, `realpathSync` trailing-separator containment, and manifest validation, capped `POST /api/assemble` at 1 MB (`413`), switched `team-state.json` writes to atomic temp+rename (`0600`), switched browser open to `execFile`, and moved all dynamic maps and sort tables to `Object.create(null)` / `Map`.

### 5. Broken headless `npx` CLI routing and plaintext API key echo in TUI

- **Root cause:** `package.json` pointed `"bin"` at `tui.js`, which only intercepted `dashboard`. Running documented commands like `npx gemini-cli-scanner --skip-suggestions` or `--version` ignored all flags and opened the interactive TUI (or hung in non-TTY CI). `tui.js` also echoed pasted API keys in cleartext and printed `export GOOGLE_API_KEY=<raw_key>` into scrollback, ignored `GEMINI_API_KEY`, leaked buffered keypresses during readline prompts, crashed on undefined `key` in `scrollableView`, and wiped missing-report warnings in under 1 ms.
- **Fix:** Added `resolveCliRoute()` in `tui.js` to route all `--*`/`-*` flags, `scan`/`doctor`/`diff` subcommands, and non-TTY runs straight to `scanner.js` (via `process.execPath`), and `dashboard` directly to `lib/dashboard/server.js`. Added `askMasked()` to echo `*` without printing raw keys, added `GEMINI_API_KEY` parity, fixed alt-screen buffer and `SIGINT`/`SIGTERM` restore, added ANSI column-aware wrapping and terminal `resize` handling, and switched version lookups to `package.json`.

### 6. Retired Gemini model IDs and JSON fence truncation

- **Root cause:** `lib/suggest.js` hardcoded retired models (`gemini-3.1-flash-lite-preview` and `gemini-3-pro-preview`), split model JSON on the first ` ``` ` fence (truncating valid Stage 2 `SKILL.md` templates that contain fenced code blocks), retried all models on HTTP 401/403 auth errors, ignored `antigravity_cli` and `antigravity_ide` brains, omitted `project` on Antigravity prompts so they could never pass cross-project gating, and failed single-monorepo users permanently.
- **Fix:** Updated fallback chains to live models (`gemini-3.5-flash-lite` -> `gemini-3.1-flash-lite` -> `gemini-3-flash-preview` for Stage 1; `gemini-3.1-pro-preview` -> `gemini-3-flash-preview` for Stage 2), added `--model` and `GEMINI_MODEL` overrides, enabled `responseMimeType`/`responseSchema`, added a string-aware balanced brace/bracket JSON extractor, filtered `thought: true` parts, failed fast on 401/403, capped Stage 2 concurrency at 3 with exponential backoff on 429/503, merged all three Antigravity flavors, and added a single-monorepo `>= 6` occurrence override.

### 7. Advisory, scoring, TOML, and scanner logic bugs

- **YOLO critical paradox:** In v3.x, the YOLO critical check ran only when `parsedRules.length > 0`, so having zero policy files produced zero critical findings while adding a policy triggered a critical. Fixed so YOLO without deny safeguards always fires `GCS-POL-002` (`critical`), and global deny rules without `modes` properly satisfy yolo coverage.
- **TOML and policy rule fixes:** Fixed `lib/toml-lite.js` to strip `#` comments outside quotes, handle multiline arrays and triple-quoted strings, unescape basic strings, parse dotted/hyphenated tables, and preserve commas/`=` inside quoted inline tables. Fixed destructive-command checks to support TOML arrays and `commandRegex`, and fixed duplicate-rule keys to include `mcpName`, `modes`, `commandRegex`, `argsPattern`, and `interactive`.
- **Inverted MCP precedence and repo-only blind spot:** Fixed `GCS-MCP-004` to state the real Gemini CLI precedence (workspace `.gemini/settings.json` overrides user `~/.gemini/settings.json`), and stopped skipping MCP governance when only repo-level MCP servers exist.
- **Single-tool Expert ceiling and `/67` mismatch:** v3.x printed unscaled points summing to 115 next to a `/67` total, ignored advisory findings in `computeMaturity()`, and capped single-tool Gemini users at 87% (below the 90% Expert bar). Replaced with the 0-100 6-dimension adaptive rubric and critical-finding tier cap.
- **Dashboard aggregation bugs:** Fixed `warnings` (plural) vs `warning` (singular) so warnings no longer always display as `0`, fixed privacy-mode `chain_patterns` fallback, added Antigravity CLI/IDE and all 17 tools, fixed `assembleToolkit()` denominator, honored `stale_scan_days`, and fixed word-boundary `/\brm\b/` policy matching.
- **Cross-platform and symlink bugs:** Replaced `ent.isDirectory()` with symlink-safe `isDirOrSymlinkDir()` and loop guards (catching `gemini extensions link .` and `npx skills add` symlinks), used `os.homedir()` for Windows, added Linux/Windows JetBrains paths and Windows admin policies, fixed `--chat-days` on `logs.json`, `totalSessions`, and Antigravity transcripts, serialized `skill_extraction.auto_created_names` as an `Array` instead of a `Set` (`{}` in JSON), and harmonized every `GCS-*` rule ID between `lib/scanners.js` and `lib/advisor.js`.

## Key architectural decisions

### Why native `fetch` instead of an external SDK

`lib/suggest.js` only calls one endpoint (`:generateContent`). Pulling in `@google/genai` plus transitive protobuf and gRPC/HTTP helpers added 505 files, broke `gemini extensions install`, created Dependabot churn, and dropped Node 18 compatibility. Writing `lib/gemini-client.js` directly on Node 18+ `fetch` restored true zero-dependency distribution across `npx`, `gemini extensions install`, and `npx skills add` while keeping both Gemini Developer API (`x-goog-api-key` header) and Vertex AI (gcloud ADC and GCE metadata) support with injectable mocks for deterministic tests.

### Why a 0-100 6-dimension rubric with a critical cap

Developers ignored the old `/67` score because category numbers did not add up to the headline number, and installing 4 ungoverned MCP servers earned more points than configuring safety policies. The v4.0 rubric (`lib/scoring.js`) gives each dimension an explicit budget summing to 100 (`25 + 15 + 20 + 20 + 10 + 10`), weights security and policy highest, adapts `cross_tool` so single-tool experts can earn 100/100, attaches `impact_points` to every finding so `top_lift_actions` tells users what fixes move the score most, and caps maturity at Intermediate whenever a critical security finding stays open.

### Why pre-redaction signal extraction plus pure privacy collapse

Earlier versions faced a tension: `advisor.js` needed to detect hardcoded MCP secrets and unsafe settings, so `scanners.js` kept raw unredacted JSON on the manifest, which then leaked to disk. v4.0 resolves this cleanly by extracting value-free boolean and metadata signals (`settings.security_flags`, `settings.hooks_summary`, `settings.mcp_governance`, `mcp_inventory`, `security_findings`, `instruction_files[].secret_hits`) during scanning before `redactDict()` strips raw values, and running pure deep-clone `collapseForPrivacy()` in `lib/privacy.js` before serialization. No secret value ever enters the manifest object.

## New features in v4.0

- **17-tool ecosystem scanning:** Added Cursor, OpenAI Codex CLI, GitHub Copilot / VS Code, Cline / Roo Code, Zed, Aider, Jetski, and Agents Hub (`~/.agents/skills`), deepened Claude Code (`settings.json` hooks/permissions, `~/.claude.json` MCPs, agents, commands, rules), Gemini custom commands (`~/.gemini/commands/*.toml`) and hooks, Continue, Windsurf, JetBrains Junie, OpenCode, and multi-tool repository scanning (`.mcp.json`, `AGENTS.md`, `.cursor/rules/*.mdc`, `.github/copilot-instructions.md`, `.clinerules`/`.roorules`, `.windsurfrules`, `.junie/`, ignore files, and repo stacks).
- **Pre-redaction MCP and config security hygiene:** Detects hardcoded secrets across 24 patterns, unpinned `npx`/`uvx`/Docker packages, broken local MCP paths, cross-tool MCP conflicts, dangling skill/extension symlinks, and unsafe Claude/Codex permission defaults.
- **Deep instruction file auditor:** Audits `GEMINI.md`, `CLAUDE.md`, `AGENTS.md`, `.cursorrules`, `.cursor/rules/*.mdc`, `.github/copilot-instructions.md`, and private `MEMORY.md` for startup token tax, bloat (`>2,500` / `>6,000` tokens), broken local links and `@include` refs, secret hits, cross-tool parity and staleness drift, and conflicting package-manager or test-runner directives.
- **Cross-tool `SKILL.md` linter:** Lints skills across all scanned tools for YAML frontmatter validity, kebab-case naming, trigger description quality, monolithic size (`>500` lines / `>3,000` tokens without `references/`), broken local refs, embedded secrets, and tool-specific lock-in in shared skills.
- **Hybrid offline + AI skill suggestions:** Runs offline deterministic suggestions (unported cross-tool skills, recurring `command_verbs`, MCP tool clusters, repo stack gaps) with zero API keys, and adds the two-stage Gemini REST pipeline with self-linted `SKILL.md` templates when credentials are set.
- **Multi-format reporting, diffing, doctor, and CI gates:**
  - `--format md|json|sarif|html|all` (adding valid SARIF 2.1.0 and standalone strict-CSP HTML reports with inline SVG charts and live filtering)
  - `--diff <baseline.json>` (and `diff <baseline.json>`) showing score, tier, tool, skill, MCP, and finding deltas
  - `doctor` / `--fix` (dry-run by default) and `--apply` (safe starter scaffolding for `safety.toml`, `GEMINI.md`, `.geminiignore`, and `.bak`-backed stale `.extraction.lock` cleanup)
  - `--min-score N` and `--fail-on critical|warning` CI gates (exit code `2`), `--only`/`--exclude` filters, `--json` stdout output, `-o`/`--output` alias, and `-h`/`--help`
- **Team Dashboard v2 and TUI upgrade:** Added inline SVG team trend charts, per-reporter sparklines, Security and MCP Hygiene rollups, Top Recurring Findings, tabbed CLI Detection / Engineer x Tool / Gap matrices, interactive standardization sliders, Light/Dark theme toggle, formula-safe CSV/JSON/Markdown exports, and keyboard shortcuts (`Esc`, `/`, `r`). Upgraded `tui.js` with `/` search (`n`/`N`), `a`/`c`/`w` severity filtering, Security and MCP panel, Team Dashboard launcher, `j`/`k` navigation, and alt-screen restore.
- **Hardened CI/CD:** Updated `test.yml` to Node `[20, 22, 24]` with zero-dep verification, version-parity checks, CLI bin smoke tests, and VitePress build checks; upgraded `docs.yml` actions (`checkout@v6`, `setup-node@v6`, `configure-pages@v6`, `upload-pages-artifact@v5`, `deploy-pages@v5`, Node 22) with PR build checks; hardened `issue-triage.yml` (`coreTools: []`, sanitized `<untrusted_issue_*>` boundaries, safe `env:` issue numbers, `area/dashboard` and `area/security` labels); updated `dependabot.yml` to monitor `/docs`.

## Backward compatibility and migration notes for v3.x users

- **Score scale change (`/67` to `/100`):** `sophistication_score.max` is now `100` and `sophistication_score.version` is `"4.0"`. Both `score` and `total` are populated with the same 0-100 integer so scripts reading `sophistication_score.total` keep working. `breakdown` entries are now objects (`{ earned, max, label, detail }`) instead of raw numbers.
- **Mixed v3 and v4 team folders:** `lib/dashboard/aggregator.js`, `lib/diff.js`, `lib/report.js`, and `tui.js` accept both legacy v3 manifests (`/67`, singular `warning`, `_raw_settings`) and v4 manifests (`/100`, plural `warnings`, `settings.security_flags`). Existing `team-state.json` files upgrade automatically on next sync.
- **CI scripts and `npx` flags:** Because `tui.js` now forwards all flags and non-TTY invocations to `scanner.js`, headless commands like `npx gemini-cli-scanner --skip-suggestions` work directly without needing `node scanner.js`. Update any CI script that asserted `/67` scores or old `breakdown` shapes.
- **Environment variables:** `GEMINI_API_KEY` is now supported everywhere alongside `GOOGLE_API_KEY` and `GOOGLE_CLOUD_PROJECT`. If your scripts previously pinned retired preview models (`gemini-3.1-flash-lite-preview` or `gemini-3-pro-preview`), switch to `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, or `gemini-3.1-pro-preview` (or unset the override to use the built-in chain).
- **Removed `node_modules/`:** If you maintain a local git clone, `git pull` removes the old tracked `node_modules/` directory. No `npm install` is needed at the repository root.

## Verification summary

- **Zero-dependency test suite:** `npm test` passes 281/281 tests across 16 test files (72 suites, 0 failed, 0 skipped) with zero root `node_modules/` and zero runtime npm dependencies.
- **Adversarial end-to-end verification:** 59/59 adversarial E2E checks pass against synthetic homes containing fake OpenAI, Anthropic, Google, GitHub, AWS, PEM, and credentialed URL secrets, Antigravity Desktop/CLI/IDE prompts, private `MEMORY.md`, unpinned `npx -y`, broken MCP paths, dangling symlinks, and YOLO without policies. Confirmed zero leaked secrets, prompts, markdown contents, or home usernames in `gemini-env-manifest.json`, valid SARIF 2.1.0 output, and zero-XSS strict-CSP HTML reports.
- **Live dashboard security verification:** Verified loopback binding (`127.0.0.1`), per-request nonce CSP, `Host` DNS-rebinding rejection, CSRF origin checks, `405` method filtering, `/api/manifest/:file` traversal/symlink/`team-state.json` rejection, 1 MB `POST` body cap (`413`), prototype-pollution safety (`constructor.json`), and clean headless browser rendering with zero console or CSP errors.
- **Documentation build:** Verified VitePress production build (`cd docs && npm ci && npm run docs:build`) exits 0 with zero broken links or untracked artifacts.
