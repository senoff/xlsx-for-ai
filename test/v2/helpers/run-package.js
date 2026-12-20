'use strict';

/**
 * XLS-12767: run the real mcp.js (over stdio) or the real index.js (the command line) against the
 * upload stub. Every run has its own config folder, so no real saved key is ever read.
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { KEY } = require('./upload-stub');

const ROOT = path.join(__dirname, '..', '..', '..');

function envFor(stub, cfg, extra = {}) {
  const e = { ...process.env, XLSX_FOR_AI_API: stub.base, XFA_CONFIG_DIR: cfg, XFA_NO_AUTO_UPDATE: '1', ...extra };
  for (const k of ['CI', 'GITHUB_ACTIONS', 'XLSX_FOR_AI_CI', 'XFA_NONINTERACTIVE', 'XFA_MAX_FILE_MB']) if (!(k in extra)) delete e[k];
  if (!('XLSX_FOR_AI_KEY' in extra)) delete e.XLSX_FOR_AI_KEY;
  if (!('XFA_PRIVACY' in extra)) delete e.XFA_PRIVACY;
  return e;
}

function tmpdir(prefix = 'xfa-12767-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// fn gets {call(name, args) -> result, rpc, cfg, stderr()}; the child is killed after.
async function withMcp(stub, fn, { env = {}, signedIn = false } = {}) {
  const cfg = tmpdir();
  const e = envFor(stub, cfg, signedIn ? { XLSX_FOR_AI_KEY: KEY, ...env } : env);
  const child = spawn(process.execPath, [path.join(ROOT, 'mcp.js')], { env: e, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = ''; child.stderr.on('data', (c) => { err += c; });
  let buf = ''; let nextId = 1; const waiters = new Map();
  child.stdout.on('data', (c) => {
    buf += c.toString('utf8'); let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      try { const o = JSON.parse(line); if (o.id !== undefined && waiters.has(o.id)) waiters.get(o.id)(o); } catch (_) { /* not JSON-RPC */ }
    }
  });
  const rpc = (method, params, ms = 120000) => new Promise((resolve, reject) => {
    const id = nextId++;
    const t = setTimeout(() => reject(new Error(`${method} did not answer in ${ms} ms`)), ms);
    waiters.set(id, (o) => { clearTimeout(t); resolve(o); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test-editor', version: '9' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const call = async (name, args) => {
    const r = await rpc('tools/call', { name, arguments: args });
    if (!r.result) throw new Error(`no result: ${JSON.stringify(r.error)}`);
    r.result.text = (r.result.content || []).map((c) => c.text).join('\n');
    return r.result;
  };
  try {
    return await fn({ call, rpc, cfg, stderr: () => err, dir: tmpdir() });
  } finally {
    child.kill('SIGTERM');
    fs.rmSync(cfg, { recursive: true, force: true });
  }
}

// One command-line run: resolves {code, stdout, stderr}. Signed in by the setting unless env says otherwise.
// (Async on purpose: the stub lives in this process, so a blocking spawn would stop it answering.)
function runCli(stub, args, { env = {}, cwd } = {}) {
  const cfg = tmpdir();
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [path.join(ROOT, 'index.js'), ...args], { env: envFor(stub, cfg, { XLSX_FOR_AI_KEY: KEY, ...env }), cwd });
    let stdout = ''; let stderr = '';
    c.stdout.on('data', (d) => { stdout += d; }); c.stderr.on('data', (d) => { stderr += d; });
    const t = setTimeout(() => c.kill('SIGKILL'), 120000);
    c.on('close', (code) => { clearTimeout(t); fs.rmSync(cfg, { recursive: true, force: true }); resolve({ code, stdout, stderr }); });
  });
}

// A file of made-up text with a name that must never be sent. `n` bytes at least; `salt` makes it unique.
function makeFile(dir, name, salt, n = 0) {
  const head = `id,note,padding-padding-padding\n1,${salt}\n`;
  const body = n > head.length ? Buffer.concat([Buffer.from(head), Buffer.alloc(n - head.length, 'abcdefghij,1\n')]) : Buffer.from(head);
  const p = path.join(dir, name);
  fs.writeFileSync(p, body);
  return { path: p, bytes: body };
}

module.exports = { withMcp, runCli, makeFile, tmpdir, ROOT };
