/** SARIF 2.1.0 Reporter for CI / GitHub Code Scanning integration.
 * Pure function — zero I/O, zero external deps.
 */
'use strict';

const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';
const TOOL_INFO_URI = 'https://github.com/pauldatta/gemini-cli-scanner';

const LEVEL_MAP = {
  critical: 'error',
  warning: 'warning',
  info: 'note',
};

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveHomeDir(manifest) {
  if (typeof manifest?.home_dir === 'string' && manifest.home_dir.trim()) {
    return manifest.home_dir.replace(/[\\/]+$/, '');
  }
  if (typeof manifest?.gemini_dir === 'string' && /[\\/]\.gemini\/?$/.test(manifest.gemini_dir)) {
    return manifest.gemini_dir.replace(/[\\/]\.gemini\/?$/, '');
  }
  return null;
}

/** Scrub local home directory paths and usernames from arbitrary SARIF text fields. */
function sanitizeSarifText(text, homeDir = null) {
  if (typeof text !== 'string' || !text) return text || '';
  let out = text;
  if (homeDir && homeDir.length > 1) {
    const posixHome = homeDir.replace(/\\/g, '/');
    out = out.replace(new RegExp(escapeRegExp(homeDir), 'g'), '~');
    if (posixHome !== homeDir) {
      out = out.replace(new RegExp(escapeRegExp(posixHome), 'g'), '~');
    }
  }
  return out
    .replace(/\/usr\/local\/google\/home\/[^/\s"'`]+/g, '~')
    .replace(/\/Users\/[^/\s"'`]+/g, '~')
    .replace(/\/home\/[^/\s"'`]+/g, '~')
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+/g, '~');
}

/** Normalize artifact URI so local home directories / usernames are never leaked. */
function normalizeArtifactUri(rawPath, homeDir = null) {
  if (!rawPath || typeof rawPath !== 'string') return '.gemini/settings.json';
  return sanitizeSarifText(rawPath, homeDir)
    .replace(/\\/g, '/')
    .replace(/^~\//, '')
    .replace(/^\/+/, '') || '.gemini/settings.json';
}

/**
 * Convert a scan manifest into a valid SARIF 2.1.0 JSON object.
 * @param {object} manifest
 * @returns {object} SARIF 2.1.0 log object
 */
function generateSarif(manifest) {
  const m = manifest || {};
  const homeDir = resolveHomeDir(m);
  const hasAdvisory = Boolean(m.advisory && Array.isArray(m.advisory.recommendations));
  const recs = hasAdvisory ? m.advisory.recommendations : [];
  const secFindings = Array.isArray(m.security_findings) ? m.security_findings : [];

  const rulesById = new Map();
  const results = [];
  const seenResultKeys = new Set();

  const registerFinding = (f, idx) => {
    const ruleId = f.rule_id || `GCS-GEN-${String(idx + 1).padStart(3, '0')}`;
    const level = LEVEL_MAP[f.severity] || 'note';
    const uri = normalizeArtifactUri(f.target_path, homeDir);
    const line = Number.isInteger(f.line) && f.line > 0 ? f.line : null;

    const cleanTitle = sanitizeSarifText(f.title || ruleId, homeDir);
    const cleanDetail = sanitizeSarifText(f.detail || f.title || ruleId, homeDir);
    const cleanRemediation = f.remediation ? sanitizeSarifText(f.remediation, homeDir) : null;

    const dedupKey = `${ruleId}:${uri}:${line || 0}:${cleanTitle}:${cleanDetail}`;
    if (seenResultKeys.has(dedupKey)) return;
    seenResultKeys.add(dedupKey);

    if (!rulesById.has(ruleId)) {
      const ruleDef = {
        id: ruleId,
        name: ruleId.replace(/[^A-Za-z0-9]/g, ''),
        shortDescription: { text: cleanTitle },
        fullDescription: { text: cleanDetail },
        defaultConfiguration: { level },
        properties: {
          category: f.category || 'general',
          ...(f.impact_points !== undefined ? { impact_points: f.impact_points } : {}),
          tags: [f.category || 'general', 'ai-governance', 'gemini-cli'],
        },
      };
      const helpUri = f.doc_url || f.reference;
      if (helpUri && /^https?:\/\//i.test(helpUri)) {
        ruleDef.helpUri = helpUri;
      }
      if (cleanRemediation) {
        ruleDef.help = { text: cleanRemediation };
      }
      rulesById.set(ruleId, ruleDef);
    }

    const messageText = cleanRemediation
      ? `${cleanDetail} Remediation: ${cleanRemediation}`
      : cleanDetail;

    const physicalLocation = {
      artifactLocation: { uri },
      ...(line ? { region: { startLine: line } } : {}),
    };

    const resultObj = {
      ruleId,
      level,
      message: { text: messageText },
      locations: [{ physicalLocation }],
      properties: {
        category: f.category || 'general',
        severity: f.severity || 'info',
        ...(f.impact_points !== undefined ? { impact_points: f.impact_points } : {}),
        ...(cleanRemediation ? { remediation: cleanRemediation } : {}),
      },
    };
    results.push(resultObj);
  };

  recs.forEach((r, i) => registerFinding(r, i));

  // Only fall back to raw security_findings when advisory was not run
  // (when advisory is present, runAdvisory already deduplicated & included security_findings)
  if (!hasAdvisory) {
    secFindings.forEach((sf, i) => {
      registerFinding({
        rule_id: sf.rule_id || `GCS-SEC-RAW-${i + 1}`,
        severity: sf.severity || 'warning',
        category: sf.category || 'security_hygiene',
        title: sf.title || `Security finding in ${sf.server || sf.source || sf.tool || 'config'}`,
        detail: sf.detail || 'Potential security issue detected.',
        target_path: sf.target_path,
        line: sf.line,
        remediation: sf.remediation,
      }, i);
    });
  }

  return {
    $schema: SARIF_SCHEMA,
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'gemini-cli-scanner',
            version: m.scanner_version || '4.0.0',
            informationUri: TOOL_INFO_URI,
            rules: [...rulesById.values()],
          },
        },
        results,
        properties: {
          scan_timestamp: m.scan_timestamp || null,
          score: m.sophistication_score?.score ?? m.sophistication_score?.total ?? null,
          score_max: m.sophistication_score?.max ?? 100,
          maturity_label: m.advisory?.maturity?.label || null,
        },
      },
    ],
  };
}

module.exports = { generateSarif, normalizeArtifactUri, sanitizeSarifText, SARIF_SCHEMA };
