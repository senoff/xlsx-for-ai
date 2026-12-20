'use strict';

/**
 * XLS-12767 part 1, round 2 (EPM ruling after review round 1). Real mcp.js and index.js against the
 * local stand-in (helpers/upload-stub.js, now answering as the live server does); made-up files only.
 *
 *   1  out_path (any save place, folder or file name on this computer) is in no request, for every input
 *   2  416 range_gap / 400 range_body_mismatch / 409 upload_incomplete / 410: one new link and a full resend;
 *      failing again, the plain sentence; no server words reach the person; the bad_content_range branch is gone
 *   3  printful and printify catalog imports show out_path (see also the changed test in files.test.js)
 *   +  the give-back call has a 2 s limit and also runs after a failed command; a pipe is refused in plain words
 *
 * Each test names the small code change it guards against ("BREAK") and says if it is GREEN TODAY (a guard
 * that already holds on 69e3afeb48 and must keep holding) or RED TODAY.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { startUploadStub } = require('./helpers/upload-stub');
const { withMcp, runCli, makeFile, tmpdir } = require('./helpers/run-package');

const MB = 1048576;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const RESULT = Buffer.from([0x50, 0x4b, 3, 4, 0xff, 0, 0x80, 0x7f, 1, 2, 3]);
// Words only the server speaks: none may reach the person.
const SERVER_WORDS = /Upload-Offset|HEAD the|Content-Range|have not arrived|bytes kept|range_gap|range_body_mismatch|upload_incomplete|upload_expired|bad_content_range|upload link|The body is/i;
const SENTENCE = /the file changed while it was being sent; try again when it is saved/;

async function session(fn, opts) {
  const stub = await startUploadStub();
  try { return await withMcp(stub, (c) => fn({ stub, ...c }), opts); } finally { await stub.close(); }
}
const list = (c, f) => c.call('xlsx_list_sheets', { file_path: f.path });
const toolReqs = (stub, name) => stub.state.requests.filter((r) => r.url === `/api/v1/tools/${name}`);
function keysDeep(v, out = []) {
  if (Array.isArray(v)) v.forEach((x) => keysDeep(x, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.push(k); keysDeep(x, out); }
  return out;
}
const textOf = (r) => `${r.method} ${r.url}\n${JSON.stringify(r.headers)}\n${r.text || ''}`;

// ---- point 1: no save place in any request ------------------------------------------------------------------

// Every recorded request, whole: no out_path key, no folder, no file name of the save place.
function assertNoSavePlace(stub, out, label) {
  const all = stub.state.requests.filter((r) => !r.url.startsWith('/api/v1/tools/list'));
  assert.ok(all.length > 0, `${label}: nothing was sent at all`);
  for (const r of all) {
    if (r.text) assert.ok(!keysDeep(JSON.parse(r.text)).includes('out_path'), `${label}: out_path key in ${r.url}`);
    const t = textOf(r);
    assert.ok(!t.includes(path.dirname(out)), `${label}: the save folder was sent in ${r.url}`);
    assert.ok(!t.includes(path.basename(out)), `${label}: the save file name was sent in ${r.url}`);
    assert.ok(!t.includes('out_path'), `${label}: the word out_path was sent in ${r.url}`);
  }
}

// One MCP call per input kind. The result file is saved where out_path says (a control: it stays green).
// BREAK it guards: the file-less branch of dispatchTool spreads all arguments (out_path included) into the body.
const INPUTS = {
  file_path: (c) => ['xlsx_convert', { file_path: makeFile(c.dir, 'in-private-name.csv', 'p1a').path, to: 'xlsm' }],
  file_text: () => ['shopify_products_import', { file_text: 'Handle,Title\nh1,t1\n', file_name: 'x.csv' }],
  file_url: () => ['shopify_products_import', { file_url: 'https://files.invalid/x.csv' }],
  file_handle: (c) => { c.stub.state.handles.set('fh_known', { size: 1, sha: 'x' }); return ['shopify_products_import', { file_handle: 'fh_known' }]; },
  none: () => ['printful_catalog_import', { snapshot_b64: Buffer.from('{"result":[]}').toString('base64') }],
};
for (const [kind, build] of Object.entries(INPUTS)) {
  // RED TODAY for file_text, file_url, file_handle and none (the request carries out_path); GREEN TODAY for file_path.
  test(`MCP: out_path never reaches a request, input = ${kind}`, async () => {
    await session(async (c) => {
      const out = path.join(tmpdir('xfa-save-place-'), 'jane-private-clients', `acme-${kind}.xlsx`);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      const [name, args] = build(c);
      c.stub.reply(name, { file: RESULT });
      const r = await c.call(name, { ...args, out_path: out });
      assert.notEqual(r.isError, true, r.text);
      assert.equal(toolReqs(c.stub, name).length, 1, 'the tool call was recorded once');
      assert.ok(fs.existsSync(out), 'the result is still saved where out_path says');
      assert.deepEqual(fs.readFileSync(out), RESULT);
      assertNoSavePlace(c.stub, out, kind);
    });
  });
}

// GREEN TODAY: the command line builds its own bodies. BREAK: a command that adds --out or XFA_CLEAN_OUT to its body.
test('command line: no request carries the --out path, folder or name (heal --intent, --clean, stamp, receipt)', async () => {
  const stub = await startUploadStub();
  try {
    const dir = tmpdir(); const f = makeFile(dir, 'in.csv', 'cli-p1');
    const outDir = path.join(tmpdir('xfa-save-place-'), 'jane-private-clients'); fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'checks.json'), '[]');
    for (const t of ['xlsx_healer_intent', 'xlsx_data_clean', 'xlsx_stamp', 'xlsx_receipt']) stub.reply(t, { file: RESULT, where: t === 'xlsx_healer_intent' ? 'executed' : 'meta' });
    const cases = [
      [['heal', f.path, '--intent', 'make-it-work', '--out', path.join(outDir, 'acme-h.xlsx')], {}],
      [[f.path, '--clean', '--execute'], { XFA_CLEAN_OUT: path.join(outDir, 'acme-c.xlsx') }],
      [['stamp', f.path, '--checks', path.join(dir, 'checks.json'), '--out', path.join(outDir, 'acme-s.xlsx')], {}],
      [['receipt', f.path, '--agent', 'a', '--out', path.join(outDir, 'acme-r.xlsx')], {}],
    ];
    for (const [argv, env] of cases) {
      const r = await runCli(stub, argv, { env });
      assert.equal(r.code, 0, `${argv[0]}: ${r.stderr}`);
    }
    for (const q of stub.state.requests) {
      const t = textOf(q);
      assert.ok(!t.includes(outDir) && !/acme-[hcsr]\.xlsx/.test(t) && !t.includes('out_path'), `a save place was sent in ${q.url}`);
    }
    assert.ok(stub.state.tools.length >= 4);
  } finally { await stub.close(); }
});

// The one function that runs a tool strips it, whatever the caller (the ruling's wording), so it is read at that
// door, not only through mcp.js. BREAK: runTool forwards body.out_path (as it does today on every branch).
// RED TODAY (all three).
async function viaRunTool(fn) {
  const stub = await startUploadStub();
  const keep = { api: process.env.XLSX_FOR_AI_API, cfg: process.env.XFA_CONFIG_DIR, key: process.env.XLSX_FOR_AI_KEY };
  process.env.XLSX_FOR_AI_API = stub.base; process.env.XFA_CONFIG_DIR = tmpdir(); delete process.env.XLSX_FOR_AI_KEY;
  try { return await fn(stub, require('../../lib/files').runTool); } finally {
    for (const [k, v] of [['XLSX_FOR_AI_API', keep.api], ['XFA_CONFIG_DIR', keep.cfg], ['XLSX_FOR_AI_KEY', keep.key]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await stub.close();
  }
}
const SAVE = path.join(tmpdir('xfa-save-place-'), 'jane-private-clients', 'acme-door.xlsx');
for (const [kind, body] of [
  ['a file by path', () => ({ file_path: makeFile(tmpdir(), 'door-in.csv', 'door').path, to: 'xlsm', out_path: SAVE })],
  ['text and no path', () => ({ file_text: 'a,b\n1,2\n', file_name: 'x.csv', out_path: SAVE })],
  ['no file at all', () => ({ snapshot_b64: 'e30=', out_path: SAVE })],
]) {
  test(`runTool itself takes out_path out of the request: ${kind}`, async () => {
    await viaRunTool(async (stub, runTool) => {
      await runTool('xlsx_convert', body()).catch(() => {});
      assertNoSavePlace(stub, SAVE, kind);
    });
  });
}

// ---- point 2: the stub speaks as the server does; the person never reads server words ---------------------------

// GREEN TODAY: pins the corrected stub to the live server's bodies (src/mcp/upload-link.ts lines 1140, 1215, 1232).
test('the stub answers a gap with 416 range_gap and a short part with 400 range_body_mismatch, in the server\'s words', async () => {
  const stub = await startUploadStub();
  try {
    const link = await (await fetch(`${stub.base}/api/v1/tools/xlsx_upload_link`, { method: 'POST', body: '{}' })).json();
    const url = link._meta.upload_url;
    const put = (range, n) => fetch(url, { method: 'PUT', headers: { 'Content-Range': range }, body: Buffer.alloc(n, 1) });
    const hint = 'HEAD the upload link to read Upload-Offset, then send from there.';
    let r = await put('bytes 100-199/1000', 100);
    assert.equal(r.status, 416); assert.equal(r.headers.get('upload-offset'), '0');
    assert.deepEqual(await r.json(), { error: 'range_gap', message: `Bytes before 100 have not arrived. ${hint}`, offset: 0 });
    r = await put('bytes 0-99/1000', 60);
    assert.equal(r.status, 400); assert.equal(r.headers.get('upload-offset'), '60');
    assert.deepEqual(await r.json(), { error: 'range_body_mismatch', message: `The body is shorter than its Content-Range; 60 bytes kept. ${hint}`, offset: 60 });
    r = await put('bytes 60-99/1000', 50);
    assert.equal(r.status, 400);
    assert.equal((await r.json()).message, 'The body is longer than its Content-Range.');
  } finally { await stub.close(); }
});

const shrink = (f, by) => () => fs.truncateSync(f.path, fs.statSync(f.path).size - by);

// A file that gets shorter while it is sent: the part is short, the server says 400 range_body_mismatch.
// RED TODAY. BREAK: the client shows the server's message (status < 500 -> fail(message)) in place of one new link.
test('a file that shrinks while it is sent: one new link, a full resend of the file as it is now, no server words', async () => {
  await session(async (c) => {
    const f = makeFile(c.dir, 'big.csv', 'shrink-once', 20 * MB);
    c.stub.cfg.onPut = (n) => { if (n === 1) fs.truncateSync(f.path, 12 * MB); };
    const r = await list(c, f);
    assert.doesNotMatch(r.text, SERVER_WORDS);
    assert.notEqual(r.isError, true, r.text);
    assert.equal(c.stub.state.links.length, 2, 'exactly one new link');
    assert.equal(c.stub.state.tools.length, 1);
    assert.equal(c.stub.state.tools[0].resolved[0].sha, sha(fs.readFileSync(f.path)), 'the call used the file as it is now');
    assert.equal(c.stub.state.tools[0].resolved[0].size, 12 * MB);
  });
});

// RED TODAY. BREAK: no limit on the new links (a third link) or the server's words in the last error.
test('a file that shrinks again on the second try: the plain sentence, one new link only, nothing called', async () => {
  await session(async (c) => {
    const f = makeFile(c.dir, 'big.csv', 'shrink-twice', 20 * MB);
    c.stub.cfg.onPut = () => shrink(f, 3 * MB)();
    const r = await list(c, f);
    assert.equal(r.isError, true);
    assert.match(r.text, SENTENCE);
    assert.doesNotMatch(r.text, SERVER_WORDS);
    assert.equal(c.stub.state.links.length, 2, 'one new link, not a third');
    assert.equal(c.stub.state.tools.length, 0, 'a half-sent file is never used');
  });
});

// Parts lost on the server: the next part starts past the offset, the server says 416 range_gap.
// RED TODAY. BREAK: the 416 answer is shown as is (status < 500), or retried on the same link.
test('parts lost on the server (416 range_gap): one new link and a full resend from byte 0, no server words', async () => {
  await session(async (c) => {
    const f = makeFile(c.dir, 'big.csv', 'gap-once', 20 * MB);
    c.stub.cfg.onPut = (n, u) => { if (n === 1) { u.offset = 0; u.hash = crypto.createHash('sha256'); } };
    const r = await list(c, f);
    assert.doesNotMatch(r.text, SERVER_WORDS);
    assert.notEqual(r.isError, true, r.text);
    assert.equal(c.stub.state.links.length, 2, 'exactly one new link');
    const second = c.stub.state.puts.filter((p) => p.handle === c.stub.state.links[1].handle);
    assert.match(second[0].range, /^bytes 0-/, 'the new link starts at the beginning');
    assert.equal(c.stub.state.tools[0].resolved[0].sha, sha(f.bytes));
  });
});

// RED TODAY. BREAK: the second failure shows the server's words, or a third link is asked for.
test('parts lost again on the second link: plain words (no server words), one new link only, nothing called', async () => {
  await session(async (c) => {
    const f = makeFile(c.dir, 'big.csv', 'gap-twice', 20 * MB);
    c.stub.cfg.onPut = (n, u) => { if (n % 1 === 0 && u.offset > 0 && u.offset < u.total) { u.offset = 0; u.hash = crypto.createHash('sha256'); } };
    const r = await list(c, f);
    assert.equal(r.isError, true);
    assert.ok(r.text.trim().length > 0);
    assert.doesNotMatch(r.text, SERVER_WORDS);
    assert.equal(c.stub.state.links.length, 2);
    assert.equal(c.stub.state.tools.length, 0);
  });
});

// The review also names 409 upload_incomplete (all bytes seen, some lost) and 410 (upload expired): the same answer.
// RED TODAY. BREAK: either status falls to the generic "< 500 shows the message" branch.
for (const [label, status, body, part] of [
  ['409 upload_incomplete at the last part', 409, { error: 'upload_incomplete', message: 'Some bytes were lost before the upload finished. HEAD the upload link to read Upload-Offset, then send from there.', offset: 0 }, 3],
  ['410 upload_expired in the middle', 410, { error: 'upload_expired', message: 'This upload expired before it finished. Ask for a new upload link.' }, 2],
]) {
  test(`${label}: one new link and a full resend, no server words`, async () => {
    await session(async (c) => {
      const f = makeFile(c.dir, 'big.csv', `r2-${status}`, 20 * MB);
      c.stub.faults.put = Array.from({ length: part }, (_, i) => (i === part - 1 ? { status, body, headers: { 'Upload-Offset': '0' } } : {}));
      const r = await list(c, f);
      assert.doesNotMatch(r.text, SERVER_WORDS);
      assert.notEqual(r.isError, true, r.text);
      assert.equal(c.stub.state.links.length, 2);
      assert.equal(c.stub.state.tools[0].resolved[0].sha, sha(f.bytes));
    });
  });
}

// RED TODAY. BREAK: leaving the branch in lib/files.js (the stub no longer answers it, so it is dead code).
test('the bad_content_range branch is gone from the client', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'files.js'), 'utf8');
  assert.ok(!/bad_content_range/.test(src), 'lib/files.js still has the bad_content_range branch');
});

// ---- point 3: the catalog imports show out_path ---------------------------------------------------------------------

// RED TODAY. BREAK: localSchema skips tools with no file_b64/file again. Offline list and live list.
test('printful_catalog_import and printify_catalog_import show out_path in the tool list (offline and live)', async () => {
  const { GENERATED_FLOOR_TOOLS, GENERATED_FLOOR_ANNOTATIONS } = require('./helpers/tool-rows');
  const names = ['printful_catalog_import', 'printify_catalog_import'];
  const expect = (tools, label) => {
    for (const n of names) {
      const t = tools.find((x) => x.name === n);
      assert.ok(t, `${label}: ${n} is not listed`);
      assert.ok('out_path' in t.inputSchema.properties, `${label}: ${n} does not show out_path`);
      assert.ok('snapshot_b64' in t.inputSchema.properties, `${label}: ${n} lost its own input`);
    }
  };
  await session(async (c) => { expect((await c.rpc('tools/list', {})).result.tools, 'offline'); });
  await session(async (c) => {
    c.stub.cfg.catalog = GENERATED_FLOOR_TOOLS.map((t) => ({ ...t, annotations: GENERATED_FLOOR_ANNOTATIONS[t.name] }));
    await new Promise((r) => setTimeout(r, 1500));
    expect((await c.rpc('tools/list', {})).result.tools, 'live');
  });
});

// ---- with it: the give-back call, and a pipe -----------------------------------------------------------------------

// RED TODAY (measured 45 s). BREAK: the release post has no 2 s limit again.
test('signed in: a give-back call that never answers cannot keep the command waiting (2 s limit)', async () => {
  const stub = await startUploadStub();
  try {
    stub.cfg.releaseDelayMs = 25000;
    const f = makeFile(tmpdir(), 'a.csv', 'slow-release');
    const t0 = Date.now();
    const r = await runCli(stub, [f.path, '--json']);
    const took = Date.now() - t0;
    assert.equal(r.code, 0, r.stderr);
    assert.ok(stub.state.events.some((e) => e.startsWith('release-slow')), 'the give-back call was made');
    assert.ok(took < 9000, `the command waited ${took} ms for the give-back call`);
  } finally { await stub.close(); }
});

// RED TODAY. BREAK: releaseAll runs only on the success path of main().
test('signed in: a command that fails still gives its copy back', async () => {
  const stub = await startUploadStub();
  try {
    stub.faults.tool = [{ status: 400, body: { error: { code: 'bad_request', message: 'No.' } } }];
    const f = makeFile(tmpdir(), 'a.csv', 'failed-cmd');
    const r = await runCli(stub, [f.path, '--json']);
    assert.notEqual(r.code, 0, 'the command failed (control)');
    assert.equal(stub.state.tools.length, 1, 'the tool was called (control)');
    assert.deepEqual(stub.state.releases, [stub.state.links[0].handle], 'the copy was given back');
  } finally { await stub.close(); }
});

// RED TODAY (the child hangs in open()). BREAK: the file type is checked after opening, or not at all.
test('a pipe named like a spreadsheet is refused in plain words and never opened', async () => {
  await session(async (c) => {
    const fifo = path.join(c.dir, 'pipe.csv');
    execFileSync('mkfifo', [fifo]);
    const r = await Promise.race([
      list(c, { path: fifo }),
      new Promise((res) => setTimeout(() => res('HUNG'), 8000)),
    ]);
    assert.notEqual(r, 'HUNG', 'the program hangs on a pipe');
    assert.equal(r.isError, true);
    assert.ok(r.text.trim().length > 0);
    assert.doesNotMatch(r.text, /something went wrong|unreachable|ENXIO|EAGAIN/i);
    assert.doesNotMatch(r.text, /\b[A-Z][A-Za-z]*Error:/, 'no raw error class');
    assert.match(r.text, /not a regular file/, 'the plain words');
    assert.equal(c.stub.state.links.length, 0, 'nothing was asked for or sent');
    assert.equal(c.stub.state.tools.length, 0);
  });
});
