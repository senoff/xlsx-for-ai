'use strict';

/**
 * XLS-12795, plan test 1: the matrix. Every tool x 22 ways an AI might spell a save place or a local file x top level,
 * inside `options`, and nested in the tool's own data, over the real mcp.js, with the built-in list and with the
 * committed copy of the live list. A private folder and file name sit in the value; the recorded requests must hold
 * neither (the file name alone may travel only under `filename`, which is sent on purpose, folder cut off).
 * Calls the check refuses are fine; a call that leaks is not. Every call must be answered.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { door, SAVE_DIR, LIVE } = require('./helpers/args-door');
const { makeFile } = require('./helpers/run-package');
const { ROWS, ALL } = require('./helpers/tool-rows');

const NAMES = ['out_path', 'Out_Path', 'OUT_PATH', 'outPath', 'out-path', 'output_path', 'outputPath', 'output', 'save_to', 'saveAs', 'destination', 'dest_folder',
  'where_to_put_it', 'filePath', 'File_Path', 'file_path', 'localFile', 'input', 'file_url', 'file_handle', 'filename', 'colour'];
const POSITIONS = ['top', 'options', 'nested'];

function plan(dir, file) {
  const jobs = [];
  for (const t of ALL) {
    const p = t.inputSchema.properties || {};
    let row = ROWS[t.name]; if (typeof row === 'function') row = row(dir); row = { ...(row || {}) };
    if (t.name === 'xlsx_write') row.spec = { sheets: [{ name: 'a', cells: [] }] };
    if ('snapshot_b64' in p) row.snapshot_b64 = 'e30=';
    if ('workbook_handle' in p) row.workbook_handle = 'h';
    if ('session_id' in p) { row.session_id = 's'; row.validations = []; }
    if ('ner_job_id' in p) row.ner_job_id = 'j';
    const inputs = [];
    if ('file_path_a' in p) inputs.push({ file_path_a: file, file_path_b: file });
    else if ('file_path' in p || 'file_b64' in p) inputs.push({ file_path: file });
    else inputs.push({});
    if ('file_b64' in p && !/^xlsx_(list|read)/.test(t.name)) inputs.push({ file_text: 'id\n1\n', file_name: 'x.csv' });
    for (const inp of inputs) for (const k of NAMES) for (const pos of POSITIONS) jobs.push({ tool: t.name, row, inp, k, pos });
  }
  return jobs;
}

function build(job, value) {
  const a = JSON.parse(JSON.stringify({ ...job.row, ...job.inp }));
  if (job.pos === 'top') { if (job.k in a) return null; a[job.k] = value; }
  else if (job.pos === 'options') a.options = { ...(a.options || {}), [job.k]: value };
  else {
    const o = Object.keys(a).find((x) => a[x] && typeof a[x] === 'object' && x !== 'options' && (Array.isArray(a[x]) ? typeof a[x][0] === 'object' : true));
    if (!o) return null;
    (Array.isArray(a[o]) ? a[o][0] : a[o])[job.k] = value;
  }
  return a;
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const j = i++; await fn(items[j], j); } }));
}

// BREAK: skip the check; skip `options`; skip nested data; or a name list that misses a spelling (tried: only out_path and file_path).
for (const [label, live] of [['built-in list', false], ['live list', true]]) {
  test(`plan 1: the matrix, ${label}: no folder and no private file name in any recorded request, every call answered`, { timeout: 600000 }, async () => {
    assert.equal(ALL.length, 77, 'the tool list the matrix walks');
    assert.equal(LIVE.length, 77);
    await door(async (c) => {
      const file = makeFile(c.dir, 'in.csv', 'matrix').path;
      const jobs = plan(c.dir, file).map((j, id) => ({ ...j, id, value: `${SAVE_DIR}/acme-secret-${id}.xlsx` }));
      let calls = 0; const unanswered = []; const byId = new Map();
      await pool(jobs, 12, async (j) => {
        const args = build(j, j.value); if (!args) return;
        byId.set(j.id, j); calls++;
        try { await c.call(j.tool, args); } catch (e) { unanswered.push(`${j.tool} ${j.pos}:${j.k}: ${e.message}`); }
      });
      assert.ok(calls > 4000, `the matrix ran ${calls} calls`);
      assert.deepEqual(unanswered.slice(0, 5), [], 'every call is answered');
      const leaks = new Set();
      for (const r of c.stub.state.requests) {
        const text = r.text || '';
        if (/jane-private/.test(text)) { const m = /acme-secret-(\d+)/.exec(text); leaks.add(m ? `${byId.get(+m[1]).tool} ${byId.get(+m[1]).pos}:${byId.get(+m[1]).k} (folder)` : 'folder without id'); }
        for (const m of text.matchAll(/acme-secret-(\d+)/g)) { const j = byId.get(+m[1]); if (j && j.k !== 'filename') leaks.add(`${j.tool} ${j.pos}:${j.k}`); }
      }
      assert.deepEqual([...leaks].slice(0, 12), [], `${leaks.size} calls leaked a private place (first 12 shown)`);
    }, { live });
  });
}
