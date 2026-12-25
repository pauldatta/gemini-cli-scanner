/**
 * Lightweight zero-dependency TOML parser for Gemini CLI policy files & Codex configs.
 * Handles:
 *  - [[table]] / [[dotted.table]] / [[hyphen-table]] arrays
 *  - [section] / [dotted.section] headers
 *  - Quote-aware `#` comment stripping
 *  - Multi-line arrays (including inline comments & trailing commas)
 *  - Single-quoted literal strings, double-quoted escaped strings, multi-line """ / '''
 *  - Inline tables (with quoted strings containing commas or `=`, and nested arrays/tables)
 *  - Booleans, integers (with underscores), floats
 */
'use strict';

/** Strip `#` comments outside single or double quotes. */
function stripTomlComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escape = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escape) { escape = false; continue; }
    if (inDouble) {
      if (ch === '\\') escape = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '#') return line.slice(0, i);
  }
  return line;
}

/** Count net nesting delta for `[...]` and `{...}` outside quotes. */
function countBracketDelta(str) {
  let delta = 0;
  let inSingle = false;
  let inDouble = false;
  let escape = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (escape) { escape = false; continue; }
    if (inDouble) {
      if (ch === '\\') escape = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '[' || ch === '{') delta++;
    else if (ch === ']' || ch === '}') delta--;
  }
  return delta;
}

/** Split a string by delimiter at top-level (ignoring quotes, `[...]`, `{...}`). */
function splitTopLevel(str, delim) {
  const parts = [];
  let cur = '';
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let escape = false;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (escape) { cur += ch; escape = false; continue; }
    if (inDouble) {
      cur += ch;
      if (ch === '\\') escape = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      cur += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') { inDouble = true; cur += ch; continue; }
    if (ch === "'") { inSingle = true; cur += ch; continue; }
    if (ch === '[' || ch === '{') { depth++; cur += ch; continue; }
    if (ch === ']' || ch === '}') { depth--; cur += ch; continue; }
    if (ch === delim && depth === 0) {
      parts.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  return parts;
}

/** Find first `=` at top-level (outside quotes). */
function indexOfTopLevelEquals(str) {
  let inSingle = false;
  let inDouble = false;
  let escape = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (escape) { escape = false; continue; }
    if (inDouble) {
      if (ch === '\\') escape = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '=') return i;
  }
  return -1;
}

/** Unescape TOML basic double-quoted string contents (lenient on regex escapes like \s). */
function unescapeBasicString(str) {
  let out = '';
  for (let i = 0; i < str.length; i++) {
    if (str[i] === '\\' && i + 1 < str.length) {
      const next = str[i + 1];
      switch (next) {
        case '"':  out += '"'; i++; break;
        case '\\': out += '\\'; i++; break;
        case 'n':  out += '\n'; i++; break;
        case 'r':  out += '\r'; i++; break;
        case 't':  out += '\t'; i++; break;
        case 'b':  out += '\b'; i++; break;
        case 'f':  out += '\f'; i++; break;
        default:   out += '\\' + next; i++; break;
      }
    } else {
      out += str[i];
    }
  }
  return out;
}

function unquoteKey(rawKey) {
  const k = rawKey.trim();
  if (k.startsWith('"') && k.endsWith('"') && k.length >= 2) {
    return unescapeBasicString(k.slice(1, -1));
  }
  if (k.startsWith("'") && k.endsWith("'") && k.length >= 2) {
    return k.slice(1, -1);
  }
  return k;
}

function parseValue(val) {
  const s = val.trim();

  // Boolean
  if (s === 'true') return true;
  if (s === 'false') return false;

  // Multi-line strings
  if (s.startsWith('"""') && s.endsWith('"""') && s.length >= 6) {
    return unescapeBasicString(s.slice(3, -3).replace(/^\r?\n/, ''));
  }
  if (s.startsWith("'''") && s.endsWith("'''") && s.length >= 6) {
    return s.slice(3, -3).replace(/^\r?\n/, '');
  }

  // Array: ["a", "b"] (including nested arrays/tables & trailing commas)
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    const items = splitTopLevel(inner, ',');
    const out = [];
    for (const item of items) {
      const trimmed = item.trim();
      if (!trimmed) continue; // ignore trailing commas
      out.push(parseValue(trimmed));
    }
    return out;
  }

  // Inline table: { key = value, "k2" = "a=b,c" }
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return {};
    const obj = {};
    for (const pair of splitTopLevel(inner, ',')) {
      const trimmed = pair.trim();
      if (!trimmed) continue;
      const eqIdx = indexOfTopLevelEquals(trimmed);
      if (eqIdx > 0) {
        const k = unquoteKey(trimmed.slice(0, eqIdx));
        const v = trimmed.slice(eqIdx + 1).trim();
        if (k) obj[k] = parseValue(v);
      }
    }
    return obj;
  }

  // Double-quoted string (with escape unescaping)
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return unescapeBasicString(s.slice(1, -1));
  }

  // Single-quoted literal string (no escape processing)
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1);
  }

  // Integer (with optional underscores)
  if (/^-?\d[\d_]*$/.test(s)) return parseInt(s.replace(/_/g, ''), 10);

  // Float
  if (/^-?\d[\d_]*\.\d[\d_]*$/.test(s)) return parseFloat(s.replace(/_/g, ''));

  // Unquoted string (fallback)
  return s;
}

/**
 * Core line-by-line TOML tokenizer handling multiline arrays/tables/strings.
 * Yields logical entries: { kind: 'array_table' | 'table' | 'kv', name?, key?, val? }.
 */
function tokenizeToml(text) {
  if (typeof text !== 'string' || !text) return [];
  const rawLines = text.split(/\r?\n/);
  const entries = [];

  for (let i = 0; i < rawLines.length; i++) {
    const line = stripTomlComment(rawLines[i]).trim();
    if (!line) continue;

    // Table array header: [[rule]] or [[policy.rule]] or [[my-rules]]
    const arrayTableMatch = line.match(/^\[\[\s*([\w.-]+(?:\s*\.\s*(?:[\w-]+|"[^"]+"|'[^']+'))*)\s*\]\]$/);
    if (arrayTableMatch) {
      entries.push({ kind: 'array_table', name: arrayTableMatch[1].replace(/\s+/g, '') });
      continue;
    }

    // Standard table header: [section] or [mcp_servers.github] or [mcp_servers."my-srv"]
    const tableMatch = line.match(/^\[\s*([\w.-]+(?:\s*\.\s*(?:[\w-]+|"[^"]+"|'[^']+'))*)\s*\]$/);
    if (tableMatch) {
      entries.push({ kind: 'table', name: tableMatch[1].trim() });
      continue;
    }

    // Key-value pair
    const eqIdx = indexOfTopLevelEquals(line);
    if (eqIdx <= 0) continue;

    const rawKey = line.slice(0, eqIdx).trim();
    const key = unquoteKey(rawKey);
    if (!key) continue;

    let valStr = line.slice(eqIdx + 1).trim();

    // Multi-line triple-quoted string continuation
    if ((valStr.startsWith('"""') && !valStr.slice(3).includes('"""')) ||
        (valStr.startsWith("'''") && !valStr.slice(3).includes("'''"))) {
      const delim = valStr.slice(0, 3);
      // Re-read raw line portion after `=` so `#` inside multiline string isn't stripped
      const rawEq = indexOfTopLevelEquals(rawLines[i]);
      let acc = rawEq > 0 ? rawLines[i].slice(rawEq + 1).trimStart() : valStr;
      while (i + 1 < rawLines.length) {
        i++;
        acc += '\n' + rawLines[i];
        const closingIdx = acc.indexOf(delim, 3);
        if (closingIdx !== -1) {
          // Strip trailing comment after closing delimiter
          acc = acc.slice(0, closingIdx + 3);
          break;
        }
      }
      valStr = acc;
    } else {
      // Multi-line array or inline table continuation
      let depth = countBracketDelta(valStr);
      while (depth > 0 && i + 1 < rawLines.length) {
        i++;
        const nextClean = stripTomlComment(rawLines[i]).trim();
        if (!nextClean) continue;
        valStr += ' ' + nextClean;
        depth += countBracketDelta(nextClean);
      }
    }

    entries.push({ kind: 'kv', key, val: parseValue(valStr) });
  }

  return entries;
}

/**
 * Parse Gemini CLI policy TOML files, returning an array of `[[table]]` rule objects.
 * Standard `[section]` metadata headers are skipped (preserving backward compat).
 */
function parsePolicyToml(text) {
  const rules = [];
  let current = null;

  for (const entry of tokenizeToml(text)) {
    if (entry.kind === 'array_table') {
      if (current) rules.push(current);
      current = { _table: entry.name };
    } else if (entry.kind === 'table') {
      if (current) rules.push(current);
      current = null;
    } else if (entry.kind === 'kv' && current) {
      current[entry.key] = entry.val;
    }
  }

  if (current) rules.push(current);
  return rules;
}

/**
 * Parse a full TOML config file (e.g. ~/.codex/config.toml) into a nested JS object.
 */
function parseTomlDocument(text) {
  const doc = {};
  let target = doc;

  function resolvePath(nameStr) {
    const segs = splitTopLevel(nameStr, '.').map(unquoteKey).filter(Boolean);
    let cur = doc;
    for (const seg of segs) {
      if (!cur[seg] || typeof cur[seg] !== 'object') cur[seg] = {};
      cur = cur[seg];
    }
    return cur;
  }

  for (const entry of tokenizeToml(text)) {
    if (entry.kind === 'table') {
      target = resolvePath(entry.name);
    } else if (entry.kind === 'array_table') {
      const segs = splitTopLevel(entry.name, '.').map(unquoteKey).filter(Boolean);
      let cur = doc;
      for (let i = 0; i < segs.length - 1; i++) {
        if (!cur[segs[i]] || typeof cur[segs[i]] !== 'object') cur[segs[i]] = {};
        cur = cur[segs[i]];
      }
      const last = segs[segs.length - 1];
      if (!Array.isArray(cur[last])) cur[last] = [];
      const item = {};
      cur[last].push(item);
      target = item;
    } else if (entry.kind === 'kv') {
      target[entry.key] = entry.val;
    }
  }

  return doc;
}

module.exports = { parsePolicyToml, parseTomlDocument };
