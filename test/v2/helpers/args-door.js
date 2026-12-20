'use strict';

// XLS-12795: what may leave the computer. Runs the real mcp.js over stdio against the recording stand-in
// server (helpers/upload-stub.js), so a test reads the requests that were sent, never an inner function.
// Made-up names only; nothing here is a real person's folder or file.

const fs = require('node:fs');
const path = require('node:path');
const { startUploadStub } = require('./upload-stub');
const { withMcp } = require('./run-package');

const LIVE = JSON.parse(fs.readFileSync(path.join(__dirname, 'live-tools.json'), 'utf8')).tools;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The private place and file every test hides. Neither may appear in any request.
const SAVE_DIR = '/home/jane-private/clients';
const SAVE = `${SAVE_DIR}/acme-secret.xlsx`;
const NEVER = [/jane-private/, /acme-secret/];

// live: serve the committed copy of the live list (the package picks it up a moment after start-up).
async function door(fn, { live = false, signedIn = false, env = {} } = {}) {
  const stub = await startUploadStub();
  try {
    if (live) stub.cfg.catalog = LIVE;
    return await withMcp(stub, async (c) => {
      if (live) {
        const bundled = JSON.stringify((await c.rpc('tools/list', {})).result.tools);
        let n = 0;
        while (JSON.stringify((await c.rpc('tools/list', {})).result.tools) === bundled && n++ < 100) await sleep(100);
        if (n >= 100) throw new Error('the live list never arrived');
      }
      return fn({ stub, ...c });
    }, { signedIn, env });
  } finally { await stub.close(); }
}

// Every request that carried a tool call, and the whole recorded text of every request.
const toolCalls = (stub) => stub.state.tools.filter((t) => t.name !== 'xlsx_upload_link');
const everything = (stub) => stub.state.requests.map((r) => `${r.method} ${r.url}\n${JSON.stringify(r.headers)}\n${r.text || ''}`).join('\n');
const leaked = (stub) => NEVER.filter((re) => re.test(everything(stub))).map(String);
const body = (stub, name) => { const c = toolCalls(stub).filter((t) => t.name === name); return c.length ? c[c.length - 1].body : undefined; };
const textOf = (r) => (r.content || []).map((c) => c.text).join('\n');

module.exports = { door, LIVE, SAVE, SAVE_DIR, NEVER, toolCalls, everything, leaked, body, textOf, sleep };
