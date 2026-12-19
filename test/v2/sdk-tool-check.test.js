'use strict';

// XLS-12573 (plan N1-N4): whether a live tool entry is usable is decided by the MCP
// SDK's own check, not by a copy of it. The expected answers here come from the SDK
// (ListToolsResultSchema / ToolSchema), never from a list of ours.

const { test } = require('node:test');
const assert = require('node:assert');
const { ListToolsResultSchema, ToolSchema } = require('@modelcontextprotocol/sdk/types.js');
const { TOOLS } = require('../../mcp.js');
const { _internal: { mergeTools } } = require('../../lib/discover.js');
const { applyAnnotations, sanitizeForMcp } = require('../../lib/annotations');

// What the running server lists: merge, then today's annotation overlay and floor.
function listed(live) {
  const lines = [];
  const orig = process.stderr.write;
  process.stderr.write = (c) => { lines.push(String(c)); return true; };
  let list;
  try { list = sanitizeForMcp(applyAnnotations(mergeTools(live, TOOLS))); } finally { process.stderr.write = orig; }
  return { list, lines };
}

const BAD_VALUES = [true, null, 5, 'str', []];
const BASE_SCHEMA = { type: 'object', properties: { a: { type: 'string' } } };

// Every field of an entry, plus the places inside inputSchema the SDK looks at.
const MUTATIONS = [];
for (const f of ['title', 'icons', 'description', 'inputSchema', 'outputSchema', 'annotations', 'execution', '_meta']) {
  for (const v of BAD_VALUES) MUTATIONS.push({ label: `${f}=${JSON.stringify(v)}`, apply: (e) => ({ ...e, [f]: v }) });
}
for (const f of ['type', 'properties', 'required']) {
  for (const v of BAD_VALUES) MUTATIONS.push({ label: `inputSchema.${f}=${JSON.stringify(v)}`, apply: (e) => ({ ...e, inputSchema: { ...BASE_SCHEMA, [f]: v } }) });
}
for (const v of BAD_VALUES) MUTATIONS.push({ label: `inputSchema.properties.a=${JSON.stringify(v)}`, apply: (e) => ({ ...e, inputSchema: { type: 'object', properties: { a: v } } }) });
MUTATIONS.push({ label: 'inputSchema.required=[1]', apply: (e) => ({ ...e, inputSchema: { ...BASE_SCHEMA, required: [1] } }) });

const KINDS = [
  { kind: 'a tool baked from the live list', name: 'importable_entities' },
  { kind: 'a hand-authored tool', name: 'xlsx_read' },
  { kind: 'a live-only tool', name: 'brand_new_tool' },
];

test('the SDK is the judge: the shape that failed the hand-written check (a property that is not an object)', () => {
  for (const { name } of KINDS) {
    for (const v of [true, null, 5, 'str']) {
      const { list } = listed([{ name, inputSchema: { type: 'object', properties: { a: v } } }, { name: 'csv_check', inputSchema: BASE_SCHEMA }]);
      assert.ok(ListToolsResultSchema.safeParse({ tools: list }).success, `${name} property a=${JSON.stringify(v)}: the list must pass the SDK check`);
    }
  }
});

test('a null outputSchema and a non-string title never break the list (the reviewer follow-up)', () => {
  for (const { name } of KINDS) {
    for (const patch of [{ outputSchema: null }, { outputSchema: {} }, { title: 5 }]) {
      const { list } = listed([{ name, inputSchema: BASE_SCHEMA, ...patch }, { name: 'csv_check', inputSchema: BASE_SCHEMA }]);
      assert.ok(ListToolsResultSchema.safeParse({ tools: list }).success, `${name} ${JSON.stringify(patch)}`);
      assert.ok(list.some((t) => t.name === 'csv_check'), 'the other tools are still listed');
    }
  }
});

for (const { kind, name } of KINDS) {
  test(`generated set: every bad value in every field of ${kind} leaves a list the SDK accepts`, () => {
    for (const m of MUTATIONS) {
      const entry = m.apply({ name, inputSchema: BASE_SCHEMA });
      const { list, lines } = listed([entry, { name: 'csv_check', inputSchema: BASE_SCHEMA }]);
      const verdict = ListToolsResultSchema.safeParse({ tools: list });
      assert.ok(verdict.success, `${name} ${m.label}: the finished list must pass the SDK check`);
      assert.ok(list.some((t) => t.name === 'csv_check'), `${name} ${m.label}: the other tools are still listed`);
      // A baked tool is never lost.
      if (name !== 'brand_new_tool') assert.ok(list.some((t) => t.name === name), `${name} ${m.label}: a baked tool stays listed`);
      // A live-only tool the SDK would reject is left out, and one stderr line names it.
      if (name === 'brand_new_tool') {
        const sanitized = sanitizeForMcp(applyAnnotations([entry]))[0];
        const accepted = ToolSchema.safeParse(sanitized).success;
        assert.equal(list.some((t) => t.name === name), accepted, `${name} ${m.label}: kept exactly when the SDK accepts the entry`);
        if (!accepted) assert.ok(lines.some((l) => l.includes(name)), `${name} ${m.label}: one stderr line names the tool`);
      }
    }
  });
}

test('a good live schema on a baked tool still wins, and a good live-only tool is kept as sent', () => {
  const live = [
    { name: 'importable_entities', inputSchema: { type: 'object', properties: { include: { type: 'array' }, entity: { type: 'string' } } } },
    { name: 'brand_new_tool', inputSchema: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] } },
  ];
  const { list, lines } = listed(live);
  assert.ok(list.find((t) => t.name === 'importable_entities').inputSchema.properties.include);
  assert.deepEqual(list.find((t) => t.name === 'brand_new_tool').inputSchema.required, ['a']);
  assert.deepEqual(lines, [], 'nothing to report for good entries');
});
