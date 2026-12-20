'use strict';

/**
 * XLS-12767 part 1, the guard: every tool that takes a file sends the file's own bytes to an upload
 * link and calls the tool with a handle. No request carries packed text (base64), under any key.
 *
 * The tools come from the real lists (the built-in tools and the generated list), never typed here.
 * A tool that takes a file and has no row in ROWS FAILS: it is never skipped. The two catalog imports
 * are the only named exceptions (their input is JSON text our own pull tool made; server card D).
 * Also checked on every request: the file's name and path are never sent, no account key goes to an
 * upload address, and nothing secret reaches stderr.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { startUploadStub } = require('./helpers/upload-stub');
const { withMcp, runCli, makeFile, tmpdir } = require('./helpers/run-package');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const { ROWS, FILE_TOOLS, ALL, EXCEPTIONS, NAME_IS_SENT } = require('./helpers/tool-rows');

// Everything a request carries as text: url, headers, JSON body. (A PUT's body is raw bytes: its SHA-256 is checked instead.)
const textOf = (r) => `${r.method} ${r.url}\n${JSON.stringify(r.headers)}\n${r.text || ''}`;
function needlesOf(bytes) { // the file's content in base64 at each of its 3 alignments
  return [0, 1, 2].map((a) => Buffer.concat([Buffer.alloc(a), bytes]).toString('base64').slice(4, 44));
}
function keysEndingB64(v, found = []) {
  if (Array.isArray(v)) v.forEach((x) => keysEndingB64(x, found));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (/b64$/i.test(k)) found.push(k); keysEndingB64(x, found); }
  return found;
}

function assertClean(stub, from, { files, dir, name }) {
  const reqs = stub.state.requests.slice(from);
  const bytesList = files.map((f) => f.bytes);
  for (const r of reqs) {
    const t = textOf(r);
    if (r.text) assert.deepEqual(keysEndingB64(JSON.parse(r.text)), [], `${name}: a key ending in b64 in ${r.url}`);
    for (const b of bytesList) for (const n of needlesOf(b)) assert.ok(!t.includes(n), `${name}: the file's content as base64 in ${r.url}`);
    assert.ok(!t.includes(dir), `${name}: the folder path was sent in ${r.url}`);
    if (!NAME_IS_SENT.has(name)) for (const f of files) assert.ok(!t.includes(path.basename(f.path)), `${name}: the file name was sent in ${r.url}`);
    if (r.url.startsWith('/u/')) assert.equal(r.headers.authorization, undefined, `${name}: an account key went to an upload address`);
  }
}

test('the lists: at least 67 tools take a file, and each has a row in the argument table', () => {
  assert.ok(FILE_TOOLS.length >= 67, `only ${FILE_TOOLS.length} tools take a file`);
  const missing = FILE_TOOLS.filter((t) => !(t.name in ROWS)).map((t) => t.name);
  assert.deepEqual(missing, [], `tools with no row (they fail, never skipped): ${missing}`);
  assert.deepEqual(Object.keys(ROWS).filter((n) => !FILE_TOOLS.some((t) => t.name === n)), [], 'a row for a tool that takes no file');
  assert.ok(ALL.some((t) => EXCEPTIONS.has(t.name)), 'the exceptions are real tools');
});

test('MCP: every tool sends the file as bytes to an upload link and calls with a handle; nothing is packed', async () => {
  const stub = await startUploadStub();
  try {
    await withMcp(stub, async ({ call, stderr }) => {
      const dir = tmpdir(); const failures = [];
      for (const t of FILE_TOOLS) {
        const from = stub.state.requests.length; const toolsFrom = stub.state.tools.length;
        const a = makeFile(dir, `secret-name-${t.name}.csv`, `${t.name}-a`);
        const b = makeFile(dir, `secret-name-${t.name}-b.csv`, `${t.name}-b`);
        const row = typeof ROWS[t.name] === 'function' ? ROWS[t.name](dir) : (ROWS[t.name] || {});
        const files = [a];
        let args;
        if (t.name === 'xlsx_diff') { args = { file_path_a: a.path, file_path_b: b.path }; files.push(b); }
        else if (t.name === 'xlsx_write') args = { spec: { sheets: [{ name: 'S', cells: [{ address: 'A1', value: 1 }] }] }, base_file_path: a.path };
        else args = { file_path: a.path, ...row };
        try {
          const r = await call(t.name, args);
          assert.notEqual(r.isError, true, `${t.name}: ${r.text}`);
          const made = stub.state.tools.slice(toolsFrom).filter((x) => x.name === t.name);
          assert.equal(made.length, 1, `${t.name}: expected one call`);
          assert.deepEqual(made[0].resolved.map((x) => x.sha).sort(), files.map((f) => sha(f.bytes)).sort(), `${t.name}: the handle's bytes are not the file's`);
          assertClean(stub, from, { files, dir, name: t.name });
        } catch (e) { failures.push(`${t.name}: ${e.message.split('\n')[0]}`); }
      }
      assert.deepEqual(failures, []);
      const log = stderr();
      for (const secret of [...stub.state.links.map((l) => l.token), ...stub.state.links.map((l) => l.handle), dir]) {
        assert.ok(!log.includes(secret), 'a link, a handle or a path reached stderr');
      }
    });
  } finally { await stub.close(); }
});

const CLI_COMMANDS = [
  ['read', (f) => [f, '--json'], 'xlsx_read'],
  ['--clean', (f) => [f, '--clean', '--execute'], 'xlsx_data_clean'],
  ['heal --diagnose-only', (f) => ['heal', f, '--diagnose-only'], 'xlsx_healer_diagnose'],
  ['heal --intent', (f) => ['heal', f, '--intent', 'make-it-work', '--out', f.replace('.csv', '-h.csv')], 'xlsx_healer_intent'],
  ['heal --operation', (f) => ['heal', f, '--operation', 'make_standalone', '--out', f.replace('.csv', '-c.csv')], 'xlsx_healer_cure'],
  ['stamp', (f, d) => ['stamp', f, '--checks', path.join(d, 'checks.json'), '--out', path.join(d, 's.xlsx')], 'xlsx_stamp'],
  ['verify-stamp', (f) => ['verify-stamp', f], 'xlsx_verify_stamp'],
  ['receipt', (f, d) => ['receipt', f, '--agent', 'test-agent', '--out', path.join(d, 'rc.xlsx')], 'xlsx_receipt'],
  ['verify-receipt', (f) => ['verify-receipt', f], 'xlsx_verify_receipt'],
];

for (const [label, argv, tool] of CLI_COMMANDS) {
  test(`command line, ${label}: the file goes up as bytes and the call carries a handle`, async () => {
    const stub = await startUploadStub();
    try {
      const dir = tmpdir();
      fs.writeFileSync(path.join(dir, 'checks.json'), '[]');
      const f = makeFile(dir, `secret-name-cli-${tool}.csv`, label);
      const r = await runCli(stub, argv(f.path, dir));
      if (!label.startsWith('verify')) assert.equal(r.code, 0, r.stderr); // a verify command's exit code says valid or not
      const made = stub.state.tools.filter((x) => x.name === tool);
      assert.equal(made.length, 1);
      assert.deepEqual(made[0].resolved.map((x) => x.sha), [sha(f.bytes)]);
      assertClean(stub, 0, { files: [f], dir, name: tool });
      for (const secret of [...stub.state.links.map((l) => l.token), ...stub.state.links.map((l) => l.handle)]) assert.ok(!r.stderr.includes(secret), 'a link or handle reached stderr');
    } finally { await stub.close(); }
  });
}
