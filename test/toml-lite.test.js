'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { parsePolicyToml, parseTomlDocument } = require('../lib/toml-lite');

describe('toml-lite: parsePolicyToml', () => {
  it('parses empty string', () => {
    assert.deepStrictEqual(parsePolicyToml(''), []);
  });

  it('parses a single [[rule]] block', () => {
    const toml = `
[[rule]]
toolName = "ShellTool"
decision = "deny"
commandPrefix = "rm -rf"
priority = 100
`;
    const rules = parsePolicyToml(toml);
    assert.equal(rules.length, 1);
    assert.equal(rules[0]._table, 'rule');
    assert.equal(rules[0].toolName, 'ShellTool');
    assert.equal(rules[0].decision, 'deny');
    assert.equal(rules[0].commandPrefix, 'rm -rf');
    assert.equal(rules[0].priority, 100);
  });

  it('parses multiple [[rule]] blocks', () => {
    const toml = `
[[rule]]
toolName = "ShellTool"
decision = "deny"

[[rule]]
toolName = "ReadFileTool"
decision = "allow"
`;
    const rules = parsePolicyToml(toml);
    assert.equal(rules.length, 2);
    assert.equal(rules[0].decision, 'deny');
    assert.equal(rules[1].decision, 'allow');
  });

  it('handles boolean, integer, underscore int, and float values', () => {
    const toml = `
[[rule]]
enabled = true
disabled = false
priority = 1_000
weight = 3.14
`;
    const rules = parsePolicyToml(toml);
    assert.equal(rules[0].enabled, true);
    assert.equal(rules[0].disabled, false);
    assert.equal(rules[0].priority, 1000);
    assert.equal(rules[0].weight, 3.14);
  });

  it('handles string arrays, empty arrays, trailing commas, and commas inside quotes', () => {
    const toml = `
[[rule]]
tools = ["a", "b", "c",]
empty = []
args = ["echo a,b", "git push"]
`;
    const rules = parsePolicyToml(toml);
    assert.deepStrictEqual(rules[0].tools, ['a', 'b', 'c']);
    assert.deepStrictEqual(rules[0].empty, []);
    assert.deepStrictEqual(rules[0].args, ['echo a,b', 'git push']);
  });

  it('parses multiline arrays with inline comments and trailing commas', () => {
    const toml = `
[[rule]]
toolName = "ShellTool"
modes = [
  "default", # normal mode
  "plan",
  "yolo", # autonomous mode
]
decision = "deny"
`;
    const rules = parsePolicyToml(toml);
    assert.deepStrictEqual(rules[0].modes, ['default', 'plan', 'yolo']);
    assert.equal(rules[0].decision, 'deny');
  });

  it('preserves # inside quoted strings while stripping real comments', () => {
    const toml = `
# File header comment
[[rule]]
toolName = "ShellTool" # inline comment
denyMessage = "Blocked! See issue #123 for policy" # trailing comment
argsPattern = 'https://example.com#section'
`;
    const rules = parsePolicyToml(toml);
    assert.equal(rules[0].toolName, 'ShellTool');
    assert.equal(rules[0].denyMessage, 'Blocked! See issue #123 for policy');
    assert.equal(rules[0].argsPattern, 'https://example.com#section');
  });

  it('unescapes basic double-quoted strings while keeping literal single-quoted strings raw', () => {
    const toml = `
[[rule]]
denyMessage = "Don't run \\"rm -rf\\"\\nEver!"
literal = 'C:\\Users\\alice\\file'
`;
    const rules = parsePolicyToml(toml);
    assert.equal(rules[0].denyMessage, 'Don\'t run "rm -rf"\nEver!');
    assert.equal(rules[0].literal, 'C:\\Users\\alice\\file');
  });

  it('handles dotted and hyphenated table headers and skips [section] blocks', () => {
    const toml = `
[policy-metadata]
version = 1

[[policy.rule]]
toolName = "ShellTool"

[[my-rules]]
decision = "allow"
`;
    const rules = parsePolicyToml(toml);
    assert.equal(rules.length, 2);
    assert.equal(rules[0]._table, 'policy.rule');
    assert.equal(rules[1]._table, 'my-rules');
  });

  it('parses inline tables with quoted values containing commas and equals', () => {
    const toml = `
[[rule]]
toolAnnotations = { destructiveHint = true, title = "a=b,c", "x.y" = "ok" }
`;
    const rules = parsePolicyToml(toml);
    assert.deepStrictEqual(rules[0].toolAnnotations, {
      destructiveHint: true,
      title: 'a=b,c',
      'x.y': 'ok',
    });
  });

  it('handles unquoted string values and multiline triple-quoted strings', () => {
    const toml = `
[[rule]]
decision = deny
denyMessage = """
Line 1 # not a comment
Line 2
"""
`;
    const rules = parsePolicyToml(toml);
    assert.equal(rules[0].decision, 'deny');
    assert.equal(rules[0].denyMessage, 'Line 1 # not a comment\nLine 2\n');
  });
});

describe('toml-lite: parseTomlDocument', () => {
  it('parses Codex-style config.toml with nested sections', () => {
    const toml = `
model = "o4-mini"
approval_policy = "on-request"
sandbox_mode = "workspace-write"

[mcp_servers.github]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-github@0.6.2"]
`;
    const doc = parseTomlDocument(toml);
    assert.equal(doc.model, 'o4-mini');
    assert.equal(doc.approval_policy, 'on-request');
    assert.equal(doc.sandbox_mode, 'workspace-write');
    assert.equal(doc.mcp_servers.github.command, 'npx');
    assert.deepStrictEqual(doc.mcp_servers.github.args, ['-y', '@modelcontextprotocol/server-github@0.6.2']);
  });
});
