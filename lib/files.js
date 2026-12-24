'use strict';

// XLS-12767: the one way a file leaves this computer, and the one way a tool is run. A file goes up as its own
// bytes to a one-time upload link (never packed text), in parts of 8 MB, and the tool is called with the handle
// the service gives back. runTool() is the only function that runs a tool: every command and MCP tool uses it.

const crypto = require('crypto');
const { openSpreadsheet } = require('./read-file');
const { apiBase, post, callTool } = require('./client');
const { keyState } = require('./config');

const PART = 8 * 1024 * 1024;
const KEEP_MS = 55 * 60 * 1000;      // a handle is trusted for 55 of its 60 minutes
const PARTIAL_MS = 30 * 60 * 1000;   // an upload cut off half way can be carried on this long
const MAX_HELD = 300 * 1024 * 1024;  // copies kept on the service for this process, before the oldest go back
const FIELDS = { file_path: 'file_handle', file_path_a: 'file_a_handle', file_path_b: 'file_b_handle', base_file_path: 'base_file_handle' };

const table = new Map();    // key -> {p: promise of the handle, at, handle}
const partial = new Map();  // key -> {up, at}: an upload cut off half way
const held = new Map();     // handle -> {size, at}: copies this process made on the service
const inUse = new Map();    // handle -> number of calls using it

const CHANGED = 'the file changed while it was being sent; try again when it is saved';
const LOST = "The upload didn't finish. Please try again.";
const fail = (message, code = 'UPLOAD_FAILED') => Object.assign(new Error(message), { userMessage: message, code });
const mb = (n) => Math.round(n / 1048576);
const strict = () => process.env.XFA_PRIVACY === 'strict';
const fromBuffer = (buf) => {
  if (!buf.length) throw Object.assign(new Error('this file is empty'), { code: 'EMPTY_FILE' });
  return { size: buf.length, read: (a, b) => buf.subarray(a, b), close() {} };
};

function sha256(src) {
  const h = crypto.createHash('sha256');
  for (let at = 0; at < src.size; at += PART) h.update(src.read(at, Math.min(at + PART, src.size)));
  return h.digest('hex');
}

// What a handle may be reused for: the same service, the same account, the same privacy mode, the same bytes.
function keyOf(hash) {
  const ks = keyState();
  const who = ks.state === 'key' ? crypto.createHash('sha256').update(ks.key).digest('hex').slice(0, 12) : 'none';
  return [apiBase(), who, strict() ? 's' : 'n', hash].join('|');
}

// ---- the upload ----------------------------------------------------------------------------------------------

async function head(url) {
  const res = await fetch(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(15000) }).catch(() => null);
  const off = res && res.ok ? res.headers.get('upload-offset') : null;
  return off === null ? null : Number(off);
}

async function begin(it) {
  const old = partial.get(it.key);
  partial.delete(it.key);
  if (old && Date.now() - old.at < PARTIAL_MS) {
    const off = await head(old.up.url);
    if (off !== null) { jump(old.up, it.src, off); return old.up; }
  }
  const meta = ((await post('/api/v1/tools/xlsx_upload_link', {}))._meta) || {};
  const link = new URL(meta.upload_url);
  // Only the path of the link is used: the file goes to our own address, whatever host the link names.
  return { url: apiBase() + link.pathname + link.search, handle: meta.file_handle, total: it.src.size, offset: 0, h: crypto.createHash('sha256') };
}

// The service has bytes we did not see arrive: take them as the file's own.
function jump(up, src, off) {
  if (off > up.offset) { up.h.update(src.read(up.offset, off)); up.offset = off; }
}

async function putPart(up, src, end) {
  const body = src.read(up.offset, end);
  const res = await fetch(up.url, {
    method: 'PUT', redirect: 'manual', body, signal: AbortSignal.timeout(60000),
    headers: { 'Content-Range': `bytes ${up.offset}-${end - 1}/${up.total}`, 'Content-Type': 'application/octet-stream' },
  });
  if (res.status >= 300 && res.status < 400) throw fail('the upload was sent somewhere else, so it was stopped. Nothing was sent anywhere else.');
  if (!res.ok) {
    const p = await res.json().catch(() => null);
    const code = p && (typeof p.error === 'string' ? p.error : p.error && p.error.code);
    const message = p && (p.message || (p.error && p.error.message));
    if (res.status === 507 && code === 'storage_full') throw Object.assign(new Error('storage full'), { code: 'STORAGE_FULL' });
    // A short part: the file got shorter. Parts the service lost: the file must go again (one new link, see sendAll).
    if (res.status === 400 && code === 'range_body_mismatch') throw fail(CHANGED, 'FILE_CHANGED');
    if (res.status === 416 || res.status === 409 || res.status === 410) throw fail(LOST, 'UPLOAD_LOST');
    if (res.status < 500) throw fail(message || 'this network blocked the upload');
    throw new Error(`upload part failed ${res.status}`);
  }
  up.h.update(body);
  up.offset = end;
}

// Sends parts until the end, or (stopBeforeLast) until only the last part is left.
async function pump(up, src, stopBeforeLast) {
  let dead = 0;
  while (up.offset < up.total) {
    const end = Math.min(up.offset + PART, up.total);
    if (stopBeforeLast && end === up.total) return;
    try { await putPart(up, src, end); dead = 0; continue; } catch (e) {
      if (e.userMessage) throw e;
      if (e.code === 'STORAGE_FULL') {
        if (up.freed) throw fail('there is no room for this file right now; a copy is removed 60 minutes after your last request on it, so try again later');
        up.freed = true; await releaseAll(); continue;
      }
      const off = await head(up.url);
      if (off !== null && off > up.offset) { jump(up, src, Math.min(off, up.total)); dead = 0; continue; }
      if (++dead >= 3) throw fail(`the connection dropped after ${mb(up.offset)} of ${mb(up.total)} MB. Ask again and it goes on from there.`);
    }
  }
}

// Uploads what is not already up. With two files, all but the last part of each go first, so neither
// handle starts its time before the other file is ready.
async function uploadAll(todo) {
  await Promise.all(todo.map(async (it) => { it.up = await begin(it); }));
  try {
    if (todo.length > 1) for (const it of todo) await pump(it.up, it.src, true);
    await Promise.all(todo.map((it) => pump(it.up, it.src, false)));
  } catch (e) {
    if (e.userMessage && /dropped/.test(e.message)) for (const it of todo) partial.set(it.key, { up: it.up, at: Date.now() });
    throw e;
  }
  for (const it of todo) if (it.up.h.digest('hex') !== it.hash) throw fail(CHANGED, 'FILE_CHANGED');
}

// Handles for these files (paths or bytes), one upload for the same bytes however many times they come.
async function sendAll(inputs, local) {
  for (let round = 0; ; round += 1) {
    const srcs = [];
    try {
      for (const x of inputs) srcs.push(typeof x === 'string' ? openSpreadsheet(local(x)) : fromBuffer(x));
      const todo = [];
      const waits = srcs.map((src) => {
        const hash = sha256(src);
        const key = keyOf(hash);
        const known = !strict() && table.get(key);
        if (known && Date.now() - known.at < KEEP_MS) return known.p;
        const entry = { at: Date.now() };
        entry.p = new Promise((resolve, reject) => { entry.resolve = resolve; entry.reject = reject; });
        entry.p.catch(() => {});
        if (!strict()) table.set(key, entry);
        todo.push({ src, hash, key, entry });
        return entry.p;
      });
      try {
        await uploadAll(todo);
      } catch (e) {
        for (const it of todo) { if (table.get(it.key) === it.entry) table.delete(it.key); it.entry.reject(e); }
        if ((e.code === 'FILE_CHANGED' || e.code === 'UPLOAD_LOST') && round === 0) continue;
        throw e;
      }
      for (const it of todo) {
        held.set(it.up.handle, { size: it.src.size, at: Date.now() });
        Object.assign(it.entry, { handle: it.up.handle, at: Date.now() }).resolve(it.up.handle);
      }
      return await Promise.all(waits);
    } finally { srcs.forEach((s) => s.close()); }
  }
}

// ---- giving copies back ----------------------------------------------------------------------------------------

function forget(handle) {
  held.delete(handle);
  for (const [k, e] of table) if (e.handle === handle) table.delete(k);
}
async function release(handle) { // one short try: a copy not given back goes by itself within the hour
  forget(handle);
  if (keyState().state === 'key') await post('/api/v1/cache/release', { handle }, { timeoutMs: 2000 }).catch(() => {});
}
async function releaseAll() {
  await Promise.all([...held.keys()].filter((h) => !inUse.get(h)).map(release));
}
async function trim() {
  let total = [...held.values()].reduce((n, v) => n + v.size, 0);
  for (const [h, v] of [...held].sort((a, b) => a[1].at - b[1].at)) {
    if (total <= MAX_HELD) return;
    if (inUse.get(h)) continue;
    total -= v.size;
    await release(h);
  }
}

// ---- running a tool --------------------------------------------------------------------------------------------

const lost = (e) => e && e.status === 400 && e.payload && e.payload.error && e.payload.error.reason === 'file_handle_not_found';
// out_path is where the person saves the result on this computer: it never goes into a request.
// body names files by path (a string, or bytes as a Buffer) in file_path, file_path_a, file_path_b, base_file_path.
// `local` turns a path the person gave into the path to read (a pasted link has a private copy).
async function runTool(name, { out_path: _saveHere, ...body }, local = (p) => p) {
  const fields = Object.keys(FIELDS).filter((k) => body[k] != null);
  if (!fields.length) return callTool(name, body);
  for (let again = false; ; again = true) {
    const handles = await sendAll(fields.map((k) => body[k]), local);
    handles.forEach((h) => inUse.set(h, (inUse.get(h) || 0) + 1));
    try {
      await trim();
      const sent = { ...body };
      fields.forEach((k, i) => { delete sent[k]; sent[FIELDS[k]] = handles[i]; });
      return await callTool(name, sent, { timeoutMs: 5 * 60 * 1000 });
    } catch (e) {
      // The service no longer has a copy: send once more and call once more, never twice.
      if (!again && lost(e)) { handles.forEach(forget); continue; }
      throw e;
    } finally { handles.forEach((h) => inUse.set(h, inUse.get(h) - 1)); }
  }
}

// The file a tool gave back, wherever the service put it.
const packedResult = (r) => (r._meta && (r._meta.file_b64 || (r._meta.executed && r._meta.executed.file_b64))) || r.file_b64;

module.exports = { runTool, releaseAll, packedResult };
