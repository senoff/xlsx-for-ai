'use strict';

/**
 * Tests for lib/discover.js — dynamic tool catalog resolution.
 *
 * Covers:
 *   - mergeTools: server wins on collision; baked-in fills gaps; dedupes both
 *     sides; tolerates malformed entries
 *   - resolveCatalog happy path: remote success writes cache + returns merged set
 *   - resolveCatalog negative: remote unreachable falls back to fresh cache,
 *     stale cache, then static (in that order)
 *   - isCacheFresh: rejects future timestamps (clock-skew defense)
 */

const test    = require('node:test');
const assert  = require('node:assert/strict');
const fs      = require('node:fs');
const os      = require('node:os');
const path    = require('node:path');

// Hermetic config dir so tests don't touch the developer's real cache.
const TMP_CFG = fs.mkdtempSync(path.join(os.tmpdir(), 'xfa-discover-test-'));
const PRIOR_ENV = {
  XFA_CONFIG_DIR: process.env.XFA_CONFIG_DIR,
  XLSX_FOR_AI_API: process.env.XLSX_FOR_AI_API,
};
process.env.XFA_CONFIG_DIR = TMP_CFG;
// Point the API at a definitely-unreachable host for the negative tests.
process.env.XLSX_FOR_AI_API = 'http://127.0.0.1:1';  // port 1 = guaranteed no listener

test.after(() => {
  // Restore env so other test files in the same runner aren't tainted.
  if (PRIOR_ENV.XFA_CONFIG_DIR === undefined) delete process.env.XFA_CONFIG_DIR;
  else process.env.XFA_CONFIG_DIR = PRIOR_ENV.XFA_CONFIG_DIR;
  if (PRIOR_ENV.XLSX_FOR_AI_API === undefined) delete process.env.XLSX_FOR_AI_API;
  else process.env.XLSX_FOR_AI_API = PRIOR_ENV.XLSX_FOR_AI_API;
  fs.rmSync(TMP_CFG, { recursive: true, force: true });
});

const { resolveCatalog, _internal } = require('../../lib/discover');

const STATIC_FALLBACK = [
  { name: 'xlsx_read',       description: 'baked read' },
  { name: 'xlsx_list_sheets', description: 'baked list' },
];

test('mergeTools: server wins on name collision; baked-in fills gaps', () => {
  const remote = [
    { name: 'xlsx_read',  description: 'remote read v2' },
    { name: 'xlsx_brand_new', description: 'a new server-side tool' },
  ];
  const baked = [
    { name: 'xlsx_read',        description: 'baked read v1' },
    { name: 'xlsx_list_sheets', description: 'baked only' },
  ];
  const merged = _internal.mergeTools(remote, baked);
  assert.equal(merged.length, 3);
  assert.equal(merged[0].name, 'xlsx_read');
  assert.equal(merged[0].description, 'remote read v2', 'server description wins');
  assert.equal(merged[1].name, 'xlsx_brand_new', 'new server tool surfaces');
  assert.equal(merged[2].name, 'xlsx_list_sheets', 'baked-only tool preserved');
});

test('mergeTools: baked-in inputSchema + description survive when remote omits them', () => {
  // SPM P0 2026-06-05 (mcp-toolslist-missing-inputschema). The hosted
  // /api/v1/tools/list endpoint returns minimal entries
  // ({name, category, maturity_state, endpoint}) — without field-merge,
  // remote-wins-by-replacement strips the baked-in inputSchema and
  // description, and Claude Desktop drops the whole tools/list.
  const remote = [
    { name: 'xlsx_read', category: 'reading', endpoint: 'POST /api/v1/tools/xlsx_read' },
  ];
  const baked = [
    {
      name: 'xlsx_read',
      description: 'baked read',
      inputSchema: { type: 'object', properties: { file_path: { type: 'string' } } },
    },
  ];
  const merged = _internal.mergeTools(remote, baked);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].name, 'xlsx_read');
  // Remote-provided field wins.
  assert.equal(merged[0].category, 'reading');
  assert.equal(merged[0].endpoint, 'POST /api/v1/tools/xlsx_read');
  // Baked-provided field survives because remote omitted it.
  assert.equal(merged[0].description, 'baked read');
  assert.deepEqual(merged[0].inputSchema, baked[0].inputSchema);
});

test('mergeTools: baked file_path inputSchema wins when remote sends a conflicting file_b64 schema (XLS-973/XLS-873 regression)', () => {
  // The regression that shipped in 4.0.0-4.0.1: the hosted /tools/list route
  // began returning a FULL inputSchema — the raw route contract, which requires
  // file_b64 — and a plain {...baked, ...remote} let that overwrite the baked
  // file_path schema. A spec-following client then sent base64 the handler
  // ignores (it reads file_path), and the tool was dead for ~3 weeks.
  // The carve-out in mergeTools makes a KNOWN (baked) tool's inputSchema
  // baked-authoritative. This proves it: remote conflicts, baked file_path wins.
  const remote = [
    {
      name: 'xlsx_eval',
      category: 'compute',
      endpoint: 'POST /api/v1/tools/xlsx_eval',
      inputSchema: {
        type: 'object',
        properties: { file_b64: { type: 'string' } },
        required: ['file_b64'],
      },
    },
  ];
  const baked = [
    {
      name: 'xlsx_eval',
      description: 'baked eval',
      inputSchema: {
        type: 'object',
        properties: { file_path: { type: 'string' } },
        required: ['file_path'],
      },
    },
  ];
  const merged = _internal.mergeTools(remote, baked);
  assert.equal(merged.length, 1);
  // Remote-only fields still win (category/endpoint), proving this is a
  // field-by-field merge, not a wholesale baked-wins revert.
  assert.equal(merged[0].category, 'compute');
  assert.equal(merged[0].endpoint, 'POST /api/v1/tools/xlsx_eval');
  // But the inputSchema is the BAKED one: file_path required, file_b64 gone.
  assert.deepEqual(merged[0].inputSchema, baked[0].inputSchema);
  assert.deepEqual(merged[0].inputSchema.required, ['file_path']);
  assert.ok(
    !(merged[0].inputSchema.required || []).includes('file_b64'),
    'file_b64 must NOT be a required arg on a known tool — that was the shipped bug',
  );
});

test('mergeTools: dedupes within remote; first occurrence wins', () => {
  const remote = [
    { name: 'xlsx_dup', description: 'first wins' },
    { name: 'xlsx_dup', description: 'second loses' },
    { name: 'xlsx_only', description: 'kept' },
  ];
  const merged = _internal.mergeTools(remote, []);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].description, 'first wins');
});

test('mergeTools: tolerates malformed entries on both sides', () => {
  const remote = [
    null,
    { description: 'no name field' },
    { name: 'xlsx_read', description: 'remote' },
  ];
  const baked = [
    null,
    { name: 'xlsx_dup', description: 'b1' },
    { name: 'xlsx_dup', description: 'b2' },
    { description: 'no name' },
    'a string',
    { name: 'xlsx_keep', description: 'keep' },
  ];
  const merged = _internal.mergeTools(remote, baked);
  assert.deepEqual(merged.map(t => t.name), ['xlsx_read', 'xlsx_dup', 'xlsx_keep']);
});

test('resolveCatalog: remote unreachable + no cache => static fallback', async () => {
  // Make sure no cache file exists for this run.
  try { fs.unlinkSync(_internal.cachePath()); } catch (_) {}
  const out = await resolveCatalog(STATIC_FALLBACK);
  assert.equal(out.source, 'static');
  assert.deepEqual(out.tools.map(t => t.name).sort(),
                   STATIC_FALLBACK.map(t => t.name).sort());
});

test('resolveCatalog: remote unreachable + fresh cache => uses cache', async () => {
  _internal.writeCache([
    { name: 'xlsx_read',     description: 'cached' },
    { name: 'xlsx_cached_only', description: 'only in cache' },
  ]);
  const out = await resolveCatalog(STATIC_FALLBACK);
  assert.equal(out.source, 'cache', `expected fresh-cache source, got ${out.source}`);
  const names = out.tools.map(t => t.name);
  assert.ok(names.includes('xlsx_cached_only'), 'cache-only tool surfaces');
  assert.ok(names.includes('xlsx_list_sheets'), 'baked-only tool still surfaces as floor');
});

test('resolveCatalog: stale cache still wins over baked-only fallback', async () => {
  _internal.writeCache([{ name: 'xlsx_only_in_stale_cache', description: 'old but real' }]);
  const cp = _internal.cachePath();
  const obj = JSON.parse(fs.readFileSync(cp, 'utf8'));
  obj.fetched_at = Date.now() - (48 * 60 * 60 * 1000);  // 48h old; TTL is 24h
  fs.writeFileSync(cp, JSON.stringify(obj));
  const out = await resolveCatalog(STATIC_FALLBACK);
  assert.equal(out.source, 'cache-stale', 'stale cache must beat static fallback');
  const names = out.tools.map(t => t.name);
  assert.ok(names.includes('xlsx_only_in_stale_cache'), 'cache contents preserved');
  assert.ok(names.includes('xlsx_read'), 'baked floor still surfaces');
});

test('resolveCatalog: future-timestamped cache is not treated as fresh', async () => {
  // Defense against clock skew or cache-file tampering. A future fetched_at
  // would otherwise produce a negative age, which is always less than TTL,
  // pinning the cache forever.
  const cp = _internal.cachePath();
  fs.writeFileSync(cp, JSON.stringify({
    fetched_at: Date.now() + (10 * 60 * 60 * 1000),  // 10h in the future
    tools: [{ name: 'xlsx_future_cached', description: 'tampered' }],
  }));
  const out = await resolveCatalog(STATIC_FALLBACK);
  assert.equal(out.source, 'cache-stale',
               `future cache must not be treated as fresh; got ${out.source}`);
});

test('resolveCatalog: remote success writes cache and returns source=remote', async () => {
  // Stash and stub global fetch so we can simulate a successful catalog
  // without standing up an HTTP server.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url) => ({
    ok: true,
    status: 200,
    json: async () => ({
      tools: [
        { name: 'xlsx_dynamic_only', description: 'lives only on the server' },
        { name: 'xlsx_read',         description: 'remote-fresh description' },
      ],
    }),
  });
  // Clear any prior cache so we can verify the write path.
  try { fs.unlinkSync(_internal.cachePath()); } catch (_) {}
  try {
    const out = await resolveCatalog(STATIC_FALLBACK);
    assert.equal(out.source, 'remote');
    const names = out.tools.map(t => t.name);
    assert.ok(names.includes('xlsx_dynamic_only'), 'remote-only tool surfaces');
    assert.ok(names.includes('xlsx_list_sheets'),  'baked floor still merged in');
    // Verify cache was written so a subsequent failed run can fall back to it.
    const cached = JSON.parse(fs.readFileSync(_internal.cachePath(), 'utf8'));
    assert.equal(cached.tools[0].name, 'xlsx_dynamic_only');
    assert.equal(typeof cached.fetched_at, 'number');
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---------------------------------------------------------------------------
// XLS-12573 — a tool that exists only in the GENERATED floor (not hand-authored
// in mcp.js) takes the LIVE inputSchema. Its baked copy is just a snapshot of
// the live one, so letting it win hid importable_entities' `include` option
// from every connector caller (gap since XLS-12533).
// ---------------------------------------------------------------------------

const LIVE_INCLUDE = {
  type: 'array',
  items: { type: 'string', enum: ['schema'] },
  description: 'Optional. ["schema"] adds each entity import schema.',
};

function liveImportableEntities() {
  return {
    name: 'importable_entities',
    category: 'shopify',
    inputSchema: {
      type: 'object',
      properties: {
        entity: { type: 'string' },
        include: LIVE_INCLUDE,
        options: { type: 'object' },
      },
    },
  };
}

test('XLS-12573: importable_entities in the connector tool list carries the live include option', () => {
  const { TOOLS } = require('../../mcp.js');
  const merged = _internal.mergeTools([liveImportableEntities()], TOOLS);
  const tool = merged.find((t) => t.name === 'importable_entities');
  assert.ok(tool, 'importable_entities must be in the merged list');
  assert.deepEqual(tool.inputSchema.properties.include, LIVE_INCLUDE);
});

test('XLS-12573: a generated-floor tool whose live schema changes shows the new schema, not the baked copy', () => {
  const { GENERATED_FLOOR_TOOLS } = require('../../generated/tool-floor.generated.js');
  const real = GENERATED_FLOOR_TOOLS.find((t) => t.name === 'shopify_ups_feed');
  const baked = [{ ...real, description: 'baked' }];
  const live = [{
    name: 'shopify_ups_feed',
    inputSchema: { type: 'object', properties: { new_arg: { type: 'string' } } },
  }];
  const merged = _internal.mergeTools(live, baked);
  assert.deepEqual(Object.keys(merged[0].inputSchema.properties), ['new_arg']);
  assert.equal(merged[0].description, 'baked', 'the baked description still fills what live omits');
});

test('XLS-12573: a hand-authored tool keeps its baked schema when live differs (file_path contract)', () => {
  const { TOOLS } = require('../../mcp.js');
  const baked = TOOLS.find((t) => t.name === 'xlsx_read');
  assert.ok(baked && baked.inputSchema, 'xlsx_read is hand-authored in mcp.js');
  const live = [{
    name: 'xlsx_read',
    inputSchema: { type: 'object', properties: { file_b64: { type: 'string' } }, required: ['file_b64'] },
  }];
  const merged = _internal.mergeTools(live, TOOLS);
  const tool = merged.find((t) => t.name === 'xlsx_read');
  assert.deepEqual(tool.inputSchema, baked.inputSchema);
});

test('XLS-12573: a generated-floor tool whose live entry has no inputSchema keeps the baked one', () => {
  const { TOOLS } = require('../../mcp.js');
  const merged = _internal.mergeTools([{ name: 'importable_entities', category: 'shopify' }], TOOLS);
  const tool = merged.find((t) => t.name === 'importable_entities');
  assert.equal(typeof tool.inputSchema, 'object');
  assert.ok(tool.inputSchema.properties.entity, 'baked schema fills in when live omits it');
});

test('XLS-12573: a generated-floor tool whose live entry sends inputSchema null keeps the baked one', () => {
  const { TOOLS } = require('../../mcp.js');
  const merged = _internal.mergeTools([{ name: 'importable_entities', category: 'shopify', inputSchema: null }], TOOLS);
  const tool = merged.find((t) => t.name === 'importable_entities');
  assert.equal(typeof tool.inputSchema, 'object');
  assert.ok(tool.inputSchema && tool.inputSchema.properties.entity, 'baked schema survives a null live schema');
});

// ---------------------------------------------------------------------------
// XLS-12573 (ruling F2/T2): one bad live entry never takes down the tool list.
// A live schema is usable only if the MCP SDK's tool-list check accepts it.
// ---------------------------------------------------------------------------

// DROPPED: an object the SDK's list check would reject; a live-only tool carrying one is
// left out. The rest are not objects at all: sanitizeForMcp already gives them the
// permissive { type: 'object' } floor, so a live-only tool stays listed (existing
// behaviour, pinned by the 'upgrade path' test in mcp-initialize.test.js).
const NOT_AN_OBJECT = new Set(['null', 'missing', 'array', 'string']);
const MALFORMED = {
  'empty object': {},
  'null': null,
  'missing': undefined,
  'array': [],
  'string': 'object',
  'type other than object': { type: 'string' },
  'properties not an object': { type: 'object', properties: 'x' },
  'properties null': { type: 'object', properties: null },
  'required a string': { type: 'object', required: 'a' },
  'required with a non-string': { type: 'object', required: [1] },
};

function captureStderr(fn) {
  const lines = [];
  const orig = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => { lines.push(String(chunk)); return true; };
  try { return { value: fn(), lines }; } finally { process.stderr.write = orig; }
}

for (const [label, bad] of Object.entries(MALFORMED)) {
  test(`XLS-12573 F2: malformed live schema (${label}) on a baked tool falls back to the baked schema and names the tool`, () => {
    const { TOOLS } = require('../../mcp.js');
    const baked = TOOLS.find((t) => t.name === 'importable_entities');
    const live = [
      { name: 'importable_entities', category: 'shopify', ...(bad === undefined ? {} : { inputSchema: bad }) },
      { name: 'csv_check', inputSchema: { type: 'object', properties: {} } },
    ];
    const { value: merged, lines } = captureStderr(() => _internal.mergeTools(live, TOOLS));
    const tool = merged.find((t) => t.name === 'importable_entities');
    assert.deepEqual(tool.inputSchema, baked.inputSchema);
    assert.ok(merged.find((t) => t.name === 'csv_check'), 'the other tools are still listed');
    assert.equal(merged.length, TOOLS.length, 'no tool lost');
    assert.ok(lines.some((l) => l.includes('importable_entities')), `one stderr line names the tool; got ${JSON.stringify(lines)}`);
  });

  test(`XLS-12573 F2: malformed live schema (${label}) on a live-only tool never breaks the list`, () => {
    const { TOOLS } = require('../../mcp.js');
    const { sanitizeForMcp } = require('../../lib/annotations');
    const live = [
      { name: 'brand_new_tool', category: 'x', ...(bad === undefined ? {} : { inputSchema: bad }) },
      { name: 'csv_check', inputSchema: { type: 'object', properties: {} } },
    ];
    const { value: merged, lines } = captureStderr(() => _internal.mergeTools(live, TOOLS));
    assert.ok(merged.find((t) => t.name === 'csv_check'), 'the other tools are still listed');
    const listed = sanitizeForMcp(merged);
    for (const t of listed) assert.equal(t.inputSchema.type, 'object', `${t.name}: every listed schema passes the SDK check`);
    if (NOT_AN_OBJECT.has(label)) {
      assert.ok(listed.some((t) => t.name === 'brand_new_tool'), 'kept with the permissive floor');
    } else {
      assert.ok(!merged.some((t) => t.name === 'brand_new_tool'), 'the unusable live-only tool is left out');
      assert.ok(lines.some((l) => l.includes('brand_new_tool')), `one stderr line names the tool; got ${JSON.stringify(lines)}`);
    }
  });
}

test('XLS-12573 F2: a usable live-only schema is kept', () => {
  const live = [{ name: 'brand_new_tool', inputSchema: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] } }];
  const merged = _internal.mergeTools(live, []);
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].inputSchema.required, ['a']);
});

// ---------------------------------------------------------------------------
// XLS-12767: a file is a path on this computer. A tool baked from the live list is shown with file_path
// (and out_path where it gives a file back), never with the packed input the live entry lists.
// ---------------------------------------------------------------------------

test('XLS-12767: a live generated-floor entry is shown with file_path, and out_path only where it is not read-only', () => {
  const { TOOLS } = require('../../mcp.js');
  const live = [
    { name: 'shopify_ups_feed', annotations: { readOnlyHint: false }, inputSchema: { type: 'object', properties: { file: { type: 'object' }, file_b64: { type: 'string' }, file_text: { type: 'string' }, options: { type: 'object' } }, required: [] } },
    { name: 'csv_check', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { file: { type: 'object' }, file_b64: { type: 'string' } }, required: ['file_b64'] } },
  ];
  const merged = _internal.mergeTools(live, TOOLS);
  const ups = merged.find((t) => t.name === 'shopify_ups_feed').inputSchema;
  const chk = merged.find((t) => t.name === 'csv_check').inputSchema;
  for (const s of [ups, chk]) {
    assert.ok('file_path' in s.properties, 'file_path is shown');
    assert.ok(!('file_b64' in s.properties) && !('file' in s.properties), 'no packed input is shown');
  }
  assert.ok('file_text' in ups.properties, 'what the service lists besides the file stays');
  assert.ok('out_path' in ups.properties, 'a tool that gives a file back shows out_path');
  assert.ok(!('out_path' in chk.properties), 'a read-only tool does not');
  assert.deepEqual(chk.required, ['file_path'], 'a required file is required by its path');
});
