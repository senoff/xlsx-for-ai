'use strict';
// XLS-12033 plugin-directory-lint: the Claude plugin directory refuses plugins from an unverified
// organization that ship command hooks, a headersHelper, script or other executable file types,
// or skill/command/agent frontmatter keys beyond name and description. This check keeps
// claude-code-plugin/ inside those rules. Every offender is named by file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PLUGIN_DIR = path.join(__dirname, '..', '..', 'claude-code-plugin');
const ALLOWED_EXT = new Set(['.md', '.txt', '.json', '.yaml', '.png', '.jpg', '.gif', '.webp', '.ico']);
const ALLOWED_KEYS = new Set(['name', 'description']);

const rel = (p) => path.relative(PLUGIN_DIR, p).split(path.sep).join('/');
const walk = (d) => fs.readdirSync(d, { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? [{ dir: path.join(d, e.name) }, ...walk(path.join(d, e.name))] : [{ file: path.join(d, e.name) }]));
const entries = walk(PLUGIN_DIR);
const files = entries.filter((e) => e.file).map((e) => e.file);
const dirs = entries.filter((e) => e.dir).map((e) => e.dir);

function hasKey(node, key) {
  if (Array.isArray(node)) return node.some((n) => hasKey(n, key));
  if (node && typeof node === 'object') return Object.keys(node).some((k) => k === key || hasKey(node[k], key));
  return false;
}

// Plain `key: value` lines between the opening and closing --- lines. Returns offences as strings.
function frontmatterOffences(text) {
  const lines = text.split(/\r?\n/);
  if (lines[0] !== '---') return [];
  const end = lines.indexOf('---', 1);
  if (end === -1) return ['frontmatter is not closed by a --- line'];
  const out = [];
  for (const [i, line] of lines.slice(1, end).entries()) {
    const m = /^([A-Za-z0-9_-]+): +\S.*$/.exec(line);
    if (!m) out.push(`line ${i + 2} is not a plain "key: value" line: ${JSON.stringify(line)}`);
    else if (!ALLOWED_KEYS.has(m[1])) out.push(`key "${m[1]}" (line ${i + 2}) is not name or description`);
  }
  return out;
}

test('plugin-directory-lint: no hooks directory and no hooks key in plugin.json', () => {
  const bad = dirs.filter((d) => path.basename(d) === 'hooks').map((d) => `${rel(d)}/ (hooks directory)`);
  for (const f of files.filter((f) => /(^|\/)plugin\.json$/.test(rel(f)))) {
    if (hasKey(JSON.parse(fs.readFileSync(f, 'utf8')), 'hooks')) bad.push(`${rel(f)} (hooks key)`);
  }
  for (const f of files.filter((f) => path.basename(f) === 'hooks.json')) bad.push(`${rel(f)} (hooks.json)`);
  assert.deepEqual(bad, [], `hooks are not allowed:\n  ${bad.join('\n  ')}`);
});

test('plugin-directory-lint: no headersHelper in any .mcp.json', () => {
  const bad = files.filter((f) => path.basename(f) === '.mcp.json')
    .filter((f) => hasKey(JSON.parse(fs.readFileSync(f, 'utf8')), 'headersHelper')).map(rel);
  assert.deepEqual(bad, [], `headersHelper is not allowed in:\n  ${bad.join('\n  ')}`);
});

test('plugin-directory-lint: every file type is md, txt, json, yaml, png, jpg, gif, webp or ico', () => {
  const bad = files.filter((f) => !ALLOWED_EXT.has(path.extname(f).toLowerCase())).map((f) => `${rel(f)} (type "${path.extname(f) || 'none'}")`);
  assert.deepEqual(bad, [], `file types outside the list:\n  ${bad.join('\n  ')}`);
});

test('plugin-directory-lint: frontmatter in every .md has only name and description, as plain key: value lines', () => {
  const bad = [];
  for (const f of files.filter((f) => f.toLowerCase().endsWith('.md'))) {
    for (const o of frontmatterOffences(fs.readFileSync(f, 'utf8'))) bad.push(`${rel(f)}: ${o}`);
  }
  assert.deepEqual(bad, [], `frontmatter offences:\n  ${bad.join('\n  ')}`);
});

test('plugin-directory-lint: the frontmatter check itself catches a list key and an extra key', () => {
  const o = frontmatterOffences('---\nname: a\ndescription: b\npaths:\n  - "**/*.xlsx"\n---\nbody');
  assert.equal(o.length, 2);
  assert.equal(frontmatterOffences("---\nname: a\nextra: b\n---\n").length, 1);
  assert.deepEqual(frontmatterOffences('---\nname: a\ndescription: b\n---\nbody'), []);
});
