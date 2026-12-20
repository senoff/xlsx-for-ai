'use strict';

/**
 * XLS-12795: what may leave the computer. Real mcp.js over stdio against the recording stand-in server; every
 * test reads the requests that were recorded (and the words the person gets), never an inner function.
 * Plan: plan-12767-reset.md tests 2-9, plus the four blocking points and the smaller fixes of its review.
 * Each test says the BREAK it guards against. Both tool lists run: the built-in one, and a committed copy of the
 * live one (helpers/live-tools.json). Made-up names only.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { door, SAVE, SAVE_DIR, toolCalls, everything, leaked, body, textOf } = require('./helpers/args-door');
const { makeFile } = require('./helpers/run-package');

const RESULT = Buffer.from([0x50, 0x4b, 3, 4, 0xff, 0, 0x80, 0x7f, 1, 2, 3]);
const SPEC = { sheets: [{ name: 'S', cells: [{ address: 'A1', value: 1 }] }] };
const LISTS = [['built-in list', false], ['live list', true]];
// Every request the call made, besides the list fetched at start-up.
const sentAny = (stub) => stub.state.requests.filter((r) => !r.url.startsWith('/api/v1/tools/list'));
const nothingSent = (c, label) => { assert.equal(sentAny(c.stub).length, 0, `${label}: something was sent: ${sentAny(c.stub).map((r) => r.url)}`); assert.deepEqual(leaked(c.stub), [], label); };
const inFile = (c) => makeFile(c.dir, 'in.csv', 'args').path;
const each = (fn) => { for (const [label, live] of LISTS) test(`${fn.title} (${label})`, () => fn.run(live)); };
const T = (title, run) => each({ title, run });

// ---- plan 2: another spelling of out_path is taken as out_path ----------------------------------------------------

// BREAK: the names are not folded (case, underscores, dashes); or a name inside `options` is not lifted to the top.
T('plan 2: outPath, Out_Path, OUT_PATH, out-path and options.out_path all save the file where it was asked, and none is sent', async (live) => {
  const spellings = [['outPath', null], ['Out_Path', null], ['OUT_PATH', null], ['out-path', null], ['out_path', 'options'], ['outPath', 'options']];
  await door(async (c) => {
    for (const [name, where] of spellings) {
      const out = path.join(c.dir, `saved-${name}-${where}.xlsx`);
      c.stub.reply('xlsx_convert', { file: RESULT });
      const args = { file_path: inFile(c), to: 'xlsm' };
      if (where) args.options = { [name]: out }; else args[name] = out;
      const r = await c.call('xlsx_convert', args);
      assert.notEqual(r.isError, true, `${name}/${where}: ${r.text}`);
      assert.ok(fs.existsSync(out), `${name}/${where}: nothing was saved at the asked place`);
      assert.deepEqual(fs.readFileSync(out), RESULT);
      assert.ok(r.text.includes(`File saved to: ${out}`), `${name}/${where}: the result does not say where it saved`);
    }
    for (const t of toolCalls(c.stub)) assert.ok(!/out.?path/i.test(JSON.stringify(t.body)), `a save place name was sent: ${JSON.stringify(t.body)}`);
    assert.ok(!everything(c.stub).includes(c.dir.replace(/\/[^/]*$/, '') + '/saved-'), 'a save place was sent');
  }, { live });
});

// ---- plan 3: a name the tool does not list that means a place is refused, nothing at all is sent -------------------

// BREAK: the refusal is turned into "leave it out and run" (the call then goes out with the file's upload link).
T('plan 3: output_path, save_to, saveAs, options.output_path: the exact sentence, no request at all (not even an upload link)', async (live) => {
  await door(async (c) => {
    for (const [args, label] of [
      [{ output_path: SAVE }, 'output_path'], [{ save_to: SAVE }, 'save_to'], [{ saveAs: SAVE }, 'saveAs'],
      [{ options: { output_path: SAVE } }, 'options.output_path'],
    ]) {
      const r = await c.call('xlsx_convert', { file_path: inFile(c), to: 'xlsm', ...args });
      assert.equal(r.isError, true, label);
      assert.equal(r.text, `"${label}" is not an argument of xlsx_convert, so nothing was sent. The file to open goes in file_path. The place to save goes in out_path.`);
      nothingSent(c, label);
    }
  }, { live });
});

// BREAK: out_path and outPath together are no longer refused as the unlisted spelling.
T('plan 3: out_path and outPath together are refused as output_path is (the reader cannot tell which one is meant)', async (live) => {
  await door(async (c) => {
    const r = await c.call('xlsx_convert', { file_path: inFile(c), to: 'xlsm', out_path: `${SAVE_DIR}/one.xlsx`, outPath: `${SAVE_DIR}/two.xlsx` });
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, /^"outPath" is not an argument of xlsx_convert, so nothing was sent\./);
    nothingSent(c, 'both');
  }, { live });
});

// BREAK: the refusal for a nested name is dropped (spec data is never trimmed, but a save place inside it must stop).
T('plan 3: a save place inside an xlsx_write spec is refused in the plan\'s words, and the review\'s fix names base_file_path', async (live) => {
  await door(async (c) => {
    const r = await c.call('xlsx_write', { spec: { ...SPEC, out_path: SAVE } });
    assert.equal(r.isError, true);
    assert.match(r.text, /^"spec\.out_path" is not an argument of xlsx_write, so nothing was sent\. /);
    assert.ok(r.text.includes('The place to save goes in out_path.'));
    assert.match(r.text, /base_file_path/, 'review: the refusal for xlsx_write names base_file_path');
    nothingSent(c, 'spec.out_path');
  }, { live });
});

// BREAK: the refusal words for xlsx_diff stop naming its two files.
T('review smaller: the refusal for xlsx_diff names file_path_a and file_path_b', async (live) => {
  await door(async (c) => {
    const a = inFile(c);
    const r = await c.call('xlsx_diff', { file_path_a: a, file_path_b: a, output_path: SAVE });
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, /file_path_a/); assert.match(r.text, /file_path_b/);
    nothingSent(c, 'diff');
  }, { live });
});

// ---- plan 4: a harmless extra is left out, the call runs, it is named once -----------------------------------------

// BREAK: the note is off (nobody is told); or the name is still sent.
T('plan 4: colour: 1 runs, is not sent, and is named once; options.sheet is used', async (live) => {
  await door(async (c) => {
    const r = await c.call('xlsx_read', { file_path: inFile(c), colour: 1, options: { sheet: 'S', maxRows: 3 } });
    assert.notEqual(r.isError, true, r.text);
    assert.equal((r.text.match(/Not used:/g) || []).length, 1, 'one note');
    assert.match(r.text, /Not used: colour, options\.maxRows\./);
    const b = body(c.stub, 'xlsx_read');
    assert.ok(!('colour' in b) && !('maxRows' in (b.options || {})), `an unlisted name was sent: ${JSON.stringify(b)}`);
    assert.equal(b.options.sheet, 'S', 'options.sheet reaches the request (today it is silently lost)');
    assert.deepEqual(leaked(c.stub), []);
  }, { live });
});

// BREAK: the note's wording or its list of argument names changes without the plan.
test('plan 4: the note says which names the tool takes (the plan\'s sentence)', async () => {
  await door(async (c) => {
    const r = await c.call('xlsx_read', { file_path: inFile(c), options: { sheet: 'S', maxRows: 3 } });
    assert.ok(r.text.includes('Not used: options.maxRows. xlsx_read takes file_path, format, sheet, evaluate.'), r.text);
  });
});

// ---- plan 5: the 22 settings the built-in list hid now reach the request, where the service reads them ---------------

const SETTINGS = [];
for (const t of ['xlsx_charts', 'xlsx_comments', 'xlsx_conditional_formats', 'xlsx_hyperlinks', 'xlsx_images', 'xlsx_merged_cells', 'xlsx_styles']) SETTINGS.push([t, 'limit', 7, 'top']);
SETTINGS.push(['xlsx_schema', 'range', 'A1:B2', 'top']);
for (const [k, v] of [['mode', 'pii'], ['strip_comments', true], ['strip_formulas', true], ['strip_macros', true], ['strip_metadata', true]]) SETTINGS.push(['xlsx_redact', k, v, 'top']);
for (const [k, v] of [['auto_accept_above', 0.9], ['column_roles', { B: 'date' }], ['date_ratio_threshold', 0.5], ['dedup_compare_columns', ['A', 'Vendor']], ['dedup_ignore_case', true],
  ['identity_uniqueness_threshold', 0.8], ['impute_fixed_value', 3], ['impute_strategy', 'median'], ['numeric_ratio_threshold', 0.7]]) SETTINGS.push(['xlsx_data_clean', k, v, 'options']);

// BREAK: one name is dropped from the built-in list (that call says "Not used" and sends nothing); and, for `range`,
// the relay forgets it (the schema lists it but the call never carries it).
T('plan 5: each of the 22 added settings arrives in the request, in options, unchanged, with no "Not used" note', async (live) => {
  assert.equal(SETTINGS.length, 22);
  await door(async (c) => {
    for (const [tool, name, value, where] of SETTINGS) {
      const args = { file_path: inFile(c) };
      if (where === 'top') args[name] = value; else args.options = { [name]: value };
      if (tool === 'xlsx_redact') args.out_path = path.join(c.dir, 'r.xlsx');
      if (tool === 'xlsx_data_clean') args.mode = 'diagnose';
      const r = await c.call(tool, args);
      assert.notEqual(r.isError, true, `${tool}.${name}: ${r.text}`);
      assert.doesNotMatch(r.text, /Not used/, `${tool}.${name}`);
      assert.deepEqual((body(c.stub, tool).options || {})[name], value, `${tool}.${name} did not arrive in options`);
    }
  }, { live });
});

// BREAK: source_platform is not lifted out of options to where the service reads it.
T('plan 5: options.source_platform on shopify_collections_import arrives where the service reads it (top level)', async (live) => {
  await door(async (c) => {
    const r = await c.call('shopify_collections_import', { file_path: inFile(c), options: { source_platform: 'woocommerce' } });
    assert.notEqual(r.isError, true, r.text);
    assert.doesNotMatch(r.text, /Not used/);
    assert.equal(body(c.stub, 'shopify_collections_import').source_platform, 'woocommerce');
  }, { live });
});

// ---- plan 6: the tool's own data is never changed ------------------------------------------------------------------

const FULL_SPEC = {
  sheets: [{
    name: 'Q1/Q2', freeze: 'B2', merges: ['A1:C1'], columns: [{ index: 1, width: 18 }],
    cells: [
      { address: 'A1', value: 'Item', style: { bold: true, fill: 'FFEEEE', border: { top: { style: 'thin' } }, numFmt: '0.00%' } },
      { address: 'A2', value: '12/20' }, { address: 'A3', value: 'https://example.test/a/b.csv?x=1&y=2' },
      { address: 'A4', value: '/data/exports/q1.csv' }, { address: 'A5', value: '^[A-Z]{2}\\d+/\\d+$' },
      { address: 'B1', formula: 'SUM(B2:B4)', value: 6 },
      { address: 'B2', value: 2, comment: { text: 'see master.xlsx', author: 'a' }, hyperlink: { target: 'https://example.test/x', tooltip: 'go' } },
    ],
    conditionalFormats: [{ ref: 'B2:B4', type: 'cellIs', operator: 'greaterThan', formulae: ['1'], color: 'FF0000' }],
    dataValidations: [{ ref: 'C2:C9', type: 'list', formula1: '"Q1/Q2,12/20"', prompt: 'Pick from regions.csv' }],
  }],
};

// BREAK: nested data is cut down to the names the list shows (about 50 names would be lost).
T('plan 6: a full xlsx_write spec (style, freeze, merges, columns, notes, links, a path and a URL as values) arrives byte for byte', async (live) => {
  await door(async (c) => {
    const r = await c.call('xlsx_write', { spec: FULL_SPEC });
    assert.notEqual(r.isError, true, r.text);
    assert.doesNotMatch(r.text, /Not used/);
    assert.equal(JSON.stringify(body(c.stub, 'xlsx_write').spec), JSON.stringify(FULL_SPEC));
  }, { live });
});

// BREAK: the check reads cure_params / category_map names and refuses a working call.
T('plan 6: cure_params (mapping, from/to prefixes) and an eBay category_map named Destination arrive byte for byte', async (live) => {
  await door(async (c) => {
    const cure = { mapping: { 'Old Sheet': 'New Sheet' }, from: '/mnt/old/', to: '/mnt/new/' };
    let r = await c.call('xlsx_healer_cure', { file_path: inFile(c), operation: 'repoint_links', cure_params: cure });
    assert.notEqual(r.isError, true, r.text);
    assert.equal(JSON.stringify(body(c.stub, 'xlsx_healer_cure').cure_params), JSON.stringify(cure));
    const cat = { Destination: '1234', 'Shirts/Tops': '5678', Folder: '90' };
    r = await c.call('shopify_ebay_feed', { file_path: inFile(c), category_map: cat, options: {} });
    assert.notEqual(r.isError, true, r.text);
    assert.equal(JSON.stringify(body(c.stub, 'shopify_ebay_feed').category_map), JSON.stringify(cat));
  }, { live });
});

// BREAK (false refusals): a URL, a formula, "Q1/Q2", 12/20, a regular expression or a bare file name at the end of a
// text is read as a place on this computer.
T('review 2 + plan 6: URLs, formulas, Q1/Q2, 12/20, a regular expression and a text ending in a file name all go through', async (live) => {
  await door(async (c) => {
    const f = inFile(c);
    const cases = [
      ['xlsx_eval', { formulas: ['IF(A1="a/b",1,0)', 'SUM(1,2)/3'] }, 'formulas'],
      ['xlsx_filter', { predicates: [{ column: 'id', op: 'regex', value: '^\\d{4}/\\d{2}$' }, { column: 'n', op: 'eq', value: 'https://example.test/a.csv' }] }, 'predicates'],
      ['xlsx_post_slack', { channel: 'C1', slack_token: 'xoxb-test', message: 'see Q1/Q2 and 12/20 in master.xlsx' }, 'message'],
      ['xlsx_session_set_validations', { session_id: 's1', validations: [{ ref: 'A1:A5', type: 'list', prompt: 'Pick from regions.csv', error: 'Open sales.xlsx' }] }, 'validations'],
      ['xlsx_intake_rows', { target_schema: { fields: [{ name: 'sku', description: 'SKU as in master.xlsx' }] } }, 'target_schema'],
    ];
    for (const [tool, args, key] of cases) {
      const r = await c.call(tool, tool === 'xlsx_session_set_validations' ? args : { file_path: f, ...args });
      assert.notEqual(r.isError, true, `${tool}: ${r.text}`);
      assert.equal(JSON.stringify(body(c.stub, tool)[key]), JSON.stringify(args[key]), `${tool}.${key} changed`);
    }
    for (const sheet of ['Q1/Q2', '12/20', '=A1/B1']) {
      const r = await c.call('xlsx_read', { file_path: f, sheet });
      assert.notEqual(r.isError, true, `${sheet}: ${r.text}`);
      assert.equal(body(c.stub, 'xlsx_read').options.sheet, sheet);
    }
    // An app's own extra with a file name at the end is left out and named; it is not a refusal.
    const r = await c.call('xlsx_read', { file_path: f, explanation: 'Open sales.xlsx' });
    assert.notEqual(r.isError, true, r.text);
    assert.match(r.text, /Not used: explanation/);
    assert.ok(!JSON.stringify(body(c.stub, 'xlsx_read')).includes('sales.xlsx'));
    assert.deepEqual(leaked(c.stub), []);
  }, { live });
});

// BREAK: "Path!A" (a sheet named Path) is read as a place; the keys of column_roles are the caller's own.
// (Needs the built-in list to show column_roles with additionalProperties, as the live list does.)
T('review smaller: column_roles {"Path!A": "date"} is not refused (the keys are the caller\'s own sheet and column)', async (live) => {
  await door(async (c) => {
    const roles = { 'Path!A': 'date', 'Folder!B': 'free_text' };
    const r = await c.call('xlsx_data_clean', { file_path: inFile(c), mode: 'diagnose', options: { column_roles: roles } });
    assert.notEqual(r.isError, true, r.text);
    assert.deepEqual(body(c.stub, 'xlsx_data_clean').options.column_roles, roles);
  }, { live });
});

// BREAK: the words "export_as" / "output_as" are read as a save place (they hold a format, not a place).
T('review smaller: export_as: "json" and output_as: "json" are extras, not save places: the call runs and they are named', async (live) => {
  await door(async (c) => {
    const r = await c.call('xlsx_read', { file_path: inFile(c), export_as: 'json', output_as: 'json' });
    assert.notEqual(r.isError, true, r.text);
    assert.match(r.text, /Not used: export_as, output_as/);
    assert.doesNotMatch(r.text, /place to save|nothing was sent/);
  }, { live });
});

// ---- plan 7 + review 1: file_url, handles, filename ---------------------------------------------------------------

const NOT_LINKS = [
  `${SAVE}`, 'Documents/clients/acme', '$HOME/clients/acme.xlsx', 'sandbox:/mnt/user-data/acme.xlsx', `"${SAVE}"`, `file://${SAVE}`, '~/clients/acme.csv', 'C:\\Users\\jane-private\\acme.xlsx', [SAVE], '  /home/jane-private/clients/x',
];

// BREAK: the file_url line is removed, or it only looks for "/" at the start.
T('plan 7 + review 1: file_url that is not a web link (folder, $HOME, sandbox:, quoted, a list, x.com/a.csv) is refused, nothing sent', async (live) => {
  await door(async (c) => {
    for (const v of [...NOT_LINKS, 'x.com/a.csv']) {
      const r = await c.call('shopify_products_import', { file_url: v });
      assert.equal(r.isError, true, `file_url ${JSON.stringify(v)} went out`);
      assert.match(r.text, /file_url takes a web link that starts with https:\/\//, JSON.stringify(v));
      nothingSent(c, JSON.stringify(v));
    }
  }, { live });
});

// BREAK (false refusal): file_url that is a web link is refused or changed.
T('plan 7: a web link in file_url reaches the request unchanged', async (live) => {
  await door(async (c) => {
    const u = 'https://files.invalid/some folder/Q1-Q2%2012-20.csv?x=1&y=2#top';
    const r = await c.call('shopify_products_import', { file_url: u });
    assert.notEqual(r.isError, true, r.text);
    assert.equal(body(c.stub, 'shopify_products_import').file_url, u);
  }, { live });
});

// BREAK: the handle check is removed, or looks only for a path that starts with "/".
T('plan 7 + review 1: file_handle and workbook_handle that hold a slash or a path are refused, nothing sent; a real handle still works', async (live) => {
  await door(async (c) => {
    for (const v of ['Documents/clients/acme', SAVE, '../x', 'C:\\acme.xlsx', 'a\\b', ['h1']]) {
      let r = await c.call('shopify_products_import', { file_handle: v });
      assert.equal(r.isError, true, `file_handle ${JSON.stringify(v)} went out`);
      assert.match(r.text, /file_handle/);
      nothingSent(c, `file_handle ${JSON.stringify(v)}`);
      r = await c.call('xlsx_read_handle', { workbook_handle: v });
      assert.equal(r.isError, true, `workbook_handle ${JSON.stringify(v)} went out`);
      assert.match(r.text, /workbook_handle/);
      nothingSent(c, `workbook_handle ${JSON.stringify(v)}`);
    }
    c.stub.state.handles.set('fh_known_1', { size: 1, sha: 'x' });
    const r = await c.call('shopify_products_import', { file_handle: 'fh_known_1' });
    assert.notEqual(r.isError, true, r.text);
    assert.equal(body(c.stub, 'shopify_products_import').file_handle, 'fh_known_1');
  }, { live });
});

// BREAK: the message for xlsx_intake_rows `output` with a path says "output is not an argument" (it is one).
T('review smaller: xlsx_intake_rows output with a path says output takes rows or rows_handle', async (live) => {
  await door(async (c) => {
    const r = await c.call('xlsx_intake_rows', { file_path: inFile(c), output: SAVE });
    assert.equal(r.isError, true);
    assert.ok(r.text.includes('"output" takes rows or rows_handle.'), r.text);
    assert.doesNotMatch(r.text, /"output" is not an argument/);
    nothingSent(c, 'output');
    const ok = await c.call('xlsx_intake_rows', { file_path: inFile(c), output: 'rows_handle' });
    assert.notEqual(ok.isError, true, ok.text);
    assert.equal(body(c.stub, 'xlsx_intake_rows').output, 'rows_handle');
  }, { live });
});

// BREAK: filename / file_name keep their folder, or are no longer sent.
T('plan 7: filename and file_name lose their folder and are sent as the file name only', async (live) => {
  await door(async (c) => {
    let r = await c.call('xlsx_post_slack', { file_path: inFile(c), channel: 'C1', slack_token: 'xoxb-test', filename: '/home/jane-private/clients/report.xlsx' });
    assert.notEqual(r.isError, true, r.text);
    assert.equal(body(c.stub, 'xlsx_post_slack').filename, 'report.xlsx');
    r = await c.call('shopify_products_import', { file_text: 'Handle,Title\nh1,t1\n', file_name: 'C:\\Users\\jane-private\\products.csv' });
    assert.notEqual(r.isError, true, r.text);
    assert.equal(body(c.stub, 'shopify_products_import').file_name, 'products.csv');
    assert.deepEqual(leaked(c.stub), []);
  }, { live });
});

// ---- plan 8, 9 ------------------------------------------------------------------------------------------------------

// BREAK: an empty `options` is dropped (shopify_ebay_feed requires it; the first prototype lost it).
T('plan 8: options: {} still goes', async (live) => {
  await door(async (c) => {
    const r = await c.call('shopify_ebay_feed', { file_path: inFile(c), category_map: {}, options: {} });
    assert.notEqual(r.isError, true, r.text);
    assert.deepEqual(body(c.stub, 'shopify_ebay_feed').options, {});
  }, { live });
});

// BREAK: the built-in list is always used (a newer argument is dropped even when the live list shows it).
test('plan 9: an argument only the live list has is sent once the live list is served; offline it is named, not sent', async () => {
  const run = (live) => door(async (c) => {
    const r = await c.call('shopify_products_import', { file_path: inFile(c), zz_new_setting: 'v1' });
    return { r, b: body(c.stub, 'shopify_products_import') };
  }, { live });
  const offline = await run(false);
  assert.notEqual(offline.r.isError, true, offline.r.text);
  assert.match(offline.r.text, /Not used: zz_new_setting/);
  assert.ok(!('zz_new_setting' in offline.b));
  const { LIVE } = require('./helpers/args-door');
  const mod = JSON.parse(JSON.stringify(LIVE));
  const t = mod.find((x) => x.name === 'shopify_products_import');
  t.inputSchema.properties.zz_new_setting = { type: 'string' };
  const stub = await require('./helpers/upload-stub').startUploadStub();
  try {
    stub.cfg.catalog = mod;
    const { withMcp } = require('./helpers/run-package');
    await withMcp(stub, async (c) => {
      const before = JSON.stringify((await c.rpc('tools/list', {})).result.tools);
      for (let i = 0; i < 100 && JSON.stringify((await c.rpc('tools/list', {})).result.tools) === before; i++) await new Promise((r) => setTimeout(r, 100));
      const r = await c.call('shopify_products_import', { file_path: inFile({ dir: c.dir }), zz_new_setting: 'v1' });
      assert.notEqual(r.isError, true, r.text);
      assert.doesNotMatch(r.text, /Not used/);
      assert.equal(body(stub, 'shopify_products_import').zz_new_setting, 'v1');
    });
  } finally { await stub.close(); }
});

// ---- review blocking 1: a place hidden where the first check does not look -----------------------------------------

// BREAK: the spec file's contents are not checked after it is read.
T('review 1: out_path or folder inside a spec_path file is refused, nothing sent; a clean spec file is sent unchanged', async (live) => {
  await door(async (c) => {
    for (const bad of [{ ...SPEC, out_path: SAVE }, { ...SPEC, folder: SAVE_DIR }, { ...SPEC, options: { folder: SAVE_DIR } }]) {
      const p = path.join(c.dir, 'spec-bad.json');
      fs.writeFileSync(p, JSON.stringify(bad));
      const r = await c.call('xlsx_write', { spec_path: p });
      assert.equal(r.isError, true, `a spec file holding ${Object.keys(bad).join()} went out`);
      assert.match(r.text, /in the spec file is not part of a spec, so nothing was sent/);
      assert.ok(r.text.includes('The place to save goes in out_path.'));
      nothingSent(c, 'spec_path');
    }
    const ok = path.join(c.dir, 'spec-ok.json');
    fs.writeFileSync(ok, JSON.stringify(FULL_SPEC));
    const r = await c.call('xlsx_write', { spec_path: ok });
    assert.notEqual(r.isError, true, r.text);
    assert.equal(JSON.stringify(body(c.stub, 'xlsx_write').spec), JSON.stringify(FULL_SPEC));
  }, { live });
});

// BREAK: text given for an object or a list is passed on without being read.
T('review 1: spec and predicates sent as JSON text with out_path inside are refused; the same text without it arrives equal', async (live) => {
  await door(async (c) => {
    let r = await c.call('xlsx_write', { spec: JSON.stringify({ ...SPEC, out_path: SAVE }) });
    assert.equal(r.isError, true, 'a spec as text with out_path inside went out');
    nothingSent(c, 'spec text');
    r = await c.call('xlsx_filter', { file_path: inFile(c), predicates: JSON.stringify([{ column: 'id', op: 'eq', value: 1, out_path: SAVE }]) });
    assert.equal(r.isError, true, 'predicates as text with out_path inside went out');
    nothingSent(c, 'predicates text');
    r = await c.call('xlsx_write', { spec: JSON.stringify(FULL_SPEC) });
    assert.notEqual(r.isError, true, r.text);
    const sent = body(c.stub, 'xlsx_write').spec;
    assert.equal(JSON.stringify(typeof sent === 'string' ? JSON.parse(sent) : sent), JSON.stringify(FULL_SPEC));
  }, { live });
});

// BREAK: folder, directory and dir are not place names; or strings inside a list are not looked at.
T('review 1: folder keys and paths in lists (spec.folder, spec.options.folder, cure_params.folder, spec.out_path: [path]) are refused', async (live) => {
  await door(async (c) => {
    const cases = [
      ['xlsx_write', { spec: { ...SPEC, folder: SAVE_DIR } }, 'spec.folder'],
      ['xlsx_write', { spec: { ...SPEC, options: { folder: SAVE_DIR } } }, 'spec.options.folder'],
      ['xlsx_write', { spec: { ...SPEC, directory: SAVE_DIR } }, 'spec.directory'],
      ['xlsx_write', { spec: { ...SPEC, out_path: [SAVE] } }, 'spec.out_path'],
      ['xlsx_healer_cure', { operation: 'make_standalone', cure_params: { folder: SAVE_DIR } }, 'cure_params.folder'],
    ];
    for (const [tool, extra, label] of cases) {
      const r = await c.call(tool, tool === 'xlsx_write' ? extra : { file_path: inFile(c), ...extra });
      assert.equal(r.isError, true, `${label} went out`);
      assert.ok(r.text.includes(`"${label}"`), `${label}: the refusal does not name it: ${r.text}`);
      nothingSent(c, label);
    }
  }, { live });
});

// ---- review blocking 3: a web link under another spelling of file_path, through the real door ----------------------

async function withFileServer(fn) {
  const bytes = Buffer.from('a,b\n1,2\n');
  const hits = [];
  const server = http.createServer((req, res) => { hits.push(req.url); res.writeHead(200, { 'content-type': 'text/csv' }); res.end(bytes); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${server.address().port}`, hits, crypto.createHash('sha256').update(bytes).digest('hex')); } finally { await new Promise((r) => { server.closeAllConnections(); server.close(r); }); }
}

// BREAK: withLinkCopies reads the arguments before the check (the link is not seen under filePath/options.file_path).
T('review 3: a web link under filePath, File_Path and options.file_path is fetched and read, as file_path is (over the real door)', async (live) => {
  await withFileServer(async (base, hits, sha) => {
    await door(async (c) => {
      const variants = [{ file_path: `${base}/a.csv` }, { filePath: `${base}/b.csv` }, { File_Path: `${base}/c.csv` }, { options: { file_path: `${base}/d.csv` } }];
      for (const v of variants) {
        const r = await c.call('xlsx_list_sheets', v);
        assert.notEqual(r.isError, true, `${JSON.stringify(v)}: ${r.text}`);
        assert.doesNotMatch(r.text, /not a web link|saved on this computer/i, JSON.stringify(v));
      }
      assert.equal(hits.length, 4, 'every link was fetched once');
      assert.equal(toolCalls(c.stub).length, 4);
      assert.ok(c.stub.uploadsOf(sha) >= 1, 'the bytes served are the bytes sent');
    }, { live, env: { XFA_ALLOW_PRIVATE_LINKS: '1' } });
  });
});

// BREAK: the link is fetched before the check, so a refused call still downloads.
T('review 3: a refused call downloads nothing (a link in file_path beside an unlisted save place)', async (live) => {
  await withFileServer(async (base, hits) => {
    await door(async (c) => {
      const r = await c.call('xlsx_convert', { file_path: `${base}/a.csv`, to: 'xlsm', output_path: SAVE });
      assert.equal(r.isError, true, r.text);
      assert.equal(hits.length, 0, 'the link was downloaded for a call that was refused');
      nothingSent(c, 'link + output_path');
    }, { live, env: { XFA_ALLOW_PRIVATE_LINKS: '1' } });
  });
});

// ---- the command line is not changed -------------------------------------------------------------------------------

// BREAK: the check is wired into the command line too (it builds its own requests).
test('the command line still sends its own arguments unchanged (heal --params with a from/to path)', async () => {
  const { startUploadStub } = require('./helpers/upload-stub');
  const { runCli } = require('./helpers/run-package');
  const stub = await startUploadStub();
  try {
    const f = makeFile(require('./helpers/run-package').tmpdir(), 'h.csv', 'cli');
    const r = await runCli(stub, ['heal', f.path, '--operation', 'repoint_links', '--params', JSON.stringify({ from: '/mnt/old/', to: '/mnt/new/' }), '--format', 'json']);
    assert.ok(textOf({ content: [{ text: r.stderr }] }) !== undefined);
    const call = stub.state.tools.find((t) => t.name === 'xlsx_healer_cure');
    assert.ok(call, `no call: ${r.stderr}`);
    assert.deepEqual(call.body.cure_params, { from: '/mnt/old/', to: '/mnt/new/' });
  } finally { await stub.close(); }
});
