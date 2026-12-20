'use strict';

/**
 * XLS-12767 card 1, the give-back part (plan 10 and 11): a signed-in command that ends early gives its copy back, and a
 * copy a call is still using is never given back. Real index.js / mcp.js against the stand-in (made-up files only).
 * Each case first checks the exit code the command has today (control: it must not change), then the give-back.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { startUploadStub } = require('./helpers/upload-stub');
const { withMcp, runCli, makeFile, tmpdir } = require('./helpers/run-package');

const RESULT = Buffer.from([0x50, 0x4b, 3, 4, 0xff, 0, 0x80, 0x7f, 1, 2, 3]);
const NOWHERE = '/no-such-folder-xlsx-12795/out.xlsx';
const BAD = { status: 400, body: { error: { code: 'bad_request', message: 'No.' } } };

// [label, argv(file, dir), env(file), result tool, expected exit code, fault]
const CASES = [
  ['verify-stamp fails', (f) => ['verify-stamp', f], () => ({}), null, 1, BAD],
  ['verify-receipt fails', (f) => ['verify-receipt', f], () => ({}), null, 1, BAD],
  ['--clean: the result cannot be saved', (f) => [f, '--clean', '--execute'], () => ({ XFA_CLEAN_OUT: NOWHERE }), 'xlsx_data_clean', 1],
  ['--clean: the save place is the source', (f) => [f, '--clean', '--execute'], (f) => ({ XFA_CLEAN_OUT: f }), 'xlsx_data_clean', 1],
  ['heal: the result cannot be saved', (f) => ['heal', f, '--operation', 'make_standalone', '--out', NOWHERE], () => ({}), 'xlsx_healer_cure', 4],
  ['heal: the save place is the source', (f) => ['heal', f, '--operation', 'make_standalone', '--out', f], () => ({}), 'xlsx_healer_cure', 2],
  ['stamp: the result cannot be saved', (f, d) => ['stamp', f, '--checks', path.join(d, 'checks.json'), '--out', NOWHERE], () => ({}), 'xlsx_stamp', 4],
  ['stamp: the save place is the source', (f, d) => ['stamp', f, '--checks', path.join(d, 'checks.json'), '--out', f], () => ({}), 'xlsx_stamp', 2],
  ['receipt: the result cannot be saved', (f) => ['receipt', f, '--agent', 'test-agent', '--out', NOWHERE], () => ({}), 'xlsx_receipt', 4],
  ['receipt: the save place is the source', (f) => ['receipt', f, '--agent', 'test-agent', '--out', f], () => ({}), 'xlsx_receipt', 2],
];

// BREAK (one per case): remove that `await releaseAll()` before the exit, or the one in main()'s last catch (the two verify cases).
for (const [label, argv, env, resultTool, code, fault] of CASES) {
  test(`plan 10: signed in, ${label}: the exit code is as before and the copy is given back`, async () => {
    const stub = await startUploadStub();
    try {
      const dir = tmpdir();
      const f = makeFile(dir, 'a.csv', `giveback-${label.length}`).path;
      fs.writeFileSync(path.join(dir, 'checks.json'), JSON.stringify([]));
      if (resultTool) stub.reply(resultTool, { file: RESULT });
      if (fault) stub.faults.tool = [fault];
      const r = await runCli(stub, argv(f, dir), { env: env(f) });
      assert.equal(stub.state.tools.length, 1, `the tool was called once (control): ${r.stderr}`);
      assert.equal(r.code, code, `the exit code changed: ${r.stderr}`);
      assert.equal(stub.state.links.length, 1, 'one copy was sent (control)');
      assert.deepEqual(stub.state.releases, [stub.state.links[0].handle], 'the copy was not given back');
    } finally { await stub.close(); }
  });
}

// BREAK: the in-use check in trim() is removed (a copy a call is still using goes back while the call runs).
// Two files of 160 MB: the first call is slow; the second call pushes the total past 300 MB; only the first call's copy is
// the oldest, and it is in use. It must stay, and its tool call must still find it.
test('plan 11: a copy a call is using is never given back (and that call still finds its copy)', async () => {
  const stub = await startUploadStub();
  try {
    await withMcp(stub, async (c) => {
      const sparse = (name, salt) => { const p = path.join(c.dir, name); const fd = fs.openSync(p, 'w'); fs.writeSync(fd, `id,note\n1,${salt}\n`); fs.ftruncateSync(fd, 160 * 1048576); fs.closeSync(fd); return p; };
      const a = sparse('a.csv', 'busy'); const b = sparse('b.csv', 'other');
      stub.cfg.toolDelayOnce = 12000;
      const first = c.call('xlsx_list_sheets', { file_path: a });
      for (let i = 0; i < 300 && stub.state.tools.length < 1; i++) await new Promise((r) => setTimeout(r, 50));
      assert.equal(stub.state.tools.length, 1, 'the first call is running (control)');
      const h1 = stub.state.links[0].handle;
      const second = await c.call('xlsx_list_sheets', { file_path: b });
      assert.notEqual(second.isError, true, second.text);
      assert.ok(!stub.state.releases.includes(h1), 'the copy of a running call was given back');
      assert.equal(stub.state.releases.length, 0, 'nothing else is given back either: the newest stays');
      const r1 = await first;
      assert.notEqual(r1.isError, true, r1.text);
      assert.equal(stub.state.tools[0].resolved.length, 1, 'the running call found its copy');
    }, { signedIn: true });
  } finally { await stub.close(); }
});
