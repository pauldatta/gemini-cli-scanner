# Skill suggestions

`lib/suggest.js` combines an offline deterministic suggestion engine with an optional two-stage Gemini REST pipeline. It runs with zero external SDK dependencies using `lib/gemini-client.js` (Node 18+ `fetch`).

## Pipeline overview

![Skill Suggestion Pipeline](/images/skill-pipeline.png)

## Stage 0: offline deterministic suggestions

Even with no API key or GCP project configured, `generateDeterministicSuggestions()` inspects your scan manifest and produces ready-to-install `SKILL.md` candidates whenever it finds strong local signals:

1. **Unported cross-tool skills.** Detects documented skills installed in Claude Code, Antigravity (Desktop, CLI, IDE), Cursor, Codex CLI, OpenCode, Continue, or Windsurf that are missing from `~/.gemini/skills/`.
2. **Recurring shell command verbs.** When `conversations.command_verbs` (executable names only, never arguments) shows 5 or more invocations of supported workflows (`kubectl`, `terraform`, `gcloud`, `docker`, `pytest`, `gh`), it emits a focused starter skill.
3. **Recurring MCP tool clusters.** When tools from the same MCP server (`mcp_<server>_*`) are called 5 or more times across Gemini CLI and Antigravity sessions, it builds a scoped MCP workflow skill with least-privilege guidance.
4. **Repository stack gaps.** Maps detected repository stacks (`terraform`, `kubernetes`, `docker`, `python`) to procedural templates when no matching Gemini skill exists.

Every deterministic template is self-linted via `lintSkillMarkdown()` before output. Pass `--skip-suggestions` to disable both offline and AI suggestions.

## Evidence gating for AI calls

When credentials are configured, the scanner merges usage data across Gemini CLI and all three Antigravity flavors (`antigravity`, `antigravity_cli`, `antigravity_ide`) and evaluates an evidence gate before calling the Gemini API:

| Gate | Threshold | If not met |
|:---|:---|:---|
| Prompt count | At least 10 total prompts | Skip API calls, return deterministic suggestions plus weak emerging patterns |
| Pattern repetition | At least 3 occurrences of a prompt cluster or sliding tool-chain fingerprint | Skip API calls, report as Emerging Patterns only |
| Scope or frequency | At least 2 distinct projects, OR at least 6 occurrences in a single monorepo | Skip API calls, report as Emerging Patterns only |

The single-project high-frequency override (`>= 6` occurrences) lets monorepo developers qualify for AI suggestions without needing multiple repositories.

## Pre-clustering algorithms

Raw conversation history is never sent to the model. Instead, `lib/suggest.js` summarizes locally:

- **Prompt clustering (`aggregatePromptPatterns`).** Lowercases text, removes conversational stopwords (`please`, `can`, `you`, `help`, `the`, etc.) and pure numbers, takes the first 4 domain tokens as a fingerprint, groups matching prompts, and keeps the top 15 clusters (count at least 2) with up to 3 truncated examples each.
- **Behavioral tool chains (`aggregateToolChains`).** Collapses consecutive duplicate tool calls (so repeated `read_file` calls do not mask real transitions), extracts deduplicated sliding 3-tool windows (up to 12 windows per session, capturing mid-session workflows rather than only the first 3 tools), and keeps the top 10 chain fingerprints.

## Two-stage Gemini REST pipeline

`lib/gemini-client.js` calls the Gemini Developer API or Vertex AI directly via Node 18+ `fetch`, using `responseMimeType: 'application/json'` and explicit `responseSchema` definitions:

| Stage | Purpose | Model fallback chain |
|:---|:---|:---|
| Stage 1: Identify | Extracts 3-5 skill candidates from clusters, chains, topics, and repo configs | `gemini-3.5-flash-lite` -> `gemini-3.1-flash-lite` -> `gemini-3-flash-preview` |
| Stage 2: Write | Generates complete `SKILL.md` content for each candidate (bounded concurrency of 3) | `gemini-3.1-pro-preview` -> `gemini-3-flash-preview` |

Retired preview IDs from v3 (`gemini-3.1-flash-lite-preview` and `gemini-3-pro-preview`) were removed in v4.0.

### Reliability and error handling

- **Model override.** Pass `--model <id>` or set `GEMINI_MODEL=<id>` to prepend a custom model to both chains.
- **Structured parsing immune to embedded fences.** `extractJSON()` tries direct `JSON.parse`, then runs a balanced brace/bracket scanner that respects JSON string escapes, so embedded triple-backtick markdown fences inside `skill_template` never truncate the response.
- **Thinking-part filtering.** `extractTextFromResponse()` ignores internal `thought: true` parts so JSON payloads stay clean on thinking models.
- **Fail-fast auth and backoff.** HTTP `401` and `403` errors abort immediately without burning fallback retries. Transient `429` and `503` responses retry with exponential backoff and per-request timeouts (`AbortSignal.timeout`).
- **Graceful fallback.** If Stage 2 fails for a candidate, `buildFallbackSkill()` emits a structured procedural template with Gotchas and Validation sections and logs the failure reason rather than swallowing it silently.

## Authentication options

```bash
# Option A: Gemini Developer API (sent in x-goog-api-key header, never in URL query params)
export GEMINI_API_KEY="your-key"
# (GOOGLE_API_KEY is also accepted)

# Option B: Vertex AI via gcloud ADC or GCE metadata server
export GOOGLE_CLOUD_PROJECT="your-gcp-project"
export GOOGLE_CLOUD_LOCATION="global"     # optional; defaults to global
# Set GOOGLE_GENAI_USE_VERTEXAI=true to prefer Vertex AI when both project and API key exist
```

## Self-linting and quality standards

Every deterministic and AI-generated `SKILL.md` is validated by `lintSkillMarkdown()` against [agentskills.io](https://agentskills.io/skill-creation/best-practices) rules:

- Valid `---` YAML frontmatter with kebab-case `name` matching the candidate slug
- Trigger-oriented `description` of at least 20 characters
- Required `## Gotchas` and `## Validation` sections
- Under 500 lines to keep context loading focused
- Zero secret-like literals in the generated template
