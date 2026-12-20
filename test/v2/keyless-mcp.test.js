'use strict';

/**
 * XLS-12664 (P1): the MCP server answers with no sign-in. Real mcp.js as a child
 * process against the local stand-in service; every case counts the requests the
 * stand-in received (made-up files only, never the real service).
 *
 *   A  no key at all            one request, no Authorization, caller name header
 *   B  damaged saved key        nothing sent; the file stays until a sign-in is approved
 *   C  rejected saved key       one request with the key, then the link; key kept
 *   D  rejected XLSX_FOR_AI_KEY one request, no link
 *   E  no key, tool needs one   one request, then the link
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { startStub, API_KEY } = require('./helpers/device-login-stub');
const REFUSED = require('./fixtures/keyless-refused.json');

const ROOT = path.join(__dirname, '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const textOf = (r) => r.content.map((c) => c.text).join('\n');
const stats = async (stub) => (await fetch(stub.base + '/__stats')).json();
const post = (stub, p, body) => fetch(stub.base + p, { method: 'POST', body: JSON.stringify(body || {}) });
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

async function waitFor(pred, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await pred()) return true; await sleep(100); }
  return false;
}

// env: extra environment; config: text written to config.json first (or undefined);
// stubCfg: sent to the stand-in's /__config.
async function withMcp(fn, { env = {}, config, stubCfg = { keylessOpen: true } } = {}) {
  const stub = await startStub();
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'xfa-keyless-'));
  const csv = path.join(cfg, 'sample.csv');
  fs.writeFileSync(csv, 'a,b\n1,2\n');
  const cfgFile = path.join(cfg, 'config.json');
  if (config !== undefined) fs.writeFileSync(cfgFile, config);
  await post(stub, '/__config', stubCfg);
  const e = { ...process.env, XLSX_FOR_AI_API: stub.base, XFA_CONFIG_DIR: cfg, XFA_NO_AUTO_UPDATE: '1', ...env };
  for (const k of ['CI', 'GITHUB_ACTIONS', 'XLSX_FOR_AI_CI', 'XFA_NONINTERACTIVE', 'XLSX_FOR_AI_KEY', 'XFA_PRIVACY']) {
    if (!(k in env)) delete e[k];
  }
  const child = spawn(process.execPath, [path.join(ROOT, 'mcp.js')], { env: e, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = ''; let nextId = 1; const waiters = new Map();
  child.stdout.on('data', (c) => {
    buf += c.toString('utf8'); let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      try { const o = JSON.parse(line); if (o.id !== undefined && waiters.has(o.id)) waiters.get(o.id)(o); } catch (_) { /* not JSON-RPC */ }
    }
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const t = setTimeout(() => reject(new Error(`${method} did not answer in 30s`)), 30000);
    waiters.set(id, (o) => { clearTimeout(t); resolve(o); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test-editor', version: '9' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const call = async (name = 'xlsx_list_sheets', args) => {
    const r = await rpc('tools/call', { name, arguments: args || { file_path: csv } });
    assert.ok(r.result, 'tools/call must return a result');
    return r.result;
  };
  try {
    await fn({ stub, cfg, cfgFile, csv, rpc, call, tools: () => stub.state.toolRequests });
  } finally {
    child.kill('SIGTERM');
    await stub.close();
    fs.rmSync(cfg, { recursive: true, force: true });
  }
}

const link = (t) => (t.match(/Open this link in a browser: (\S+)/) || [])[1];

// ---------------------------------------------------------------------------
// A: no key at all
// ---------------------------------------------------------------------------

test('A: no key: the call goes out with no Authorization and the caller name; no sign-in starts, no config file is written', async () => {
  await withMcp(async ({ stub, cfg, call, tools }) => {
    const r = await call();
    assert.equal(textOf(r), 'STUB KEYLESS RESULT');
    assert.notEqual(r.isError, true);
    assert.equal(tools().length, 1);
    assert.equal(tools()[0].auth, null);
    assert.equal(tools()[0].agent, 'xlsx-for-ai-mcp');
    assert.equal(stub.state.deviceRequests, 0);
    assert.equal(stub.state.regCalls, 0);
    assert.equal(fs.existsSync(path.join(cfg, 'config.json')), false, 'no sign-in file');
  });
});

test('A: the caller name also goes out under XFA_PRIVACY=strict; the editor name does not', async () => {
  await withMcp(async ({ call, tools }) => {
    assert.equal(textOf(await call()), 'STUB KEYLESS RESULT');
    assert.equal(tools()[0].agent, 'xlsx-for-ai-mcp');
    assert.equal(tools()[0].headers['x-xfa-privacy'], 'strict');
    assert.equal(tools()[0].headers['x-mcp-client-name'], undefined);
  }, { env: { XFA_PRIVACY: 'strict' } });
});

test('A: an automated run (CI=true) with no key is also answered, with no key sent', async () => {
  await withMcp(async ({ call, tools }) => {
    assert.equal(textOf(await call()), 'STUB KEYLESS RESULT');
    assert.equal(tools()[0].auth, null);
    assert.equal(tools()[0].agent, 'xlsx-for-ai-mcp');
  }, { env: { CI: 'true' } });
});

test('A: a config file with no key in it (only a device client id) counts as no key', async () => {
  await withMcp(async ({ call, tools, cfgFile }) => {
    assert.equal(textOf(await call()), 'STUB KEYLESS RESULT');
    assert.equal(tools()[0].auth, null);
    assert.equal(fs.readFileSync(cfgFile, 'utf8'), '{"oauth_device_client_ids":{}}');
  }, { config: '{"oauth_device_client_ids":{}}' });
});

test('A: a blank XLSX_FOR_AI_KEY counts as not set', async () => {
  await withMcp(async ({ call, tools }) => {
    assert.equal(textOf(await call()), 'STUB KEYLESS RESULT');
    assert.equal(tools()[0].auth, null);
  }, { env: { XLSX_FOR_AI_KEY: '   ' } });
});

test('a call with a key is the request it was in 4.3.3: Authorization, the editor name, and no caller-name header', async () => {
  await withMcp(async ({ call, tools }) => {
    for (let i = 0; i < 4; i++) {
      assert.equal(textOf(await call()), 'STUB TOOL RESULT: sheets = [Sheet1]');
    }
    for (const t of tools()) {
      assert.equal(t.auth, `Bearer ${API_KEY}`);
      assert.equal(t.agent, null);
      const x = Object.keys(t.headers).filter((h) => h.startsWith('x-')).sort();
      assert.deepEqual(x, ['x-client-version', 'x-mcp-client-name', 'x-mcp-client-version']);
    }
  }, { config: JSON.stringify({ client_id: 'c', api_key: API_KEY }) });
});

test('a key in XLSX_FOR_AI_KEY wins over the saved file, even a damaged one', async () => {
  await withMcp(async ({ call, tools }) => {
    assert.equal(textOf(await call()), 'STUB TOOL RESULT: sheets = [Sheet1]');
    assert.equal(tools()[0].auth, `Bearer ${API_KEY}`);
  }, { env: { XLSX_FOR_AI_KEY: API_KEY }, config: '{oops' });
});

// ---------------------------------------------------------------------------
// the key states, read straight from lib/config.js
// ---------------------------------------------------------------------------

test('keyState: none, key (env or file) or damaged, for every shape of file', { skip: isRoot && 'root can read a mode-000 file' }, () => {
  assert.equal(typeof require('../../lib/config').keyState, 'function', 'lib/config.js exports keyState');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xfa-keystate-'));
  const saved = { dir: process.env.XFA_CONFIG_DIR, key: process.env.XLSX_FOR_AI_KEY };
  process.env.XFA_CONFIG_DIR = dir;
  delete process.env.XLSX_FOR_AI_KEY;
  const { keyState } = require('../../lib/config');
  assert.equal(typeof keyState, 'function', 'lib/config.js exports keyState');
  const f = path.join(dir, 'config.json');
  const put = (text, mode) => { fs.rmSync(f, { force: true }); if (text !== undefined) fs.writeFileSync(f, text, { mode: mode === undefined ? 0o600 : mode }); };
  try {
    put(undefined); assert.equal(keyState().state, 'none', 'no such file');
    put('{}'); assert.equal(keyState().state, 'none', 'an object with no api_key');
    put('{"client_id":"c","oauth_device_client_ids":{}}'); assert.equal(keyState().state, 'none');
    put('{"api_key":"xfa_k"}'); assert.deepEqual(keyState(), { state: 'key', key: 'xfa_k', source: 'file' });
    for (const bad of ['{oops', '', '[]', '"text"', 'null', '7', '{"api_key":5}', '{"api_key":""}', '{"api_key":["a"]}', '{"api_key":null}', '{"api_key":{"a":1}}', '{"api_key":true}']) {
      put(bad); assert.equal(keyState().state, 'damaged', `damaged: ${JSON.stringify(bad)}`);
    }
    put('{"api_key":"xfa_k"}', 0o000); assert.equal(keyState().state, 'damaged', 'unreadable');
    fs.chmodSync(f, 0o600);
    process.env.XLSX_FOR_AI_KEY = ' xfa_env ';
    assert.deepEqual(keyState(), { state: 'key', key: 'xfa_env', source: 'env' }, 'env wins over the file, trimmed');
    put('{oops'); assert.equal(keyState().source, 'env', 'env wins over a damaged file');
    process.env.XLSX_FOR_AI_KEY = '  ';
    assert.equal(keyState().state, 'damaged', 'blank setting counts as not set, so the damaged file shows');
  } finally {
    if (saved.dir === undefined) delete process.env.XFA_CONFIG_DIR; else process.env.XFA_CONFIG_DIR = saved.dir;
    if (saved.key === undefined) delete process.env.XLSX_FOR_AI_KEY; else process.env.XLSX_FOR_AI_KEY = saved.key;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// B: a damaged saved key
// ---------------------------------------------------------------------------

const DAMAGED = [
  ['bad JSON', '{oops'],
  ['empty file', ''],
  ['api_key is a number', '{"client_id":"c","api_key":5}'],
  ['api_key is a list', '{"client_id":"c","api_key":["xfa_a"]}'],
  ['api_key is empty text', '{"client_id":"c","api_key":""}'],
  ['the file holds a list', '[]'],
];

for (const [label, text] of DAMAGED) {
  test(`B: damaged saved key (${label}): nothing is sent, not on the second call either; the file is untouched until approval; approval replaces it`, async () => {
    await withMcp(async ({ stub, cfgFile, call, tools, cfg }) => {
      const first = textOf(await call());
      assert.match(first, /damaged/);
      assert.match(first, /this request was not run/);
      assert.match(first, /delete/);
      assert.ok(first.includes(cfgFile), 'names the real path');
      assert.doesNotMatch(first, /terminal/i);
      assert.ok(link(first), 'a link follows');
      assert.equal(tools().length, 0, 'nothing sent');
      assert.equal(fs.readFileSync(cfgFile, 'utf8'), text, 'the file is untouched while the link is shown');

      // The second call, before anyone approves: still nothing sent, still the same file, same link.
      const second = textOf(await call());
      assert.equal(tools().length, 0, 'the second call sends nothing');
      assert.equal(link(second), link(first));
      assert.equal(fs.readFileSync(cfgFile, 'utf8'), text, 'the file is still untouched');
      assert.equal(stub.state.deviceRequests, 1);

      await post(stub, '/__approve');
      assert.ok(await waitFor(() => { try { return JSON.parse(fs.readFileSync(cfgFile, 'utf8')).api_key === API_KEY; } catch (_) { return false; } }), 'approval replaces the damaged file');
      assert.equal(textOf(await call()), 'STUB TOOL RESULT: sheets = [Sheet1]');
      assert.equal(tools().length, 1);
      assert.equal(tools()[0].auth, `Bearer ${API_KEY}`);
      assert.deepEqual(fs.readdirSync(cfg).filter((f) => /\.tmp$/.test(f)), []);
    }, { config: text });
  });
}

test('B: an unreadable saved file (mode 000): nothing is sent on two calls, and approval replaces it', { skip: isRoot && 'root can read a mode-000 file' }, async () => {
  await withMcp(async ({ stub, cfgFile, call, tools }) => {
    fs.chmodSync(cfgFile, 0o000);
    assert.match(textOf(await call()), /damaged or cannot be read|damaged/);
    await call();
    assert.equal(tools().length, 0);
    await post(stub, '/__approve');
    assert.ok(await waitFor(() => { try { return JSON.parse(fs.readFileSync(cfgFile, 'utf8')).api_key === API_KEY; } catch (_) { return false; } }));
    assert.equal(textOf(await call()), 'STUB TOOL RESULT: sheets = [Sheet1]');
  }, { config: '{"api_key":"xfa_old"}' });
});

test('B: damaged saved key with no person (CI=true): an error that names how to repair it, no link, nothing sent', async () => {
  await withMcp(async ({ stub, call, tools, cfgFile }) => {
    const r = await call();
    assert.equal(r.isError, true);
    assert.match(textOf(r), /damaged/);
    assert.match(textOf(r), /xlsx-for-ai login --force/);
    assert.ok(textOf(r).includes(cfgFile));
    assert.doesNotMatch(textOf(r), /user_code|oauth/);
    assert.equal(tools().length, 0);
    assert.equal(stub.state.deviceRequests, 0);
  }, { config: '{oops', env: { CI: 'true' } });
});

test('B: `login --force` repairs a damaged config (it starts from an empty file)', async () => {
  const stub = await startStub();
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'xfa-keyless-'));
  const cfgFile = path.join(cfg, 'config.json');
  fs.writeFileSync(cfgFile, '{"client_id":"c","api_key":["xfa_a"]}');
  const env = { ...process.env, XLSX_FOR_AI_API: stub.base, XFA_CONFIG_DIR: cfg, XFA_NO_AUTO_UPDATE: '1' };
  for (const k of ['CI', 'GITHUB_ACTIONS', 'XLSX_FOR_AI_CI', 'XFA_NONINTERACTIVE', 'XLSX_FOR_AI_KEY']) delete env[k];
  const child = spawn(process.execPath, [path.join(ROOT, 'index.js'), 'login', '--force'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stderr.on('data', (c) => { out += c; });
  child.stdout.on('data', (c) => { out += c; });
  const exited = new Promise((r) => child.on('exit', r));
  try {
    assert.ok(await waitFor(async () => (await stats(stub)).deviceRequests >= 1));
    await post(stub, '/__approve');
    await Promise.race([exited, sleep(20000)]);
    assert.equal(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).api_key, API_KEY, out);
  } finally {
    child.kill('SIGTERM');
    await stub.close();
    fs.rmSync(cfg, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// C: a rejected saved key
// ---------------------------------------------------------------------------

test('C: a saved key the service rejects: one request that carried it, then the link; never a request without the key; the key stays', async () => {
  await withMcp(async ({ stub, cfgFile, call, tools }) => {
    const r = await call();
    assert.notEqual(r.isError, true);
    assert.match(textOf(r), /The sign-in saved on this computer was not accepted, so this request was not run/);
    assert.ok(link(textOf(r)));
    assert.doesNotMatch(textOf(r), /terminal/i);
    assert.equal(tools().length, 1);
    assert.equal(tools()[0].auth, 'Bearer xfa_old_key');
    await call();
    for (const t of tools()) assert.equal(t.auth, 'Bearer xfa_old_key', 'every request carried the saved key; none went out without one');
    assert.equal(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).api_key, 'xfa_old_key', 'kept until a new one is approved');
    assert.equal(stub.state.deviceRequests, 1);
  }, { config: '{"client_id":"c","api_key":"xfa_old_key"}' });
});

test('C: a rejected saved key with no person (CI=true): an error, no link, one request', async () => {
  await withMcp(async ({ stub, call, tools, cfgFile }) => {
    const r = await call();
    assert.equal(r.isError, true);
    assert.match(textOf(r), /saved sign-in on this computer was not accepted, so this request was not run/);
    assert.match(textOf(r), /xlsx-for-ai login --force/);
    assert.ok(textOf(r).includes(cfgFile));
    assert.doesNotMatch(textOf(r), /logout|log out|user_code/i);
    assert.equal(tools().length, 1);
    assert.equal(tools()[0].auth, 'Bearer xfa_old_key');
    assert.equal(stub.state.deviceRequests, 0);
  }, { config: '{"client_id":"c","api_key":"xfa_old_key"}', env: { CI: 'true' } });
});

// ---------------------------------------------------------------------------
// D: a rejected key in XLSX_FOR_AI_KEY
// ---------------------------------------------------------------------------

for (const ci of [false, true]) {
  test(`D: a rejected XLSX_FOR_AI_KEY (${ci ? 'CI=true' : 'with a person'}): one request that carried it, the setting named, no link, no sign-in started, same text`, async () => {
    await withMcp(async ({ stub, call, tools }) => {
      const r = await call();
      assert.equal(r.isError, true);
      const t = textOf(r);
      assert.match(t, /the key in the XLSX_FOR_AI_KEY setting was not accepted, so this request was not run/);
      assert.match(t, /Replace it with a valid key, or remove the setting/);
      assert.match(t, /Signing in again would not help/);
      assert.doesNotMatch(t, /xfa_bad|user_code|Open this link/);
      await call();
      assert.equal(tools().length, 2);
      for (const x of tools()) assert.equal(x.auth, 'Bearer xfa_bad');
      assert.equal(stub.state.deviceRequests, 0);
      assert.equal(stub.state.regCalls, 0);
    }, { env: ci ? { XLSX_FOR_AI_KEY: 'xfa_bad', CI: 'true' } : { XLSX_FOR_AI_KEY: 'xfa_bad' } });
  });
}

// ---------------------------------------------------------------------------
// E: no key sent, the service says this tool needs a sign-in
// ---------------------------------------------------------------------------

test('E: the 11 tools the service says need a sign-in (fixture): one request with no key, then the link; every other tool answers with no link', async () => {
  await withMcp(async ({ stub, call, rpc, tools }) => {
    const live = (await rpc('tools/list', {})).result.tools;
    const byName = new Map(live.map((t) => [t.name, t]));
    const argsFor = (tool, csv) => {
      const a = {};
      const props = (tool.inputSchema && tool.inputSchema.properties) || {};
      for (const k of (tool.inputSchema && tool.inputSchema.required) || []) {
        const p = props[k] || {};
        a[k] = k === 'file_path' ? csv : p.enum ? p.enum[0] : p.type === 'number' || p.type === 'integer' ? 1 : p.type === 'boolean' ? true : p.type === 'array' ? [] : p.type === 'object' ? {} : 'x';
      }
      return a;
    };
    const csv = path.join(os.tmpdir(), 'xfa-keyless-e.csv');
    fs.writeFileSync(csv, 'a,b\n1,2\n');
    for (const name of REFUSED) {
      assert.ok(byName.has(name), `${name} is in the package's own tool list`);
      const before = tools().length;
      const t = textOf(await call(name, argsFor(byName.get(name), csv)));
      assert.match(t, /^This needs a sign-in\. It is free\./, name);
      assert.ok(link(t), `${name} shows a link`);
      assert.doesNotMatch(t, /terminal|xlsx-for-ai login/i);
      assert.equal(tools().length - before, 1, `${name}: exactly one request`);
      assert.equal(tools()[before].auth, null);
      assert.equal(tools()[before].agent, 'xlsx-for-ai-mcp');
    }
    assert.equal(stub.state.deviceRequests, 1, 'one device request for all of them: the same link is shown again');
    for (const name of ['xlsx_list_sheets', 'xlsx_read', 'xlsx_eval', 'xlsx_check']) {
      const t = textOf(await call(name, argsFor(byName.get(name), csv)));
      assert.equal(t, 'STUB KEYLESS RESULT', name);
    }
    fs.rmSync(csv, { force: true });
  }, { env: { SLACK_BOT_TOKEN: 'xoxb-made-up', TEAMS_GRAPH_TOKEN: 'made-up' }, stubCfg: { keylessOpen: true } });
});

test('E: after approval the same tool is called again, with the new key', async () => {
  await withMcp(async ({ stub, cfgFile, call, tools }) => {
    assert.match(textOf(await call('xlsx_read_handle', { workbook_handle: 'h' })), /This needs a sign-in/);
    await post(stub, '/__approve');
    assert.ok(await waitFor(() => { try { return JSON.parse(fs.readFileSync(cfgFile, 'utf8')).api_key === API_KEY; } catch (_) { return false; } }));
    assert.equal(textOf(await call('xlsx_read_handle', { workbook_handle: 'h' })), 'STUB TOOL RESULT: sheets = [Sheet1]');
    assert.equal(tools()[tools().length - 1].auth, `Bearer ${API_KEY}`);
  });
});

test('E: a tool that needs a sign-in, with no person (CI=true) and no key: the automated-run sentence, no link', async () => {
  await withMcp(async ({ stub, call }) => {
    const r = await call('xlsx_read_handle', { workbook_handle: 'h' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /automated run, and it has no key/);
    assert.equal(stub.state.deviceRequests, 0);
  }, { env: { CI: 'true' } });
});

test('a key saved while a no-key call is in flight does not turn its 401 into "your saved sign-in was not accepted"', async () => {
  await withMcp(async ({ stub, cfgFile, call, tools }) => {
    await post(stub, '/__config', { toolDelayMs: 1500 });
    const pending = call('xlsx_read_handle', { workbook_handle: 'h' });
    assert.ok(await waitFor(() => tools().length === 1));
    fs.writeFileSync(cfgFile, '{"client_id":"c","api_key":"xfa_saved_meanwhile"}');
    const t = textOf(await pending);
    assert.equal(tools()[0].auth, null, 'the request itself carried no key');
    assert.match(t, /^This needs a sign-in\./);
    assert.doesNotMatch(t, /not accepted/);
  });
});

test('every sign-in text, in every case, names no terminal and no command for a person in an editor', async () => {
  await withMcp(async ({ call }) => {
    const t = textOf(await call('xlsx_read_handle', { workbook_handle: 'h' }));
    assert.doesNotMatch(t, /terminal|xlsx-for-ai login|command/i);
    assert.match(t, /Come back and ask again/);
  });
});

// ---------------------------------------------------------------------------
// Fix round (review R1-R3 at 7bd0804)
// ---------------------------------------------------------------------------

const http = require('node:http');

// R1: the saved file is read once per call, and that reading decides the call. A file that goes bad
// after the first look (here: while a 40 MB link is being downloaded) never becomes a call with no key.
test('R1: a saved key that goes damaged while a large link is downloaded: the request is never sent without the key', async () => {
  const big = 'a,b\n' + '1,2\n'.repeat(10 * 1024 * 1024);
  let cfgFileRef;
  const server = http.createServer((req, res) => {
    fs.writeFileSync(cfgFileRef, '{"client_id":"c","api_key":"xfa_cut');
    res.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Length': Buffer.byteLength(big) });
    res.end(big);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    await withMcp(async ({ cfgFile, call, tools }) => {
      cfgFileRef = cfgFile;
      const r = await call('xlsx_list_sheets', { file_path: `http://127.0.0.1:${server.address().port}/big.csv` });
      assert.match(textOf(r), /damaged/);
      assert.equal(tools().length, 0, 'nothing was sent, with or without a key');
      assert.equal(fs.readFileSync(cfgFile, 'utf8'), '{"client_id":"c","api_key":"xfa_cut', 'the file is untouched');
    }, { config: `{"client_id":"c","api_key":"${API_KEY}"}`, env: { XFA_ALLOW_PRIVATE_LINKS: '1' } });
  } finally {
    server.close();
  }
});

// R2: nothing but an approved sign-in overwrites a damaged file.
async function runCli(args, { env = {}, config = '{"client_id":"c","api_key":"xfa_cut' } = {}) {
  const stub = await startStub();
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'xfa-keyless-'));
  const cfgFile = path.join(cfg, 'config.json');
  fs.writeFileSync(cfgFile, config);
  const e = { ...process.env, XLSX_FOR_AI_API: stub.base, XFA_CONFIG_DIR: cfg, XFA_NO_AUTO_UPDATE: '1', ...env };
  for (const k of ['CI', 'GITHUB_ACTIONS', 'XLSX_FOR_AI_CI', 'XFA_NONINTERACTIVE']) delete e[k];
  if (!('XLSX_FOR_AI_KEY' in env)) delete e.XLSX_FOR_AI_KEY;
  const child = spawn(process.execPath, [path.join(ROOT, 'index.js'), ...args], { env: e, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stderr.on('data', (c) => { out += c; });
  child.stdout.on('data', (c) => { out += c; });
  const exited = new Promise((r) => child.on('exit', r));
  return { stub, cfg, cfgFile, child, exited, out: () => out, config, done: async () => { child.kill('SIGTERM'); await stub.close(); fs.rmSync(cfg, { recursive: true, force: true }); } };
}

for (const args of [['feedback', 'made up note'], ['--disable-telemetry'], ['--enable-telemetry']]) {
  test(`R2: \`${args[0]}\` leaves a damaged saved file as it is`, async () => {
    const r = await runCli(args);
    try {
      await Promise.race([r.exited, sleep(20000)]);
      assert.equal(fs.readFileSync(r.cfgFile, 'utf8'), r.config);
      if (args[0] !== 'feedback') assert.match(r.out(), /damaged/);
    } finally { await r.done(); }
  });
}

test('R2: `login --force` with XLSX_FOR_AI_KEY set leaves a damaged saved file as it is until approval', async () => {
  const r = await runCli(['login', '--force'], { env: { XLSX_FOR_AI_KEY: 'xfa_from_setting' } });
  try {
    assert.ok(await waitFor(async () => (await stats(r.stub)).deviceRequests >= 1));
    await sleep(500);
    assert.equal(fs.readFileSync(r.cfgFile, 'utf8'), r.config);
    await post(r.stub, '/__approve');
    await Promise.race([r.exited, sleep(20000)]);
    assert.equal(JSON.parse(fs.readFileSync(r.cfgFile, 'utf8')).api_key, API_KEY, r.out());
  } finally { await r.done(); }
});

// R3: the reason is worked out on each call, not saved with the waiting link.
test('R3: a damaged file the person then deletes: the next answer no longer says it is damaged', async () => {
  await withMcp(async ({ cfgFile, call }) => {
    const first = textOf(await call());
    assert.match(first, /damaged/);
    fs.unlinkSync(cfgFile);
    const next = textOf(await call('xlsx_read_handle', { workbook_handle: 'h' }));
    assert.match(next, /^This needs a sign-in\. It is free\./);
    assert.doesNotMatch(next, /damaged/);
    assert.equal(link(next), link(first), 'the same link is kept');
  }, { config: '{oops' });
});

test('R3: a link waiting for a no-key tool, then a saved key is rejected: the answer says so', async () => {
  await withMcp(async ({ cfgFile, call }) => {
    const first = textOf(await call('xlsx_read_handle', { workbook_handle: 'h' }));
    assert.match(first, /^This needs a sign-in\./);
    fs.writeFileSync(cfgFile, '{"client_id":"c","api_key":"xfa_old_key"}');
    const next = textOf(await call());
    assert.match(next, /was not accepted, so this request was not run/);
    assert.equal(link(next), link(first), 'the same link is kept');
  });
});

test('R3: a link waiting for a no-key tool, then the saved file is damaged: the answer says so', async () => {
  await withMcp(async ({ cfgFile, call }) => {
    const first = textOf(await call('xlsx_read_handle', { workbook_handle: 'h' }));
    fs.writeFileSync(cfgFile, '{oops');
    const next = textOf(await call());
    assert.match(next, /damaged/);
    assert.equal(link(next), link(first), 'the same link is kept');
  });
});
