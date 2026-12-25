# Team dashboard

The Team Scanner Dashboard is a zero-dependency local web application that aggregates `gemini-env-manifest.json` files across your engineering team. It tracks maturity trends, highlights security and MCP hygiene gaps, maps tool adoption, and assembles team toolkit specs.

## Launching the dashboard

```bash
# Auto-discover manifests in ./, ./scan-results/, ./reports/, or ~/scan-results/
npx gemini-cli-scanner dashboard

# Point at a specific directory of team manifests
npx gemini-cli-scanner dashboard --source ~/team-reports/

# Custom port, explicit bind address, or headless launch without browser auto-open
npx gemini-cli-scanner dashboard --source ~/team-reports/ --port 4000 --no-open
```

You can also start the dashboard from item `[5] Team Dashboard` in the interactive TUI.

### Dashboard CLI options

| Option | Default | Purpose |
|:---|:---|:---|
| `--source PATH` | auto-discover | Folder containing engineer manifest `.json` files |
| `--port N` | `3847` | HTTP listen port (`0` selects an ephemeral port) |
| `--host ADDR` | `127.0.0.1` | Bind address (loopback by default) |
| `--no-open` | `false` | Do not open a browser automatically (also enabled when `CI` is set) |

## Manifest naming and sync behavior

The aggregator derives each reporter's label from the filename by stripping trailing dates and timestamps:

- `alice-2026-06-15.json` becomes reporter `alice`
- `bob_20260615.json` becomes reporter `bob`
- `carol-2026-06-15T10-30-00Z.json` becomes reporter `carol`
- `dave.json` becomes reporter `dave`

On startup and whenever you click **Sync** (or press `r`), the server scans `--source`, validates each `.json` file as a scanner manifest, deduplicates by SHA-256 content hash, extracts a compact 2-4 KB summary, and atomically writes `team-state.json` via a temporary file and rename (`0600` permissions).

### Mixed v3 and v4 compatibility

The aggregator handles both legacy v3 manifests (`/67` score, singular `warning`, `_raw_settings`) and v4 manifests (`/100` 6-dimension score, plural `warnings`, `settings.security_flags`, `mcp_inventory`, `security_findings`). Scores normalize cleanly to percentages, and privacy-mode `chain_patterns` populate Tool Chain Patterns when raw `tool_chains` are stripped.

## Dashboard sections

- **Overview KPIs.** Shows active reporter coverage, team average maturity percentage, critical/warning/info finding totals, and a dynamic Top Risk card that reflects the highest active risk rather than a hardcoded label.
- **Team Maturity Trend.** Plots chronological average maturity percentage and critical finding counts across scan dates as an inline SVG chart.
- **Maturity Distribution and Policy Compliance.** Visualizes tier distribution (`Expert`, `Advanced`, `Intermediate`, `Getting Started`) and policy controls (policy files present, destructive `rm` deny rules, YOLO safeguards, mode coverage).
- **Security and MCP Hygiene.** Summarizes hardcoded MCP secret hits, unpinned packages, broken MCP paths, ungoverned MCP servers, lifecycle hooks adoption, memory tier adoption, and a Top Recurring Advisory and Security Findings table ranked by affected engineers.
- **AI Tool Ecosystem and Adoption Matrix.** Includes three tabbed views across all 17 tracked tools:
  - **CLI Detection:** Per-tool adoption bars with clickable reporter flyouts.
  - **Engineer x Tool Matrix:** Grid showing which tools each engineer runs.
  - **Standardization Gap Matrix:** Shows which engineers are missing baseline skills or MCP servers.
- **Engineering Toolkit Candidates.** Interactive threshold sliders control minimum adoption percentages for shared skills and MCP servers. Select candidates and click **Assemble** (`POST /api/assemble`) to generate a toolkit specification, then copy or download it directly.
- **Tool Chain Patterns.** Aggregates behavioral 3-tool sequences repeated across engineers (from `tool_chains` or privacy-mode `chain_patterns`) to flag automation candidates.
- **Reporter Scorecards.** Searchable, sortable, and filterable table (filter by tier, tool, policy gap, or stale scans honoring `state.config.stale_scan_days`). Expand any row to see per-reporter score history sparklines, installed tools, skills, MCP servers, and security posture.

## Exports and keyboard shortcuts

The header provides one-click exports for the current team snapshot:

- **CSV export** (spreadsheet formula-injection safe)
- **JSON export** (full aggregated dashboard payload)
- **Markdown report export** (summary ready for team updates or docs)

Theme switching toggles between Light and Dark modes (`prefers-color-scheme` default, persisted in `localStorage`).

| Key | Action |
|:---|:---|
| `/` | Focus the Reporter Scorecards search input |
| `r` | Trigger a live manifest sync (`POST /api/sync`) |
| `Esc` | Close the slide-out reporter detail flyout |

## Security model

The dashboard server (`lib/dashboard/server.js`) and UI (`lib/dashboard/dashboard.html`) enforce strict local web security:

- **Loopback binding by default.** Binds strictly to `127.0.0.1` unless `--host` is passed explicitly.
- **No wildcard CORS and strict HTTP methods.** Allows only `GET` and `POST`, rejects other methods with `405`, and sends zero `Access-Control-Allow-Origin: *` headers.
- **DNS-rebinding and CSRF protection.** Validates `Host` against `127.0.0.1`, `localhost`, `[::1]`, the explicit bind host, and `*.googlers.com` (for Corp SSO proxies). Validates `Origin` and `Sec-Fetch-Site` on every `POST` route (`/api/sync`, `/api/assemble`).
- **Per-request nonce CSP and zero CDNs.** Every HTML response generates a fresh 128-bit cryptographic nonce (`default-src 'none'; script-src 'nonce-...'; style-src 'nonce-...'; frame-ancestors 'none'`) along with `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, and `Cache-Control: no-store`. Uses local system UI and monospace font stacks with zero external font or script requests.
- **XSS-free rendering.** `dashboard.html` builds every DOM node with `document.createElement`, `document.createElementNS`, `textContent`, and `addEventListener`. It has zero `innerHTML` calls, zero inline `onclick` handlers, and zero inline `style="..."` attributes. SSR data injection escapes `<`, `>`, `&`, `\u2028`, and `\u2029` using a function replacer so `</script>` and `$&` sequences cannot break out.
- **Hardened `/api/manifest/:file`.** Rejects invalid URI encoding (`400`), non-`.json` names, dotfiles, path separators, `..`, and `team-state.json`. Verifies `fs.realpathSync` stays inside the resolved source directory with a trailing separator boundary (blocking symlink escapes), caps file size at 20 MB, and confirms the parsed JSON is a valid scanner manifest (`403` otherwise).
- **Prototype-pollution and DoS guards.** All dynamic maps (reporters, skills, MCP servers, chains, tools) use `Object.create(null)` or `Map`, so manifests named `constructor.json` or `__proto__.json` cannot corrupt object prototypes. `POST /api/assemble` enforces a 1 MB body limit (`413`), and browser opening uses `execFile` rather than a shell.

If you expose the dashboard beyond localhost, place it behind an authenticating reverse proxy (such as IAP or Corp SSO) with TLS termination.
