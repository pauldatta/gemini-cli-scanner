# Quick start

`gemini-cli-scanner` v4.0 runs on Node.js 18 or later with zero runtime npm dependencies. Everything runs locally on your machine.

## Run with npx

```bash
npx gemini-cli-scanner
```

In an interactive terminal (TTY) with no flags, `npx gemini-cli-scanner` opens the TUI:

| Menu item | What it does |
|:---|:---|
| Quick Scan | Audits local tools and optional repos without skill suggestions (fast, no API key) |
| Full Scan | Runs the environment audit plus the two-stage Gemini REST skill suggestion pipeline |
| View Report | Opens `scan-results/gemini-env-report.md` with `t` section jump and `/` text search |
| Maturity Dashboard | Displays the 0-100 6-dimension breakdown, security and MCP summary, and `a`/`c`/`w` severity filters |
| Team Dashboard | Starts the local loopback web dashboard on `127.0.0.1:3847` |
| Auth Settings | Switches between Vertex AI and API key credentials with masked input |

In non-TTY environments (such as CI runners or piped shells), or whenever you pass any CLI flag or subcommand, `tui.js` routes directly to `scanner.js` in headless mode.

## Headless mode

```bash
# Quick scan (privacy-collapsed JSON + Markdown report)
npx gemini-cli-scanner --skip-suggestions

# Scan repos recursively and emit JSON, Markdown, SARIF 2.1.0, and HTML
npx gemini-cli-scanner --repos ~/Code --chat-days 30 --format all

# Limit to specific scanners and emit JSON directly to stdout
npx gemini-cli-scanner --only gemini,claude,cursor --skip-suggestions --json

# Compare current scan against a saved baseline manifest
npx gemini-cli-scanner --skip-suggestions --diff ./baseline-manifest.json
```

If an older `npm` version intercepts a flag before forwarding it, pass `--` before scanner options: `npx gemini-cli-scanner -- --skip-suggestions`.

## CI gates and SARIF output

Use `--min-score` and `--fail-on` to enforce governance baselines in pull requests or scheduled workflows. Violations exit with code `2`.

```bash
# Fail if maturity score drops below 75 or any critical finding exists
npx gemini-cli-scanner --skip-suggestions --format sarif --min-score 75 --fail-on critical
```

Upload `scan-results/gemini-env-report.sarif` to GitHub Code Scanning with `github/codeql-action/upload-sarif`.

## Environment doctor

Inspect actionable hygiene problems without modifying any files:

```bash
npx gemini-cli-scanner doctor
```

Doctor checks stale `.extraction.lock` files, missing `~/.gemini/policies/safety.toml`, missing `~/.gemini/GEMINI.md`, missing `.geminiignore` in git repos, hardcoded MCP secrets, unpinned MCP packages, broken MCP paths, and dangling symlinks.

To apply only the safe, non-destructive fixes (clearing stale locks after creating a `.bak` copy and scaffolding missing starter files without overwriting existing ones):

```bash
npx gemini-cli-scanner doctor --apply
```

Doctor never modifies files that contain hardcoded secrets. It reports the server and field name so you can replace literals with `${ENV_VAR}` references and rotate the exposed credentials.

## Install as an agent skill

Install the scanner as a portable agent skill so your coding assistant can run audits on demand:

```bash
npx skills add pauldatta/gemini-cli-scanner@scan -g -y
```

Then ask your assistant to "scan my environment" or "audit my MCP setup".

## Install as a Gemini CLI extension

Install as a Gemini CLI extension to add `/scan` and `/scan-repos` slash commands:

```bash
gemini extensions install https://github.com/pauldatta/gemini-cli-scanner
```

Because v4.0 has zero runtime dependencies, `gemini extensions install` works out of the box with no `npm install` step.

## Configure optional AI skill suggestions

Offline deterministic skill suggestions run with zero credentials. To add the two-stage Gemini REST pipeline, set one of these environment variables:

```bash
# Option A: Gemini Developer API key (GEMINI_API_KEY or GOOGLE_API_KEY)
export GEMINI_API_KEY="your-key"

# Option B: Vertex AI via gcloud ADC
export GOOGLE_CLOUD_PROJECT="your-gcp-project"
# Optional: override region (default: global)
export GOOGLE_CLOUD_LOCATION="us-central1"
```

Pass `--model <model-id>` or set `GEMINI_MODEL` to override the default live model chain. See [Skill suggestions](/reference/skill-suggestions) for model fallback details.

## Output files

By default, output writes to `./scan-results/`:

- `gemini-env-manifest.json`: Privacy-collapsed JSON manifest safe for team aggregation.
- `gemini-env-report.md`: Local Markdown report with full details (`--format md` or `all`).
- `gemini-env-report.sarif`: SARIF 2.1.0 log for CI code scanning (`--format sarif` or `all`).
- `gemini-env-report.html`: Single-file offline HTML report with inline SVG charts and strict nonce CSP (`--format html` or `all`).

## Privacy and redaction

`lib/redact.js` scans for 24 credential patterns (Google `AIza`/`ya29`/`AQ.`, Anthropic `sk-ant-`, OpenAI `sk-proj-`/`sk-`, GitHub `gh[pousr]_`/`github_pat_`, AWS `AKIA`/`ASIA`, PEM private keys, JWTs, `Bearer`/`Basic` auth, credentialed URLs, Slack, HuggingFace, GitLab, npm, PyPI, Notion, Linear, Tavily, Perplexity) and matches sensitive key names case-insensitively by substring.

Privacy-by-default (`lib/privacy.js`) strips raw settings, markdown file contents, raw policy TOML files, Antigravity CLI import manifests, and raw prompts and tool chains across Gemini CLI, Antigravity Desktop/CLI/IDE, and Jetski before serializing `gemini-env-manifest.json`. It replaces OS home directories with `~` and anonymizes repository names to `repo-1`, `repo-2`, and so on. Pass `--include-prompts` only when you need uncollapsed local data.

The scanner reads configuration directories for the 17 supported AI coding tools plus any paths you explicitly pass to `--repos`. It never reads shell history, browser profiles, SSH keys, or arbitrary files outside those paths.

## Developer install

```bash
git clone https://github.com/pauldatta/gemini-cli-scanner.git
cd gemini-cli-scanner
npm test      # Runs the native node --test suite with zero npm install
make          # Launches the interactive TUI
```

See [CLI and TUI reference](/reference/cli-tui) for every flag and keyboard shortcut.
