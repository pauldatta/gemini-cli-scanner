# Contributing to gemini-cli-scanner

Guide for humans and coding agents working on `gemini-cli-scanner` v4.0.

## Architecture

```
scanner.js                 Headless CLI entry point, strict arg parsing, pipeline, CI gates
tui.js                     Interactive TUI and npm bin router (forwards headless flags and non-TTY to scanner.js)
lib/
  scanners.js              All 28 scan* functions across 17 AI tools, repos, memory, and pre-redaction MCP hygiene
  redact.js                24 secret patterns, substring key matching, value-free detectSecrets()
  privacy.js               Pure deep-clone collapseForPrivacy() and sanitizePath()
  toml-lite.js             Zero-dep TOML parser for Gemini policies and Codex config.toml
  scoring.js               0-100 6-dimension governance rubric and top score-lift actions
  advisor.js               Advisory engine (GCS-* rule IDs), instruction audit, skill linter, critical tier cap
  gemini-client.js         Zero-dep Node 18+ fetch client for Gemini Developer API and Vertex AI
  suggest.js               Hybrid offline deterministic + two-stage Gemini REST skill suggestion engine
  diff.js                  Scan-to-scan diffManifests() compatible with v3 and v4 manifests
  doctor.js                Dry-run-by-default environment doctor with safe --apply scaffolding (.bak backups)
  report.js                Markdown report generator (re-exports computeScore)
  reporters/
    sarif.js               SARIF 2.1.0 reporter for GitHub Code Scanning and CI
    html.js                Standalone zero-CDN HTML reporter with per-render CSP nonce
  dashboard/
    aggregator.js          Hardened v2 team aggregator (trends, matrices, security/MCP hygiene, prototype-safe maps)
    server.js              Loopback HTTP server (127.0.0.1, nonce CSP, Host/CSRF validation, atomic state writes)
    dashboard.html         Single-file SPA with zero innerHTML, zero inline handlers, and zero external CDNs
commands/                  Gemini CLI extension /scan and /scan-repos slash commands
skills/                    Agent skill definitions (skills/env-scanner, skills/scan)
test/                      Node.js native test runner suites (node --test)
docs/                      VitePress documentation site (separate docs/package.json)
```

## Non-negotiable rules

### True zero runtime dependencies

The root package has zero npm dependencies (`"dependencies": {}` in `package.json`) and no committed `node_modules/`. Do not add runtime dependencies. Everything runs on Node.js 18+ built-in modules (`node:fs`, `node:os`, `node:path`, `node:crypto`, `node:http`, `node:https`, `node:util`, `node:child_process`, `node:readline`, `node:test`, `node:assert`, and global `fetch`).

`docs/` has its own `docs/package.json` for VitePress and ignores `docs/node_modules/` in `docs/.gitignore`.

### Privacy-by-default

`collapseForPrivacy()` in `lib/privacy.js` is a pure deep-clone function that sanitizes the manifest before writing `gemini-env-manifest.json`:

- Strips `_raw_settings`, `settings._raw`, all raw markdown `content`, `policies.files`, `antigravity_cli.import_manifest`, and raw `user_prompts` and `tool_chains` across Gemini CLI, Antigravity Desktop/CLI/IDE, and Jetski.
- Replaces OS home directory prefixes with `~` and anonymizes repository names and paths to `repo-1`, `repo-2`, and so on across `repos`, `mcp_inventory`, `security_findings`, `instruction_files`, `advisory`, and `doctor`.
- Preserves aggregate metrics, `chain_patterns`, `command_verbs`, `sophistication_score`, `advisory`, `diff`, `ci_gate`, and value-free hygiene findings.
- `--include-prompts` disables collapse for local analysis. The Markdown and HTML reports use the in-memory manifest locally.

When adding any field that may contain user text, file contents, credentials, or local paths, update `lib/privacy.js` and add adversarial assertions in `test/privacy.test.js`.

### Credential redaction and secret detection

`lib/redact.js` exports `redact`, `redactDict`, `redactValue`, `REDACT_PATTERNS`, `SENSITIVE_KEYS`, `detectSecrets`, `isSensitiveKey`, `isEnvVarRef`, and `looksLikePlaceholder`.

- Never store raw unredacted config objects on the manifest.
- Extract security signals before redacting, recording only `{ type, line }` or `{ field, secret_type }` and never the secret value.
- Pipe any serialized config dictionary through `redactDict()`.

### Dashboard and HTML security

Any change to `lib/dashboard/server.js`, `lib/dashboard/dashboard.html`, or `lib/reporters/html.js` must preserve:

- Loopback-only default bind (`127.0.0.1`), `Host` allowlist, same-origin CSRF checks on `POST`, no wildcard CORS, and per-request nonce CSP with no external CDNs.
- Zero `innerHTML`, zero inline `onclick` or `style` attributes, and safe script JSON escaping (`\u003c`, `\u003e`, `\u0026`, `\u2028`, `\u2029`) with function replacers.
- `Object.create(null)` or `Map` for all dynamic keys (filenames, reporter labels, skill names, MCP server names).

### Tests

- Runner: `node --test test/*.test.js` (zero test frameworks).
- Run `npm test` before committing. Every new feature or bug fix requires unit tests under `test/`.
- Clean up temporary directories in `after` or `afterEach` hooks.

### Version synchronization

`scanner.js` and `tui.js` read `VERSION` dynamically from `package.json`, and `docs/.vitepress/config.mjs` reads `package.json` at build time. When bumping versions, keep `package.json` and `gemini-extension.json` identical. CI enforces version parity on every PR and release tag.

## Adding a new scanner

1. Add `scanNewTool(home, opts)` to `lib/scanners.js`, returning `{ found: boolean, ...data }`.
2. Reuse `isDirOrSymlinkDir()`, `isFileOrSymlinkFile()`, `analyzeMcpServers()`, `parseSkillsDir()`, and `buildInstructionFile()` so security hygiene, instruction auditing, and symlink safety apply automatically.
3. Wire the scanner into `scanner.js` (and `ALL_SCANNERS` for `--only`/`--exclude`).
4. Update `lib/privacy.js` if the output holds paths or user text, and add privacy tests.
5. Surface the tool in `lib/scoring.js`, `lib/diff.js`, `lib/report.js`, and `lib/dashboard/aggregator.js`.
6. Add unit tests in `test/ecosystem.test.js` or `test/scanners.test.js` and document the paths in `docs/reference/scanning.md`.

## Adding a CLI flag

1. Add the option and strict validation to `parseArgs()` in `scanner.js` and document it in `getHelpText()`.
2. Confirm `tui.js` routes the flag to `scanner.js` via `resolveCliRoute()`.
3. Update `README.md`, `docs/reference/cli-tui.md`, `docs/guide/quick-start.md`, and `skills/env-scanner/SKILL.md`.

## Running locally

```bash
# Run full test suite (no npm install needed at root)
npm test

# Quick scan
node scanner.js --skip-suggestions --skip-update-check

# All report formats
node scanner.js --skip-suggestions --format all

# Doctor dry-run
node scanner.js doctor

# Interactive TUI
node tui.js

# Team dashboard
node tui.js dashboard --source ./scan-results

# Build VitePress docs
cd docs && npm ci && npm run docs:build
```

## Commit messages

Use conventional commits: `feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `ci:`.
