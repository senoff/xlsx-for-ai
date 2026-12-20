'use strict';

// XLS-12573 (ruling F1/T1): the schema the caller was SHOWN is the schema used
// everywhere in the running server: the list, the required-argument check and the
// relay's argument filter. Real mcp.js over stdio against a stub service whose live
// list gives csv_check a new required argument and shopify_ups_feed a new option.

const { test } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const MCP_PATH = path.join(__dirname, '..', '..', 'mcp.js');
const { TOOLS } = require('../../mcp.js');

function liveList() {
  return TOOLS.map((t) => {
    const schema = JSON.parse(JSON.stringify(t.inputSchema || { type: 'object' }));
    if (t.name === 'csv_check') {
      schema.properties.new_req = { type: 'string' };
      schema.required = [...(schema.required || []), 'new_req'];
    }
    if (t.name === 'shopify_ups_feed') schema.properties.new_opt = { type: 'string' };
    return { name: t.name, inputSchema: schema, annotations: { title: t.name } };
  });
}

function startStub() {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET' && req.url.startsWith('/api/v1/tools/list')) {
        res.end(JSON.stringify({ tools: liveList() }));
        return;
      }
      // XLS-12767: a file goes to an upload link first; only the tool calls are recorded.
      if (req.url === '/api/v1/tools/xlsx_upload_link') {
        res.end(JSON.stringify({ content: [{ type: 'text', text: 'link' }], _meta: { upload_url: `http://127.0.0.1:${srv.address().port}/u/t${calls.length}`, file_handle: 'h1' } }));
        return;
      }
      if (req.url.startsWith('/u/')) { res.end('{"ok":true,"complete":true}'); return; }
      const m = req.url.match(/^\/api\/v1\/tools\/([a-z_]+)$/);
      if (req.method === 'POST' && m) {
        let body = {};
        try { body = JSON.parse(raw); } catch (_) {}
        calls.push({ tool: m[1], body });
        res.end(JSON.stringify({ content: [{ type: 'text', text: 'stub-ok' }] }));
        return;
      }
      res.end('{}');
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, calls })));
}

test('running server: a live option and a live required argument are listed, checked and delivered', async () => {
  const { srv, calls } = await startStub();
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'xfa-served-'));
  const child = spawn(process.execPath, [MCP_PATH], {
    env: {
      ...process.env,
      XLSX_FOR_AI_API: `http://127.0.0.1:${srv.address().port}`,
      XLSX_FOR_AI_KEY: 'test-key',
      XFA_CONFIG_DIR: cfg,
      XFA_NO_AUTO_UPDATE: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (c) => {
    buf += c.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      try { const o = JSON.parse(line); if (pending.has(o.id)) { pending.get(o.id)(o); pending.delete(o.id); } } catch (_) {}
    }
  });
  let nextId = 1;
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    setTimeout(() => reject(new Error(`${method} timed out`)), 15000).unref();
  });

  try {
    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    // The live catalog arrives in the background; wait until the list shows it.
    let tools = [];
    for (let i = 0; i < 40; i++) {
      tools = (await rpc('tools/list', {})).result.tools;
      const ups = tools.find((t) => t.name === 'shopify_ups_feed');
      if (ups && ups.inputSchema.properties.new_opt) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    const ups = tools.find((t) => t.name === 'shopify_ups_feed');
    assert.ok(ups && ups.inputSchema.properties.new_opt, 'the live option is listed');
    assert.ok(tools.find((t) => t.name === 'csv_check').inputSchema.required.includes('new_req'), 'the live required argument is listed');

    const csv = path.join(cfg, 'a.csv'); fs.writeFileSync(csv, 'a,b\n1,2\n');
    // A call that carries a file and the live option: the option reaches the service.
    const r1 = await rpc('tools/call', { name: 'shopify_ups_feed', arguments: { file_path: csv, new_opt: 'kept' } });
    assert.ok(!r1.result.isError, JSON.stringify(r1.result).slice(0, 300));
    const upsCall = calls.find((c) => c.tool === 'shopify_ups_feed');
    assert.ok(upsCall, 'the call reached the service');
    assert.equal(upsCall.body.new_opt, 'kept', 'the live option was delivered, not filtered out');
    assert.equal(upsCall.body.file_handle, 'h1', 'the file went up, the call carries its handle');
    assert.ok(!('file_b64' in upsCall.body), 'no packed text');

    // The live required argument is enforced locally, and delivered when given.
    const r2 = await rpc('tools/call', { name: 'csv_check', arguments: { file_path: csv } });
    assert.ok(r2.result.isError, 'a call without the live required argument is refused');
    assert.ok(!calls.some((c) => c.tool === 'csv_check'), 'the refused call never reached the service');
    const r3 = await rpc('tools/call', { name: 'csv_check', arguments: { file_path: csv, new_req: 'v' } });
    assert.ok(!r3.result.isError, JSON.stringify(r3.result).slice(0, 300));
    assert.equal(calls.find((c) => c.tool === 'csv_check').body.new_req, 'v', 'the live required argument was delivered');
  } finally {
    child.kill('SIGTERM');
    srv.close();
  }
});
