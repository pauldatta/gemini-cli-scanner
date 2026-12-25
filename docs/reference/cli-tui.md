# CLI and TUI reference

`gemini-cli-scanner` ships with two cooperating entry points:

- `tui.js` (registered as the `gemini-cli-scanner` npm binary): Launches the interactive terminal UI when invoked with no arguments in a TTY, and automatically routes all CLI flags, subcommands, and non-TTY invocations to `scanner.js` or `lib/dashboard/server.js`.
- `scanner.js`: Headless scanner, diff engine, doctor, and CI gate runner.

## Usage

```bash
gemini-cli-scanner                                         # Interactive TUI (TTY) or headless scan (non-TTY)
gemini-cli-scanner [scan] [OPTIONS] [REPO_PATHS...]        # Headless scan
gemini-cli-scanner diff <baseline.json> [OPTIONS]          # Scan and compare against baseline manifest
gemini-cli-scanner doctor [--apply] [OPTIONS]              # Hygiene checks and safe auto-fixes
gemini-cli-scanner dashboard [OPTIONS]                     # Local Team Scanner Dashboard
```

## CLI options

### Core scanning

| Flag | Default | Description |
|:---|:---|:---|
| `-v`, `--version` | - | Print version from `package.json` and exit 0 |
| `-h`, `--help` | - | Print usage summary and exit 0 |
| `--gemini-dir PATH` | `<home-dir>/.gemini` | Path to Gemini CLI configuration directory (derived from `--home-dir` if omitted) |
| `--home-dir PATH` | `os.homedir()` | Home directory used by ecosystem scanners |
| `-o`, `--output`, `--output-dir PATH` | `./scan-results` | Directory for manifest and report outputs |
| `--repos PATH [PATH..]` | `[]` | Repository paths or parent directories (positional paths also work) |
| `--repo-depth N` | `3` | Max recursive git repo discovery depth (strict integer, 1-20) |
| `--chat-days N` | all history | Limit Gemini CLI and Antigravity conversation history to last N days (1-36500) |
| `--only LIST` | all | Comma-separated allowlist of scanners to run |
| `--exclude LIST` | none | Comma-separated scanners to skip |

Valid scanner names for `--only` and `--exclude`:
`gemini`, `conversations`, `claude`, `antigravity`, `jetski`, `agents`, `continue`, `windsurf`, `jetbrains`, `opencode`, `cursor`, `codex`, `copilot`, `cline`, `zed`, `aider`, `memory`, `admin`, `repos`.

### Output and diffing

| Flag | Default | Description |
|:---|:---|:---|
| `--format FMT` | `md` | Report format: `md`, `json`, `sarif`, `html`, or `all` |
| `--json-only` | `false` | Write `gemini-env-manifest.json` only (alias for `--format json`) |
| `--json` | `false` | Write privacy-collapsed JSON manifest directly to stdout (implies `--quiet`) |
| `-q`, `--quiet` | `false` | Suppress progress logs |
| `--diff PATH` | - | Compare current scan against a prior manifest JSON (`diffManifests`) |
| `--include-prompts` | `false` | Disable privacy collapse in `gemini-env-manifest.json` |

### CI gating and doctor

| Flag | Default | Description |
|:---|:---|:---|
| `--min-score N` | - | Fail with exit code `2` if maturity score is below N (0-100) |
| `--fail-on LEVEL` | - | Fail with exit code `2` when `critical` or `warning` findings exist (`warning` fails on critical or warning) |
| `--fix` | `false` | Run environment doctor checks (same as `doctor` subcommand; dry-run by default) |
| `--apply` | `false` | With `doctor` or `--fix`, apply safe non-destructive fixes (`.bak` backups for cleared locks, never overwrites existing files) |

### AI suggestions and updates

| Flag | Default | Description |
|:---|:---|:---|
| `--skip-suggestions` | `false` | Skip the skill suggestion step completely |
| `--model ID` | default chain | Override the primary Gemini model ID for AI skill suggestions |
| `--skip-update-check` | `false` | Skip the remote release version check |

### Dashboard subcommand options

| Flag | Default | Description |
|:---|:---|:---|
| `--source PATH` | auto-discover | Folder containing team manifest JSON files |
| `--port N` | `3847` | HTTP port (`0` for ephemeral port) |
| `--host ADDR` | `127.0.0.1` | Bind address |
| `--no-open` | `false` | Skip automatic browser launch |

## Exit codes

| Exit code | Meaning |
|:---|:---|
| `0` | Scan, doctor, help, or version succeeded and any configured CI gates passed |
| `1` | Invalid CLI flag or value, missing `--diff` file, or runtime error |
| `2` | CI gate failed (`--min-score` or `--fail-on` threshold violated) |

## Environment variables

| Variable | Purpose |
|:---|:---|
| `GEMINI_API_KEY` | Primary Gemini Developer API key (sent via `x-goog-api-key` header, never in URLs) |
| `GOOGLE_API_KEY` | Secondary Gemini Developer API key fallback |
| `GOOGLE_CLOUD_PROJECT` | GCP project ID for Vertex AI ADC authentication |
| `GOOGLE_CLOUD_LOCATION` | Vertex AI location (default: `global`) |
| `GOOGLE_GENAI_USE_VERTEXAI` | Set to `true` or `1` to prefer Vertex AI when both API key and GCP project are set |
| `GEMINI_MODEL` | Default model ID override for AI skill suggestions |
| `CI` | Disables automatic browser opening in `dashboard` mode |

## Interactive TUI guide

Running `npx gemini-cli-scanner` (or `node tui.js`) in an interactive terminal enters the alternate screen buffer and opens the main menu. Terminal state and cursor visibility restore cleanly on exit, `SIGINT`, and `SIGTERM`.

![gemini-cli-scanner interactive TUI main menu](/images/tui-main-menu.png)

### Main menu items

1. **Quick Scan (`1`):** Prompts for optional repo paths (supports comma/space separation and quoted paths with spaces) and chat lookback days (`b` returns to menu). Runs a fast scan without skill suggestions (no API key needed).
2. **Full Scan (`2`):** Prompts for masked credentials if none are active, then runs the scan with hybrid offline and Gemini REST skill suggestions.
3. **View Report (`3`):** Opens `./scan-results/gemini-env-report.md` in the ANSI-aware wrapped pager.
4. **Maturity Dashboard (`4`):** Renders the 0-100 6-dimension breakdown (or legacy v3 `/67` breakdown with normalization note), Top Score-Lift Actions, Security and MCP Hygiene panel, activity stats, and categorized recommendations.
5. **Team Dashboard (`5`):** Prompts for a manifests folder (or auto-discovers) and runs the local loopback server until you press `Esc` or `q`.
6. **Auth Settings (`6`):** Switches between detected `GEMINI_API_KEY`, `GOOGLE_API_KEY`, and `GOOGLE_CLOUD_PROJECT` values for the session. Manual API key input masks characters with `*` and never prints the raw key into terminal scrollback.

### TUI keyboard shortcuts

| View | Key | Action |
|:---|:---|:---|
| Main menu and Auth | `Up`/`Down` or `j`/`k` | Move selection |
| Main menu | `1`-`6`, `Enter`, `q` | Activate item or quit |
| Report and Maturity viewer | `Up`/`Down`, `j`/`k` | Scroll one line |
| Report and Maturity viewer | `PgUp`/`PgDn`, `b`/`f`, `Space` | Scroll one page |
| Report and Maturity viewer | `Home`/`End`, `g`/`G` | Jump to top or bottom |
| Report and Maturity viewer | `/` | Search text (`Enter` runs, `n`/`N` jumps next/previous match, `Esc` clears) |
| View Report | `t` | Open Table of Contents section-jump overlay |
| Maturity Dashboard | `a`, `c`, `w` | Filter recommendations: all (`a`), critical only (`c`), warning and critical (`w`) |
| Any sub-view | `Esc` or `q` | Return to main menu |

The pager reflows ANSI-colored lines automatically when you resize the terminal window and shows persistent status banners if a scan artifact is missing or malformed.
