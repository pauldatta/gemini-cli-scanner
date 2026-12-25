/** Privacy-by-default manifest sanitization — zero external deps */
'use strict';
const os = require('node:os');
const path = require('node:path');
const { redact, redactDict } = require('./redact');

/**
 * Replace user home directory and OS username path segments with `~`.
 * Works across macOS, Linux, Corp Linux (/usr/local/google/home/<u/>), and Windows.
 */
function sanitizePath(p, homeDir) {
  if (typeof p !== 'string' || !p) return p;
  let out = p;
  const home = (homeDir || os.homedir() || '').replace(/[/\\]+$/, '');

  if (home && home.length > 1) {
    // Exact homeDir prefix (case-insensitive on Windows paths)
    const escaped = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prefixRe = new RegExp(`^${escaped}(?=[/\\\\]|$)`);
    out = out.replace(prefixRe, '~');
    // Also scrub homeDir embedded inside detail strings (e.g. "File /Users/alice/foo")
    const embeddedRe = new RegExp(escaped + '(?=[/\\\\\\s"\'`,;:)\\]]|$)', 'g');
    out = out.replace(embeddedRe, '~');
  }

  // Fallback scrub for standard OS user-home prefixes (even from another host)
  out = out
    .replace(/\/usr\/local\/google\/home\/[^/\s"'`]+(?=[/\s"'`,;:)\\]|$)/g, '~')
    .replace(/\/Users\/[^/\s"'`]+(?=[/\s"'`,;:)\\]|$)/g, '~')
    .replace(/\/home\/[^/\s"'`]+(?=[/\s"'`,;:)\\]|$)/g, '~')
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+(?=[\\\s"'`,;:)]|$)/g, '~');

  return out;
}

/**
 * Deep-clone plain manifest data safely (converts Sets to Arrays, guards TRUE cycles).
 * Tracks only active ancestor stack so non-circular shared object references
 * (e.g. advisory.by_category[cat][i] === advisory.recommendations[j]) are cloned intact.
 */
function safeClone(val, ancestors = new WeakSet()) {
  if (val === null || typeof val !== 'object') return val;
  if (ancestors.has(val)) return undefined;
  ancestors.add(val);
  try {
    if (val instanceof Set) return [...val].map(v => safeClone(v, ancestors));
    if (val instanceof Date) return val.toISOString();
    if (Array.isArray(val)) return val.map(v => safeClone(v, ancestors));
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (typeof v === 'function' || v === undefined) continue;
      out[k] = safeClone(v, ancestors);
    }
    return out;
  } finally {
    ancestors.delete(val);
  }
}

/** Replace real repo names/paths in strings with anonymized repo labels. */
function anonymizeRepoRefs(text, repoMappings, homeDir) {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
  // Sort longest paths/names first so full paths match before basenames
  for (const { raw, alias } of repoMappings) {
    if (!raw || raw.length < 2) continue;
    out = out.split(raw).join(alias);
  }
  return redact(sanitizePath(out, homeDir));
}

/**
 * Strip sensitive user data, raw file contents, credentials, and identifying paths
 * from a scan manifest for safe serialization and sharing.
 *
 * Pure function — does NOT mutate the input manifest.
 */
function collapseForPrivacy(manifest, opts = {}) {
  const o = safeClone(manifest || {});
  const homeDir = opts.homeDir || o.home_dir || os.homedir();

  // 1. Build repo & private-project anonymization maps BEFORE stripping names/paths
  const repoNameMap = new Map(); // real name/hash -> repo-N or project-N
  const repoMappings = [];       // { raw, alias } sorted by length desc
  const addMapping = (raw, alias) => {
    if (!raw || typeof raw !== 'string' || raw.length < 2) return;
    if (!repoNameMap.has(raw)) repoNameMap.set(raw, alias);
    repoMappings.push({ raw, alias });
  };

  if (Array.isArray(o.repos) && o.repos.length) {
    o.repos.forEach((r, i) => {
      const alias = `repo-${i + 1}`;
      if (r?.name) addMapping(r.name, alias);
      if (r?.path) {
        addMapping(r.path, alias);
        const san = sanitizePath(r.path, homeDir);
        if (san !== r.path) addMapping(san, alias);
      }
    });
  }

  // Include private_projects (project_hash & project_name) and project_gemini_mds names
  let projIdx = 1;
  if (Array.isArray(o.memory_tiers?.private_projects)) {
    for (const p of o.memory_tiers.private_projects) {
      const existing = (p?.project_name && repoNameMap.get(p.project_name)) ||
        (p?.project_hash && repoNameMap.get(p.project_hash));
      const alias = existing || `project-${projIdx++}`;
      if (p?.project_name) addMapping(p.project_name, alias);
      if (p?.project_hash) addMapping(p.project_hash, alias);
    }
  }
  if (Array.isArray(o.project_gemini_mds)) {
    for (const p of o.project_gemini_mds) {
      if (!p?.project) continue;
      const alias = repoNameMap.get(p.project) || `project-${projIdx++}`;
      addMapping(p.project, alias);
      if (p.path) {
        addMapping(p.path, `${alias}/GEMINI.md`);
        const san = sanitizePath(p.path, homeDir);
        if (san !== p.path) addMapping(san, `${alias}/GEMINI.md`);
      }
    }
  }
  repoMappings.sort((a, b) => b.raw.length - a.raw.length);

  // 2. Strip legacy/raw unredacted settings dumps unconditionally
  delete o._raw_settings;
  if (o.settings && typeof o.settings === 'object') {
    delete o.settings._raw;
    if (o.settings.mcp_servers) {
      o.settings.mcp_servers = redactDict(o.settings.mcp_servers);
    }
  }

  // 3. Sanitize top-level paths
  if (o.gemini_dir) o.gemini_dir = sanitizePath(o.gemini_dir, homeDir);
  if (o.home_dir) o.home_dir = '~';

  // 4. Conversations — collapse prompts, topics, projects, raw tool_chains to counts
  if (o.conversations && typeof o.conversations === 'object') {
    const c = o.conversations;
    c.user_prompt_count = c.user_prompt_count || (c.user_prompts || []).length;
    delete c.user_prompts;
    c.topic_count = Object.keys(c.thought_topics_top_15 || {}).length;
    delete c.thought_topics_top_15;
    c.project_count = Object.keys(c.projects || {}).length;
    delete c.projects;
    delete c.tool_chains;
    // chain_patterns, tool_usage_top_20, models_used, total_tokens, command_verbs — safe
  }

  // 5. ALL Antigravity flavors + Jetski — collapse prompts, tool_chains, and import_manifest
  for (const flavorKey of ['antigravity', 'antigravity_cli', 'antigravity_ide', 'jetski']) {
    const ag = o[flavorKey];
    if (!ag || typeof ag !== 'object') continue;
    if (ag.brain_intelligence && typeof ag.brain_intelligence === 'object') {
      const b = ag.brain_intelligence;
      b.user_prompt_count = b.user_prompt_count || (b.user_prompts || []).length;
      delete b.user_prompts;
      delete b.tool_chains;
    }
    if (ag.import_manifest !== undefined) {
      const imports = ag.import_manifest?.imports;
      if (Array.isArray(imports)) ag.import_count = imports.length;
      delete ag.import_manifest;
    }
  }

  // 6. Strip raw markdown content & raw policy TOML files; redact headings
  if (o.global_gemini_md && typeof o.global_gemini_md === 'object') {
    delete o.global_gemini_md.content;
    if (Array.isArray(o.global_gemini_md.sections)) {
      o.global_gemini_md.sections = o.global_gemini_md.sections.map(s => anonymizeRepoRefs(s, repoMappings, homeDir));
    }
  }
  if (o.policies && typeof o.policies === 'object') {
    if (o.policies.files) {
      o.policies.file_count = Object.keys(o.policies.files).length;
      delete o.policies.files;
    }
    if (Array.isArray(o.policies.parsed_rules)) {
      o.policies.parsed_rules = redactDict(o.policies.parsed_rules);
    }
  }

  // 7. Memory tiers — strip raw content and anonymize private project identifiers
  if (o.memory_tiers && typeof o.memory_tiers === 'object') {
    if (o.memory_tiers.global && typeof o.memory_tiers.global === 'object') {
      delete o.memory_tiers.global.content;
    }
    if (Array.isArray(o.memory_tiers.private_projects)) {
      o.memory_tiers.private_projects = o.memory_tiers.private_projects.map((p, i) => {
        const memMd = p.memory_md ? {
          found: !!p.memory_md.found,
          ...(p.memory_md.word_count !== undefined ? { word_count: p.memory_md.word_count } : {}),
          ...(p.memory_md.bullet_count !== undefined ? { bullet_count: p.memory_md.bullet_count } : {}),
        } : { found: false };
        return {
          project_hash: `project-${i + 1}`,
          memory_md: memMd,
          sibling_file_count: Array.isArray(p.sibling_files) ? p.sibling_files.length : (p.sibling_file_count || 0),
          total_files: p.total_files || 0,
        };
      });
    }
  }

  // 8. Project GEMINI.md files — anonymize project names and paths
  if (Array.isArray(o.project_gemini_mds)) {
    o.project_gemini_mds = o.project_gemini_mds.map((p, i) => ({
      project: repoNameMap.get(p.project) || `project-${i + 1}`,
      word_count: p.word_count || 0,
      section_count: Array.isArray(p.sections) ? p.sections.length : (p.section_count || 0),
    }));
  }

  // 9. Sanitize absolute paths in agents, claude, opencode, skill_extraction, windsurf, cursor, codex, etc.
  if (Array.isArray(o.agents)) {
    o.agents = o.agents.map(a => {
      const next = { ...a };
      if (next.path) next.path = sanitizePath(next.path, homeDir);
      return next;
    });
  }

  if (o.claude && typeof o.claude === 'object') {
    if (Array.isArray(o.claude.claude_mds)) {
      o.claude.claude_mds = o.claude.claude_mds.map((c, i) => ({
        path: sanitizePath(c.path, homeDir).replace(/\/projects\/[^/]+/, `/projects/project-${i + 1}`),
        word_count: c.word_count || 0,
        sections: c.sections || [],
      }));
    }
    if (o.claude.mcp_servers && typeof o.claude.mcp_servers === 'object' && !Array.isArray(o.claude.mcp_servers)) {
      o.claude.mcp_servers = redactDict(o.claude.mcp_servers);
    }
  }

  if (o.opencode && typeof o.opencode === 'object' && o.opencode.config_dir) {
    o.opencode.config_dir = sanitizePath(o.opencode.config_dir, homeDir);
  }

  if (o.skill_extraction && typeof o.skill_extraction === 'object') {
    if (o.skill_extraction.inbox) {
      if (Array.isArray(o.skill_extraction.inbox.skills)) {
        o.skill_extraction.inbox.skills = o.skill_extraction.inbox.skills.map(s => ({
          name: s.name,
          ...(s.path ? { path: anonymizeRepoRefs(s.path, repoMappings, homeDir) } : {}),
        }));
      }
      if (Array.isArray(o.skill_extraction.inbox.patches)) {
        o.skill_extraction.inbox.patches = o.skill_extraction.inbox.patches.map(p => ({
          target: p.target,
          ...(p.path ? { path: anonymizeRepoRefs(p.path, repoMappings, homeDir) } : {}),
        }));
      }
    }
    if (Array.isArray(o.skill_extraction.stale_lock_paths)) {
      o.skill_extraction.stale_lock_paths = o.skill_extraction.stale_lock_paths.map(p => anonymizeRepoRefs(p, repoMappings, homeDir));
    }
  }

  // 10. Repos — anonymize names & paths, keep capability flags + stack
  if (Array.isArray(o.repos) && o.repos.length) {
    o.repo_count = o.repos.length;
    o.repos = o.repos.map((r, i) => ({
      name: `repo-${i + 1}`,
      has_gemini_md: !!r.gemini_md,
      has_claude_md: !!r.claude_md,
      has_agents_md: !!r.agents_md,
      has_gemini_config: !!r.gemini_config,
      has_claude_config: !!r.claude_config,
      has_cursor_config: !!r.cursor_config,
      has_copilot_config: !!r.copilot_config,
      has_cline_config: !!r.cline_config,
      has_windsurf_config: !!r.windsurf_config,
      has_junie_config: !!r.junie_config,
      has_mcp_json: !!r.mcp_json,
      has_geminiignore: !!r._has_geminiignore,
      ...(Array.isArray(r.stack) && r.stack.length ? { stack: r.stack } : {}),
    }));
  }

  // 11. Instruction files — anonymize repo names & sanitize paths/sections (keep metrics/secret_hits types)
  if (Array.isArray(o.instruction_files)) {
    o.instruction_files = o.instruction_files.map(f => {
      const next = { ...f };
      if (next.repo) next.repo = repoNameMap.get(next.repo) || anonymizeRepoRefs(next.repo, repoMappings, homeDir);
      if (next.rel_path) {
        next.rel_path = anonymizeRepoRefs(next.rel_path, repoMappings, homeDir);
      }
      if (Array.isArray(next.sections)) {
        next.sections = next.sections.map(s => anonymizeRepoRefs(s, repoMappings, homeDir));
      }
      if (Array.isArray(next.broken_refs)) {
        next.broken_refs = next.broken_refs.map(r => anonymizeRepoRefs(r, repoMappings, homeDir));
      }
      return next;
    });
  }

  // 12. Sanitized MCP inventory — anonymize repo scope, sanitize paths, redact args
  if (Array.isArray(o.mcp_inventory)) {
    o.mcp_inventory = o.mcp_inventory.map(item => {
      const next = { ...item };
      if (next.repo) next.repo = repoNameMap.get(next.repo) || anonymizeRepoRefs(next.repo, repoMappings, homeDir);
      if (next.command) next.command = anonymizeRepoRefs(next.command, repoMappings, homeDir);
      if (next.args_summary) next.args_summary = anonymizeRepoRefs(next.args_summary, repoMappings, homeDir);
      if (next.broken_path) next.broken_path = anonymizeRepoRefs(next.broken_path, repoMappings, homeDir);
      return next;
    });
  }

  // 13. Security findings — preserve metadata/remediation, scrub titles/paths/repos/secrets
  if (Array.isArray(o.security_findings)) {
    o.security_findings = o.security_findings.map(f => {
      const next = { ...f };
      if (next.title) next.title = anonymizeRepoRefs(next.title, repoMappings, homeDir);
      if (next.target_path) next.target_path = anonymizeRepoRefs(next.target_path, repoMappings, homeDir);
      if (next.source) next.source = anonymizeRepoRefs(next.source, repoMappings, homeDir);
      if (next.detail) next.detail = anonymizeRepoRefs(next.detail, repoMappings, homeDir);
      if (next.remediation) next.remediation = anonymizeRepoRefs(next.remediation, repoMappings, homeDir);
      return next;
    });
  }

  // 14. Advisory recommendations & by_category — sanitize titles/paths/repos/secrets and rebuild by_category
  if (o.advisory && typeof o.advisory === 'object') {
    const sanitizeRec = (r) => {
      if (!r || typeof r !== 'object') return r;
      const next = { ...r };
      if (next.title) next.title = anonymizeRepoRefs(next.title, repoMappings, homeDir);
      if (next.target_path) next.target_path = anonymizeRepoRefs(next.target_path, repoMappings, homeDir);
      if (next.detail) next.detail = anonymizeRepoRefs(next.detail, repoMappings, homeDir);
      if (next.remediation) next.remediation = anonymizeRepoRefs(next.remediation, repoMappings, homeDir);
      return next;
    };
    if (Array.isArray(o.advisory.recommendations)) {
      o.advisory.recommendations = o.advisory.recommendations.map(sanitizeRec);
      if (o.advisory.by_category && typeof o.advisory.by_category === 'object') {
        const rebuilt = {};
        for (const r of o.advisory.recommendations) {
          const cat = r?.category || 'general';
          if (!rebuilt[cat]) rebuilt[cat] = [];
          rebuilt[cat].push(r);
        }
        o.advisory.by_category = rebuilt;
      }
    } else if (o.advisory.by_category && typeof o.advisory.by_category === 'object') {
      for (const [cat, list] of Object.entries(o.advisory.by_category)) {
        if (Array.isArray(list)) o.advisory.by_category[cat] = list.map(sanitizeRec);
      }
    }
  }

  if (Array.isArray(o.sophistication_score?.top_lift_actions)) {
    o.sophistication_score.top_lift_actions = o.sophistication_score.top_lift_actions.map(a => {
      if (!a || typeof a !== 'object') return a;
      const next = { ...a };
      if (next.title) next.title = anonymizeRepoRefs(next.title, repoMappings, homeDir);
      return next;
    });
  }

  // 15. Doctor checks — sanitize paths
  if (o.doctor && Array.isArray(o.doctor.checks)) {
    o.doctor.checks = o.doctor.checks.map(c => {
      const next = { ...c };
      if (next.title) next.title = anonymizeRepoRefs(next.title, repoMappings, homeDir);
      if (next.target_path) next.target_path = anonymizeRepoRefs(next.target_path, repoMappings, homeDir);
      if (next.backup_path) next.backup_path = anonymizeRepoRefs(next.backup_path, repoMappings, homeDir);
      if (next.detail) next.detail = anonymizeRepoRefs(next.detail, repoMappings, homeDir);
      if (next.action) next.action = anonymizeRepoRefs(next.action, repoMappings, homeDir);
      return next;
    });
  }

  // 16. Sanitize paths & redact descriptions across all skill lists
  const sanitizeSkillsArr = (arr) => {
    if (!Array.isArray(arr)) return arr;
    return arr.map(s => {
      if (!s || typeof s !== 'object') return s;
      const next = { ...s };
      if (next.rel_path) next.rel_path = sanitizePath(next.rel_path, homeDir);
      if (next.description) next.description = anonymizeRepoRefs(next.description, repoMappings, homeDir);
      return next;
    });
  };
  if (Array.isArray(o.skills)) o.skills = sanitizeSkillsArr(o.skills);
  for (const toolKey of ['claude', 'antigravity', 'antigravity_cli', 'antigravity_ide', 'jetski', 'agents_hub', 'continue_dev', 'windsurf', 'opencode', 'cursor', 'codex', 'copilot', 'cline_roo']) {
    if (Array.isArray(o[toolKey]?.skills)) o[toolKey].skills = sanitizeSkillsArr(o[toolKey].skills);
  }

  // 17. Sanitize suggested_skills (prevent path/repo/secret leakage in offline or AI suggestions)
  if (Array.isArray(o.suggested_skills)) {
    o.suggested_skills = o.suggested_skills.map(s => {
      if (!s || typeof s !== 'object') return s;
      const next = { ...s };
      if (next.description) next.description = anonymizeRepoRefs(next.description, repoMappings, homeDir);
      if (next.rationale) next.rationale = anonymizeRepoRefs(next.rationale, repoMappings, homeDir);
      if (next.skill_template) next.skill_template = anonymizeRepoRefs(next.skill_template, repoMappings, homeDir);
      if (next.install_path) next.install_path = sanitizePath(next.install_path, homeDir);
      return next;
    });
  }

  o._privacy = { mode: 'counts-only', version: '1.0' };
  return o;
}

module.exports = { collapseForPrivacy, sanitizePath };
