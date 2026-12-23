'use strict';

/**
 * XLS-12767 part 1: how a file travels (one sender, uploads kept and given back, a dropped line, a lost
 * handle) and that every result is saved. Real mcp.js and index.js against the local stand-in
 * (helpers/upload-stub.js); made-up files only.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { startUploadStub } = require('./helpers/upload-stub');
const { withMcp, runCli, makeFile, tmpdir } = require('./helpers/run-package');
const { ROWS, FILE_TOOLS, EXCEPTIONS, GENERATED_FLOOR_TOOLS, GENERATED_FLOOR_ANNOTATIONS } = require('./helpers/tool-rows');

const MB = 1048576;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function session(fn, opts) {
  const stub = await startUploadStub();
  try { return await withMcp(stub, (c) => fn({ stub, ...c }), opts); } finally { await stub.close(); }
}
const list = (c, f) => c.call('xlsx_list_sheets', { file_path: f.path });
// What was sent for a call: the catalog fetch at start-up is not.
const sent = (stub) => stub.state.requests.filter((r) => !r.url.startsWith('/api/v1/tools/list'));
// A saved result: asserts it is there first, so a missing file is a failed assertion.
const saved = (p, enc) => { assert.ok(fs.existsSync(p), `nothing was saved at ${p}`); return fs.readFileSync(p, enc); };
const handleOf = (stub, i) => { assert.ok(stub.state.links[i], 'no upload link was asked for'); return stub.state.links[i].handle; };
const resolvedShas = (stub) => stub.state.tools.map((t) => t.resolved.map((r) => r.sha).join());

// ---- sending ---------------------------------------------------------------------------------------------

test('the same bytes again in one session go up once; two calls at once also once', async () => {
  await session(async (c) => {
    const f = makeFile(c.dir, 'a.csv', 'same');
    assert.notEqual((await list(c, f)).isError, true);
    assert.notEqual((await list(c, f)).isError, true);
    assert.equal(c.stub.state.links.length, 1);
    const g = makeFile(c.dir, 'b.csv', 'parallel');
    await Promise.all([list(c, g), list(c, g)]);
    assert.equal(c.stub.state.links.length, 2, 'two at once share one upload');
    assert.equal(c.stub.state.tools.length, 4);
  });
});

test('one byte changed, same size and same date: sent again (the key is the bytes, never path or date)', async () => {
  await session(async (c) => {
    const f = makeFile(c.dir, 'a.csv', 'one-byte');
    const st = fs.statSync(f.path);
    await list(c, f);
    const changed = Buffer.from(f.bytes); changed[0] = changed[0] ^ 1;
    fs.writeFileSync(f.path, changed); fs.utimesSync(f.path, st.atime, st.mtime);
    await list(c, f);
    assert.equal(c.stub.state.links.length, 2);
    assert.deepEqual(resolvedShas(c.stub), [sha(f.bytes), sha(changed)]);
  });
});

test('the key of the account is part of the key: a new saved key never reuses a handle', async () => {
  await session(async (c) => {
    const f = makeFile(c.dir, 'a.csv', 'keys');
    const cfgFile = path.join(c.cfg, 'config.json');
    fs.writeFileSync(cfgFile, JSON.stringify({ api_key: 'xfa_stub_key' }));
    await list(c, f);
    fs.writeFileSync(cfgFile, JSON.stringify({ api_key: 'xfa_stub_key_2' }));
    await list(c, f);
    assert.equal(c.stub.state.links.length, 2);
  });
});

test('strict privacy: the same file twice goes up twice, and the link is asked for as strict', async () => {
  await session(async (c) => {
    const f = makeFile(c.dir, 'a.csv', 'strict');
    await list(c, f); await list(c, f);
    assert.equal(c.stub.state.links.length, 2);
    for (const l of c.stub.state.links) assert.equal(l.headers['x-xfa-privacy'], 'strict');
  }, { env: { XFA_PRIVACY: 'strict' } });
  await session(async (c) => {
    await list(c, makeFile(c.dir, 'a.csv', 'not-strict'));
    assert.ok(c.stub.state.links[0], 'no upload link was asked for');
    assert.equal(c.stub.state.links[0].headers['x-xfa-privacy'], undefined);
  });
});

test('a file changed while it is sent: sent once more with a new link; changed again, it says so and uses nothing', async () => {
  await session(async (c) => {
    const f = makeFile(c.dir, 'big.csv', 'moving', 10 * MB);
    c.stub.cfg.onPut = (n) => { if (n === 1) { const fd = fs.openSync(f.path, 'r+'); fs.writeSync(fd, Buffer.from([7]), 0, 1, 9 * MB); fs.closeSync(fd); } };
    const out = await list(c, f);
    assert.notEqual(out.isError, true, out.text);
    assert.equal(c.stub.state.links.length, 2);
    assert.equal(c.stub.state.tools[0].resolved[0].sha, sha(fs.readFileSync(f.path)), 'the call used the file as it is now');
  });
  await session(async (c) => {
    const f = makeFile(c.dir, 'big.csv', 'moving', 10 * MB);
    c.stub.cfg.onPut = (n) => { const fd = fs.openSync(f.path, 'r+'); fs.writeSync(fd, Buffer.from([n]), 0, 1, 9 * MB); fs.closeSync(fd); };
    const r = await list(c, f);
    assert.equal(r.isError, true);
    assert.match(r.text, /the file changed while it was being sent; try again when it is saved/);
    assert.equal(c.stub.state.tools.length, 0, 'a half-changed file is never used');
    assert.equal(c.stub.state.links.length, 2);
  });
});

test('a line cut at 5 of 10 MB goes on at the offset the service reports, on the same link', async () => {
  await session(async (c) => {
    const f = makeFile(c.dir, 'big.csv', 'cut', 10 * MB);
    c.stub.faults.put = [{ cutAfter: 5 * MB }];
    const r = await list(c, f);
    assert.notEqual(r.isError, true, r.text);
    assert.equal(c.stub.state.links.length, 1);
    assert.match(c.stub.state.puts[1].range, /^bytes 5242880-/);
    assert.equal(c.stub.state.tools[0].resolved[0].sha, sha(f.bytes));
  });
});

test('three dead tries with no new bytes: the plain sentence; asking again goes on from the saved offset', async () => {
  await session(async (c) => {
    const f = makeFile(c.dir, 'big.csv', 'dead', 20 * MB);
    c.stub.faults.put = [{}, { cutAfter: 0 }, { cutAfter: 0 }, { cutAfter: 0 }];
    const r = await list(c, f);
    assert.equal(r.isError, true);
    assert.match(r.text, /the connection dropped after 8 of 20 MB\. Ask again and it goes on from there\./);
    assert.equal(c.stub.state.puts.length, 4);
    const again = await list(c, f);
    assert.notEqual(again.isError, true, again.text);
    assert.equal(c.stub.state.links.length, 1, 'the link is kept');
    assert.match(c.stub.state.puts[4].range, /^bytes 8388608-/);
  });
});

test('the last reply lost, and the service says it has everything: nothing is sent again', async () => {
  await session(async (c) => {
    const f = makeFile(c.dir, 'big.csv', 'lost-reply', 10 * MB);
    c.stub.faults.put = [{}, { dropReply: true }];
    const r = await list(c, f);
    assert.notEqual(r.isError, true, r.text);
    assert.equal(c.stub.state.puts.length, 2);
    assert.equal(c.stub.state.tools[0].resolved[0].sha, sha(f.bytes));
  });
});

test('a link naming another host stays on our address; a redirect is never followed', async () => {
  await session(async (c) => {
    c.stub.cfg.linkHost = 'http://evil.invalid:9';
    const r = await list(c, makeFile(c.dir, 'a.csv', 'host'));
    assert.notEqual(r.isError, true, r.text);
    assert.equal(c.stub.state.puts.length, 1);
  });
  await session(async (c) => {
    c.stub.faults.put = [{ redirect: true }];
    const r = await list(c, makeFile(c.dir, 'a.csv', 'redirect'));
    assert.equal(r.isError, true);
    assert.deepEqual(c.stub.state.trapHits, [], 'nothing reached the address the redirect named');
  });
});

test('a lost handle: sent once more and called once more, never twice; any other 400 is not resent', async () => {
  await session(async (c) => {
    const f = makeFile(c.dir, 'a.csv', 'lost');
    await list(c, f);
    c.stub.expire([...c.stub.state.handles.keys()][0]);
    const r = await list(c, f);
    assert.notEqual(r.isError, true, r.text);
    assert.equal(c.stub.state.links.length, 2);
    assert.equal(c.stub.state.tools.length, 3);
  });
  await session(async (c) => {
    const f = makeFile(c.dir, 'a.csv', 'gone-twice');
    const gone = { status: 400, body: { error: { code: 'bad_request', message: 'That file handle is not valid.', reason: 'file_handle_not_found' } } };
    c.stub.faults.tool = [gone, gone, gone];
    const r = await list(c, f);
    assert.equal(r.isError, true);
    assert.equal(c.stub.state.tools.length, 2, 'exactly one resend');
  });
  await session(async (c) => {
    c.stub.faults.tool = [{ status: 400, body: { error: { code: 'bad_request', message: 'sheet is wrong' } } }];
    const r = await list(c, makeFile(c.dir, 'a.csv', 'other-400'));
    assert.equal(r.isError, true);
    assert.equal(c.stub.state.tools.length, 1);
    assert.equal(c.stub.state.links.length, 1);
  });
});

test('xlsx_diff: no last part goes up before both files are ready; the same file twice goes up once', async () => {
  await session(async (c) => {
    const a = makeFile(c.dir, 'a.csv', 'diff-a', 20 * MB); const b = makeFile(c.dir, 'b.csv', 'diff-b', 20 * MB);
    const r = await c.call('xlsx_diff', { file_path_a: a.path, file_path_b: b.path });
    assert.notEqual(r.isError, true, r.text);
    const puts = c.stub.state.puts;
    const isLast = (p) => { const m = /-(\d+)\/(\d+)$/.exec(p.range); return Number(m[1]) + 1 === Number(m[2]); };
    const lastIdx = (h) => puts.findIndex((p) => p.handle === h && isLast(p));
    const lastNonFinal = (h) => puts.map((p, i) => (p.handle === h && !isLast(p) ? i : -1)).filter((i) => i >= 0).pop();
    const [h1, h2] = c.stub.state.links.map((l) => l.handle);
    assert.ok(lastIdx(h1) > lastNonFinal(h2) && lastIdx(h2) > lastNonFinal(h1), 'both last parts come after every other part');
  });
  await session(async (c) => {
    const a = makeFile(c.dir, 'a.csv', 'diff-same');
    await c.call('xlsx_diff', { file_path_a: a.path, file_path_b: a.path });
    assert.equal(c.stub.state.links.length, 1);
    assert.deepEqual(c.stub.state.tools[0].resolved.map((x) => x.field).sort(), ['file_a_handle', 'file_b_handle']);
  });
});

// ---- giving copies back ------------------------------------------------------------------------------------

function sparse(dir, name, mb, salt) {
  const p = path.join(dir, name); const fd = fs.openSync(p, 'w');
  fs.writeSync(fd, `id,note\n1,${salt}\n`); fs.ftruncateSync(fd, mb * MB); fs.closeSync(fd);
  return { path: p };
}

test('signed in: copies are given back when a command ends; with no account nothing is released', async () => {
  const stub = await startUploadStub();
  try {
    const dir = tmpdir(); const f = makeFile(dir, 'a.csv', 'release');
    const r = await runCli(stub, [f.path, '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(stub.state.releases.length, 1);
    assert.equal(stub.state.releases[0], handleOf(stub, 0));
    assert.ok(stub.state.events.indexOf(`release ${stub.state.releases[0]}`) > stub.state.events.indexOf('tool xlsx_read'));
  } finally { await stub.close(); }
  await session(async (c) => {
    await list(c, makeFile(c.dir, 'a.csv', 'no-account'));
    assert.deepEqual(c.stub.state.releases, []);
  });
});

test('signed in: over 300 MB held, the oldest is given back, and never one in use', async () => {
  await session(async (c) => {
    const a = sparse(c.dir, 'a.csv', 160, 'old'); const b = sparse(c.dir, 'b.csv', 160, 'new');
    await list(c, a);
    assert.deepEqual(c.stub.state.releases, []);
    const h1 = handleOf(c.stub, 0);
    await list(c, b);
    assert.deepEqual(c.stub.state.releases, [h1], 'the oldest went back, the newest stayed');
  }, { signedIn: true });
  await session(async (c) => {
    const a = sparse(c.dir, 'a.csv', 160, 'busy'); const b = sparse(c.dir, 'b.csv', 160, 'other');
    c.stub.cfg.toolDelayOnce = 12000; // only the first call is slow
    const first = list(c, a);
    while (c.stub.state.tools.length < 1) await sleep(50);
    const h1 = handleOf(c.stub, 0);
    await list(c, b);
    assert.ok(!c.stub.state.releases.includes(h1), 'a file a call is using is not given back');
    await first;
  }, { signedIn: true });
});

test('a full store: everything not in use is given back, then one more try; still full says so', async () => {
  await session(async (c) => {
    const old = makeFile(c.dir, 'old.csv', 'old'); const f = makeFile(c.dir, 'new.csv', 'new');
    await list(c, old);
    c.stub.cfg.fullOnce = true;
    const r = await list(c, f);
    assert.notEqual(r.isError, true, r.text);
    assert.deepEqual(c.stub.state.releases, [handleOf(c.stub, 0)]);
  }, { signedIn: true });
  await session(async (c) => {
    c.stub.cfg.fullOnce = true; c.stub.cfg.stuck = true;
    const r = await list(c, makeFile(c.dir, 'a.csv', 'stuck'));
    assert.equal(r.isError, true);
    assert.match(r.text, /there is no room for this file right now; a copy is removed 60 minutes after your last request on it, so try again later/);
  }, { signedIn: true });
});

// ---- what the person sees before anything is sent ----------------------------------------------------------

test('an empty file, a file over the limit, a password file and a type nothing reads: the words, and no tool call', async () => {
  await session(async (c) => {
    const empty = path.join(c.dir, 'e.csv'); fs.writeFileSync(empty, '');
    const r = await c.call('xlsx_list_sheets', { file_path: empty });
    assert.match(r.text, /this file is empty/);
    assert.equal(sent(c.stub).length, 0, 'nothing was sent');
  });
  await session(async (c) => {
    const big = makeFile(c.dir, 'big.csv', 'limit', 2 * MB);
    const r = await list(c, big);
    assert.match(r.text, /this file is 2\.0 MB, over the 1 MB limit/);
    assert.equal(sent(c.stub).length, 0);
  }, { env: { XFA_MAX_FILE_MB: '1' } });
  const refusals = [
    [{ error: 'encrypted_workbook', message: 'This file is password-protected. Remove the password in Excel (File → Info → Protect Workbook) and re-upload.' }, /This file is password-protected\. Remove the password in Excel/],
    [{ error: 'format_rejected', message: "That file type isn't one any tool here can read. Supported: xlsx, csv." }, /That file type isn't one any tool here can read\. Supported:/],
  ];
  for (const [body, re] of refusals) {
    await session(async (c) => {
      c.stub.cfg.refuse = { status: 400, body };
      const r = await list(c, makeFile(c.dir, 'a.csv', body.error));
      assert.equal(r.isError, true);
      assert.match(r.text, re);
      assert.equal(c.stub.state.tools.length, 0);
    });
  }
});

test('an old habit still works: file_b64 and base_file_b64 are decoded here and sent as raw bytes', async () => {
  await session(async (c) => {
    const bytes = Buffer.from('id,note\n1,old-habit-payload-text\n');
    const r = await c.call('xlsx_list_sheets', { file_b64: bytes.toString('base64') });
    assert.notEqual(r.isError, true, r.text);
    assert.equal(c.stub.state.tools[0].resolved[0].sha, sha(bytes));
    assert.equal(c.stub.state.tools[0].body.file_b64, undefined);
    const w = await c.call('xlsx_write', { spec: { sheets: [{ name: 'S', cells: [] }] }, base_file_b64: bytes.toString('base64') });
    assert.notEqual(w.isError, true, w.text);
    assert.equal(c.stub.state.tools[1].resolved[0].field, 'base_file_handle');
    assert.equal(c.stub.state.tools[1].body.base_file_b64, undefined);
  });
});

test('xlsx_write: base_file_path edits that workbook (a handle); with no base there is none', async () => {
  await session(async (c) => {
    const base = makeFile(c.dir, 'base.csv', 'base');
    const spec = { sheets: [{ name: 'S', cells: [{ address: 'A1', value: 1 }] }] };
    await c.call('xlsx_write', { spec, base_file_path: base.path });
    await c.call('xlsx_write', { spec });
    assert.deepEqual(c.stub.state.tools[0].resolved.map((x) => [x.field, x.sha]), [['base_file_handle', sha(base.bytes)]]);
    assert.equal(c.stub.state.tools[1].body.base_file_handle, undefined);
    assert.equal(c.stub.state.links.length, 1);
  });
});

test('the tool lists show file_path, and out_path only where the tool gives a file back (offline and live)', async () => {
  const names = GENERATED_FLOOR_TOOLS.map((t) => t.name);
  const expect = (tools) => {
    for (const n of names) {
      const t = tools.find((x) => x.name === n); const props = t.inputSchema.properties;
      const takes = FILE_TOOLS.some((x) => x.name === n);
      if (takes) {
        assert.ok('file_path' in props, `${n}: no file_path`);
        assert.ok(!('file_b64' in props) && !('file' in props), `${n}: still shows packed input`);
        assert.equal('out_path' in props, GENERATED_FLOOR_ANNOTATIONS[n].readOnlyHint === false, `${n}: out_path`);
      } else if (EXCEPTIONS.has(n)) { // round 2, ruling point 3: the catalog imports show out_path (their input stays JSON text)
        assert.ok('out_path' in props, `${n}: no out_path`);
        assert.ok(!('file_path' in props), `${n}: gets no file`);
      } else assert.ok(!('out_path' in props) && !('file_path' in props), `${n}: gets no file or save place`);
    }
    assert.ok('base_file_path' in tools.find((x) => x.name === 'xlsx_write').inputSchema.properties);
    assert.ok(!('base_file_b64' in tools.find((x) => x.name === 'xlsx_write').inputSchema.properties));
  };
  await session(async (c) => { expect((await c.rpc('tools/list', {})).result.tools); });
  await session(async (c) => {
    c.stub.cfg.catalog = GENERATED_FLOOR_TOOLS.map((t) => ({ ...t, annotations: GENERATED_FLOOR_ANNOTATIONS[t.name] }));
    await sleep(1500); // the live list arrives after start-up
    expect((await c.rpc('tools/list', {})).result.tools);
  });
});

// ---- every result is saved -------------------------------------------------------------------------------

const RESULT = Buffer.from([0x50, 0x4b, 3, 4, 0xff, 0, 0x80, 0x7f, 1, 2, 3]);
const SPEC = { sheets: [{ name: 'S', cells: [{ address: 'A1', value: 1 }] }] };
const FILE_BACK = [ // [tool, extra arguments, where the packed file sits in the reply]
  ['xlsx_write', { spec: SPEC }], ['xlsx_redact', {}], ['xlsx_convert', { to: 'xlsm' }], ['xlsx_data_clean', { mode: 'execute' }],
  ['xlsx_stamp', { checks: [] }], ['xlsx_receipt', { agent_name: 'a' }], ['xlsx_healer_cure', { operation: 'make_standalone' }],
  ['xlsx_healer_intent', { intent: 'make-it-work', confirm: true }, 'executed'],
  ...GENERATED_FLOOR_TOOLS.filter((t) => GENERATED_FLOOR_ANNOTATIONS[t.name].readOnlyHint === false && FILE_TOOLS.some((x) => x.name === t.name))
    .map((t) => [t.name, typeof ROWS[t.name] === 'function' ? {} : ROWS[t.name], t.name === 'shopify_products_import_fix' ? 'top' : 'meta']),
];

test('every tool that gives a file back saves it at out_path, wherever the service puts it', async () => {
  await session(async (c) => {
    const failures = [];
    for (const [name, extra, where] of FILE_BACK) {
      try {
        const out = path.join(c.dir, `out-${name}.xlsx`);
        c.stub.reply(name, { file: RESULT, where });
        const r = await c.call(name, { ...(name === 'xlsx_write' ? {} : { file_path: makeFile(c.dir, `in-${name}.csv`, name).path }), ...extra, out_path: out });
        assert.notEqual(r.isError, true, r.text);
        assert.deepEqual(saved(out), RESULT, 'the saved bytes');
        assert.ok(r.text.includes(`File saved to: ${out}`), 'it says where');
      } catch (e) { failures.push(`${name}: ${e.message.split('\n')[0]}`); }
    }
    assert.deepEqual(failures, []);
    assert.ok(FILE_BACK.length >= 19, 'the relayed tools are in the table');
  });
});

test('out_path: a wrong extension is refused before anything is sent; the types the tools make are allowed', async () => {
  await session(async (c) => {
    const f = makeFile(c.dir, 'a.csv', 'ext');
    const r = await c.call('xlsx_convert', { file_path: f.path, to: 'xlsm', out_path: path.join(c.dir, 'evil.sh') });
    assert.match(r.text, /out_path/); assert.match(r.text, /\.sh/);
    assert.equal(sent(c.stub).length, 0, 'nothing was sent');
    for (const ext of ['.tsv', '.ods', '.fods', '.dbf', '.zip']) {
      const out = path.join(c.dir, `o${ext}`);
      c.stub.reply('xlsx_convert', { file: RESULT });
      const ok = await c.call('xlsx_convert', { file_path: f.path, to: 'ods', out_path: out });
      assert.notEqual(ok.isError, true, `${ext}: ${ok.text}`);
      assert.deepEqual(saved(out), RESULT, ext);
    }
  });
});

test('convert to a text format with out_path: the reply has a title above the data, so it is never saved as the file', async () => {
  // Tried on prod 2026-12-20: "## Convert → csv", a source line, then the data. Saving that text would be a broken file.
  // XLS-12773 (server) hands back the clean file first.
  await session(async (c) => {
    const f = makeFile(c.dir, 'a.csv', 'text');
    const TEXT = '## Convert → csv\n\nSource: CSV (2 rows × 2 columns) → csv (9 bytes)\n\na,b\r\n1,2';
    const failures = [];
    for (const [to, ext] of [['csv', '.csv'], ['tsv', '.tsv'], ['json', '.json']]) {
      c.stub.reply('xlsx_convert', { text: TEXT });
      try {
        const out = path.join(c.dir, `t${ext}`);
        const r = await c.call('xlsx_convert', { file_path: f.path, to, out_path: out });
        assert.ok(!fs.existsSync(out), 'nothing is written');
        assert.ok(r.text.includes(TEXT), 'the data is still in the reply');
        assert.ok(r.text.includes(`No file came back, so nothing was written to ${out}.`), 'it says nothing was saved');
        const plain = await c.call('xlsx_convert', { file_path: f.path, to });
        assert.equal(plain.text, TEXT, 'with no out_path the reply is as it was');
      } catch (e) { failures.push(`${to}: ${e.message.split('\n')[0]}`); }
    }
    assert.deepEqual(failures, []);
  });
});

test('the command line saves what the service returns: heal --intent (from executed), --clean, stamp, receipt', async () => {
  const stub = await startUploadStub();
  try {
    const dir = tmpdir(); const f = makeFile(dir, 'in.csv', 'cli-save');
    fs.writeFileSync(path.join(dir, 'checks.json'), '[]');
    stub.reply('xlsx_healer_intent', { file: RESULT, where: 'executed' });
    stub.reply('xlsx_data_clean', { file: RESULT }); stub.reply('xlsx_stamp', { file: RESULT }); stub.reply('xlsx_receipt', { file: RESULT });
    const cases = [
      [['heal', f.path, '--intent', 'make-it-work', '--out', path.join(dir, 'h.xlsx')], {}, 'h.xlsx'],
      [[f.path, '--clean', '--execute'], { XFA_CLEAN_OUT: path.join(dir, 'c.xlsx') }, 'c.xlsx'],
      [['stamp', f.path, '--checks', path.join(dir, 'checks.json'), '--out', path.join(dir, 's.xlsx')], {}, 's.xlsx'],
      [['receipt', f.path, '--agent', 'a', '--out', path.join(dir, 'r.xlsx')], {}, 'r.xlsx'],
    ];
    for (const [argv, env, out] of cases) {
      const r = await runCli(stub, argv, { env });
      assert.equal(r.code, 0, `${argv[0]}: ${r.stderr}`);
      assert.deepEqual(saved(path.join(dir, out)), RESULT, `${argv[0]} saved`);
    }
  } finally { await stub.close(); }
});
