/** Tests for lib/diff.js (scan-to-scan diff & drift detection) */
'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { diffManifests, formatDiffSummary } = require('../lib/diff');

describe('diffManifests', () => {
  it('computes score, tier, tool, skill, MCP, and finding deltas across v4 manifests', () => {
    const before = {
      scan_timestamp: '2026-06-01T10:00:00Z',
      scanner_version: '4.0.0',
      gemini_cli_installed: true,
      settings: { found: true, mcp_servers: { github: {}, oldMcp: {} } },
      skills: [{ name: 'tdd' }, { name: 'legacy-skill' }],
      claude: { found: true, skills: [] },
      cursor: { found: false },
      sophistication_score: { score: 62, max: 100 },
      advisory: {
        maturity: { label: 'Intermediate' },
        summary: { critical: 2, warnings: 3, info: 1, total: 6 },
        recommendations: [
          { rule_id: 'GCS-SEC-001', severity: 'critical', title: 'Hardcoded secret', server: 'oldMcp', category: 'security_hygiene' },
          { rule_id: 'GCS-POL-001', severity: 'warning', title: 'Missing deny rule', category: 'policy_hygiene' },
        ],
      },
    };

    const after = {
      scan_timestamp: '2026-06-15T10:00:00Z',
      scanner_version: '4.0.0',
      gemini_cli_installed: true,
      settings: { found: true, mcp_servers: { github: {}, sentry: {} } },
      skills: [{ name: 'tdd' }, { name: 'deploy-helper' }],
      claude: { found: true, skills: [] },
      cursor: { found: true, mcp_servers: ['figma'] },
      sophistication_score: { score: 84, max: 100 },
      advisory: {
        maturity: { label: 'Advanced' },
        summary: { critical: 0, warnings: 2, info: 1, total: 3 },
        recommendations: [
          { rule_id: 'GCS-POL-001', severity: 'warning', title: 'Missing deny rule', category: 'policy_hygiene' },
          { rule_id: 'GCS-MCP-002', severity: 'warning', title: 'Unpinned npx', server: 'sentry', category: 'mcp_governance' },
        ],
      },
    };

    const d = diffManifests(before, after);
    assert.equal(d.score_before, 62);
    assert.equal(d.score_after, 84);
    assert.equal(d.score_delta, 22);
    assert.equal(d.tier_before, 'Intermediate');
    assert.equal(d.tier_after, 'Advanced');
    assert.deepEqual(d.tools_added, ['cursor']);
    assert.deepEqual(d.tools_removed, []);
    assert.deepEqual(d.skills_added, ['deploy-helper']);
    assert.deepEqual(d.skills_removed, ['legacy-skill']);
    assert.deepEqual(d.mcp_added, ['figma', 'sentry']);
    assert.deepEqual(d.mcp_removed, ['oldMcp']);
    assert.equal(d.findings_new.length, 1);
    assert.equal(d.findings_new[0].rule_id, 'GCS-MCP-002');
    assert.equal(d.findings_resolved.length, 1);
    assert.equal(d.findings_resolved[0].rule_id, 'GCS-SEC-001');
    assert.equal(d.critical_delta, -2);
    assert.equal(d.warnings_delta, -1);

    const txt = formatDiffSummary(d);
    assert.ok(txt.includes('62 → 84 (+22)'));
    assert.ok(txt.includes('Intermediate → Advanced'));
    assert.ok(txt.includes('+ Tools: cursor'));
  });

  it('handles legacy v3 manifests (total + singular warning) cleanly', () => {
    const v3 = {
      scanner_version: '3.6.0',
      sophistication_score: { total: 45, max: 67 },
      advisory: { summary: { critical: 1, warning: 4 } },
    };
    const v4 = {
      scanner_version: '4.0.0',
      sophistication_score: { score: 75, max: 100 },
      advisory: { summary: { critical: 0, warnings: 1 } },
    };
    const d = diffManifests(v3, v4);
    assert.equal(d.score_before, 45);
    assert.equal(d.score_after, 75);
    assert.equal(d.score_delta, 30);
    assert.equal(d.critical_delta, -1);
    assert.equal(d.warnings_delta, -3);
  });
});
