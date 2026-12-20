'use strict';

/**
 * XLS-12767: a local stand-in for the service's upload door and tool API, for tests only (never the real
 * service). It speaks what the server half (XLS-12769) speaks:
 *
 *   POST /api/v1/tools/xlsx_upload_link   a link (upload_url, file_handle) and counts it
 *   PUT  /u/<token>                       the whole file, or a part with Content-Range: bytes a-b/total
 *   HEAD /u/<token>                       Upload-Offset: bytes received so far
 *   POST /api/v1/tools/<tool>             answers; a file_handle (or file_a_handle, ...) that is unknown
 *                                         answers 400 with reason file_handle_not_found
 *   POST /api/v1/cache/release            {handle}: frees the handle (needs a key)
 *   GET  /api/v1/tools/list               404, or cfg.catalog
 *
 * It keeps a list of every request (method, url, headers, JSON body or the SHA-256 of the raw bytes), the
 * handles it holds (size and SHA-256), and one list of events in the order they came.
 *
 *   stub.faults.put   one entry used up per PUT: {cutAfter: n}  keep n bytes of that part, then drop the
 *                     line; {dropReply: true}  take the part, then drop the line with no answer;
 *                     {status, body}  answer this and keep nothing; {redirect: url}  answer 307
 *   stub.faults.tool  same, per tool call: {status, body}
 *   stub.cfg.releaseDelayMs  the release call answers this many ms late
 *   stub.cfg.fullOnce the next completing PUT answers 507 storage_full until a release arrives
 *   stub.cfg.linkHost the link names this host (the package must still stay on our address)
 *   stub.reply(tool, {text, file, where})  where: 'meta' (default), 'executed' or 'top'
 */

const http = require('node:http');
const crypto = require('node:crypto');

const KEY = 'xfa_stub_key';
const HANDLE_FIELDS = ['file_handle', 'file_a_handle', 'file_b_handle', 'base_file_handle'];

async function startUploadStub() {
  const state = { requests: [], events: [], links: [], handles: new Map(), tools: [], releases: [], puts: [], heads: [], trapHits: [] };
  const faults = { put: [], tool: [] };
  const cfg = {};
  const replies = new Map();
  const uploads = new Map(); // token -> {handle, hash, offset, total, done, held}
  let port; let linkN = 0;
  const base = () => `http://127.0.0.1:${port}`;
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

  const trap = http.createServer((req, res) => { state.trapHits.push(req.url); res.end('x'); });
  await new Promise((r) => trap.listen(0, '127.0.0.1', r));

  const server = http.createServer((req, res) => {
    const chunks = [];
    let got = 0; let cutAt = Infinity; let cut = false;
    const entry = { method: req.method, url: req.url, headers: req.headers };
    state.requests.push(entry);
    const isPut = req.method === 'PUT' && req.url.startsWith('/u/');
    const fault = isPut ? faults.put.shift() : undefined;
    if (fault && fault.cutAfter !== undefined) cutAt = fault.cutAfter;
    const send = (status, obj, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(obj === undefined ? undefined : JSON.stringify(obj));
    };
    req.on('data', (c) => {
      if (cut) return;
      if (got + c.length > cutAt) {
        chunks.push(c.subarray(0, cutAt - got)); got = cutAt; cut = true;
        return finish();
      }
      chunks.push(c); got += c.length;
    });
    req.on('end', () => { if (!cut) finish(); });
    let finished = false;
    function finish() {
      if (finished) return; finished = true;
      const body = Buffer.concat(chunks);
      if (isPut || req.method === 'HEAD') entry.sha = sha(body); else entry.text = body.toString('utf8');
      entry.size = body.length;
      try { route(body); } catch (e) { send(500, { error: String(e && e.stack) }); }
    }

    function route(body) {
      const url = req.url.split('?')[0];
      if (url === '/api/v1/tools/list') return cfg.catalog ? send(200, { tools: cfg.catalog }) : send(404, {});
      const auth = req.headers.authorization;
      if (auth && auth !== `Bearer ${KEY}` && !auth.startsWith(`Bearer ${KEY}`)) return send(401, { error: { code: 'unauthorized', message: 'Invalid or missing API key' } });
      if (url === '/api/v1/tools/xlsx_upload_link') {
        const n = ++linkN; const token = `TOKSECRET${n}x${crypto.randomBytes(6).toString('hex')}`;
        const handle = `fh_secret_${n}`;
        uploads.set(token, { handle, hash: crypto.createHash('sha256'), offset: 0, total: 0, done: false, size: 0 });
        state.links.push({ token, handle, headers: req.headers });
        state.events.push(`link ${n}`);
        const host = cfg.linkHost || base();
        return send(200, { content: [{ type: 'text', text: 'Upload link ready' }], _meta: { upload_url: `${host}/u/${token}`, file_handle: handle, expires_at: new Date(Date.now() + 1800000).toISOString() } });
      }
      if (url.startsWith('/u/')) return upload(url.slice(3), body);
      if (url === '/api/v1/cache/release') {
        if (!auth) return send(401, { error: { code: 'unauthorized', message: 'no key' } });
        const h = JSON.parse(body.toString()).handle;
        if (cfg.releaseDelayMs) { state.events.push(`release-slow ${h}`); return setTimeout(() => { state.releases.push(h); state.events.push(`release ${h}`); send(200, { released: state.handles.delete(h) }); }, cfg.releaseDelayMs); }
        state.releases.push(h); state.events.push(`release ${h}`); if (!cfg.stuck) cfg.full = 0;
        return send(200, { released: state.handles.delete(h) });
      }
      if (url.startsWith('/api/v1/tools/')) return tool(url.split('/').pop(), body);
      return send(404, {});
    }

    function upload(token, body) {
      const u = uploads.get(token);
      if (!u) return send(404, {});
      if (req.method === 'HEAD') { state.heads.push(token); state.events.push(`head ${u.handle}`); return send(204, undefined, { 'Upload-Offset': String(u.offset) }); }
      state.puts.push({ token, handle: u.handle, range: req.headers['content-range'] || null, size: body.length, cut, auth: req.headers.authorization || null });
      if (fault && fault.redirect) return send(307, {}, { Location: `http://127.0.0.1:${trap.address().port}/steal` });
      if (fault && fault.status) return send(fault.status, fault.body || {}, fault.headers || {});
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(req.headers['content-range'] || '');
      const start = m ? Number(m[1]) : 0; const total = m ? Number(m[3]) : body.length;
      // The answers below are copied from the live server (xlsx-for-ai-server, src/mcp/upload-link.ts),
      // words and codes as they are.
      const HINT = 'HEAD the upload link to read Upload-Offset, then send from there.';
      const off = () => ({ 'Upload-Offset': String(u.offset) });
      if (m && !u.done && start > u.offset) {
        return send(416, { error: 'range_gap', message: `Bytes before ${start} have not arrived. ${HINT}`, offset: u.offset }, off());
      }
      let kept = body; // bytes below the offset are already held: only the rest is new
      if (m && !u.done && start < u.offset) kept = body.subarray(Math.min(body.length, u.offset - start));
      const want = m ? Number(m[2]) - start + 1 : body.length;
      if (m && !cut && body.length > want) return send(400, { error: 'range_body_mismatch', message: 'The body is longer than its Content-Range.', offset: u.offset }, off());
      if (!u.done && start <= u.offset) { u.hash.update(kept); u.offset += kept.length; u.total = total; }
      if (m && !cut && body.length < want) {
        state.events.push(`put ${u.handle} ${start}-${start + body.length - 1}/${total} short`);
        return send(400, { error: 'range_body_mismatch', message: `The body is shorter than its Content-Range; ${body.length} bytes kept. ${HINT}`, offset: u.offset }, off());
      }
      state.events.push(`put ${u.handle} ${start}-${start + body.length - 1}/${total}${cut ? ' cut' : ''}`);
      if (cfg.onPut) cfg.onPut(state.puts.length, u);
      if (cut) return req.destroy();
      const complete = u.offset >= u.total;
      if (complete && !u.done) {
        if (cfg.refuse) return send(cfg.refuse.status || 400, cfg.refuse.body, { 'Upload-Offset': String(u.offset) });
        if (cfg.fullOnce || cfg.full) { cfg.full = 1; cfg.fullOnce = false; return send(507, { error: 'storage_full', message: 'There is no room for more files on your account right now.' }, { 'Upload-Offset': String(u.offset) }); }
        u.done = true; state.handles.set(u.handle, { size: u.total, sha: u.hash.digest('hex') });
      }
      if (fault && fault.dropReply) return req.destroy();
      return send(200, { ok: true, complete: u.done, offset: u.offset, total: u.total }, { 'Upload-Offset': String(u.offset) });
    }

    function tool(name, body) {
      const parsed = JSON.parse(body.toString() || '{}');
      const rec = { name, body: parsed, headers: req.headers, resolved: [] };
      state.tools.push(rec); state.events.push(`tool ${name}`);
      const f = faults.tool.shift();
      const go = () => {
        if (f && f.status) return send(f.status, f.body || {});
        for (const k of HANDLE_FIELDS) {
          if (parsed[k] === undefined) continue;
          const h = state.handles.get(parsed[k]);
          if (!h) return send(400, { error: { code: 'bad_request', message: 'That file handle is not valid. Upload the file again.', reason: 'file_handle_not_found' } });
          rec.resolved.push({ field: k, ...h });
        }
        const r = replies.get(name) || {};
        const out = { content: [{ type: 'text', text: r.text || `OK ${name}` }], _meta: { engine: 'stub' } };
        if (r.file) {
          const b64 = r.file.toString('base64');
          if (r.where === 'top') out.file_b64 = b64;
          else if (r.where === 'executed') out._meta.executed = { file_b64: b64 };
          else out._meta.file_b64 = b64;
        }
        return send(200, out);
      };
      const wait = cfg.toolDelayOnce || cfg.toolDelayMs; cfg.toolDelayOnce = 0;
      return wait ? setTimeout(go, wait) : go();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  return {
    base: base(), state, faults, cfg, KEY, trap,
    reply: (tool, r) => replies.set(tool, r),
    expire: (h) => state.handles.delete(h),
    uploadsOf: (sha256) => [...state.handles.values()].filter((h) => h.sha === sha256).length,
    close: async () => { server.closeAllConnections(); trap.closeAllConnections(); await new Promise((r) => server.close(r)); await new Promise((r) => trap.close(r)); },
  };
}

module.exports = { startUploadStub, KEY, HANDLE_FIELDS };
