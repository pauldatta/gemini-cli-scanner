---
layout: home

hero:
  name: gemini-cli-scanner
  text: AI coding environment auditor
  tagline: Zero-dependency security, MCP hygiene, maturity scoring, and team governance across 17 AI coding tools.
  actions:
    - theme: brand
      text: Quick start
      link: /guide/quick-start
    - theme: alt
      text: What changed in v4.0
      link: /guide/v4-enhancements
    - theme: alt
      text: Team dashboard
      link: /guide/dashboard
    - theme: alt
      text: GitHub
      link: https://github.com/pauldatta/gemini-cli-scanner

features:
  - title: 17-tool ecosystem coverage
    details: Audits Gemini CLI, Claude Code, Antigravity (Desktop, CLI, IDE), Jetski, Agents Hub, Cursor, Codex CLI, GitHub Copilot, Cline/Roo, Continue, Windsurf, JetBrains AI/Junie, OpenCode, Zed, and Aider with zero npm dependencies.
  - title: Security and MCP hygiene
    details: Checks MCP configs, instruction files, and SKILL.md files before redaction for 24 secret patterns, unpinned npx or uvx packages, broken local paths, dangling symlinks, and duplicate server definitions.
  - title: 0-100 governance rubric
    details: Scores environments across 6 transparent dimensions (Security and Policy, MCP Governance, Context and Memory, Skills and Workflows, Cross-Tool Hygiene, Operational Readiness) and caps tiers at Intermediate when critical findings stay open.
  - title: Instruction audit and skill linter
    details: Measures startup token tax, finds dead file and @include references, catches cross-tool rule drift and conflicting package-manager directives, and lints SKILL.md frontmatter across every scanned tool.
  - title: Multi-format reports and CI gates
    details: Exports privacy-collapsed JSON, Markdown, SARIF 2.1.0 for GitHub Code Scanning, and standalone strict-CSP HTML reports. Supports baseline diffs, dry-run doctor fixes, and --min-score or --fail-on CI gates.
  - title: Hardened local team dashboard
    details: Aggregates engineer manifests on 127.0.0.1 with nonce CSP, trend charts, security rollups, Engineer x Tool and Gap matrices, toolkit assembly, and one-click CSV, JSON, and Markdown exports.
---

## Install and run

Launch the interactive TUI or run headless directly with `npx`:

```bash
npx gemini-cli-scanner
npx gemini-cli-scanner --skip-suggestions --format all
```

Install as an agent skill for on-demand audits:

```bash
npx skills add pauldatta/gemini-cli-scanner@scan -g -y
```

Install as a Gemini CLI extension for `/scan` and `/scan-repos` commands:

```bash
gemini extensions install https://github.com/pauldatta/gemini-cli-scanner
```

<video id="promo-video" controls autoplay loop muted playsinline style="width: 100%; border-radius: 12px; margin-top: 1.5rem; border: 1px solid var(--vp-c-border);"></video>

<script setup>
import { withBase } from 'vitepress'
import { onMounted } from 'vue'

onMounted(() => {
  const v = document.getElementById('promo-video')
  if (v) v.src = withBase('/promo.mp4')
})
</script>
