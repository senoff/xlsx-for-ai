'use strict';

/**
 * HTTP client for the xlsx-for-ai hosted API.
 *
 * Base URL: XLSX_FOR_AI_API env var || https://api.xlsx-for-ai.dev
 *
 * post(path, body, opts)         — POST JSON, returns parsed response body
 * callTool(toolName, body)       — POST /api/v1/tools/<toolName> with auth
 *
 * 15s per-attempt timeout, up to 3 attempts (45s ceiling). On retry the
 * AbortController for the prior attempt has already fired, so any
 * keep-alive socket undici held on the failing attempt is released
 * before the retry opens a fresh one. Surfaces phase timing to stderr
 * for production-incident diagnosis (SPM P1 2026-06-06: hosted tool
 * calls timing out in Claude Desktop — server saw ~200ms responses
 * but client saw 2-4 minute round-trips; the gap is in the connection
 * dial / IPC layer, observability captures which next time).
 */

const { keyState } = require('./config');
const { version: CLIENT_VERSION } = require('../package.json');

const DEFAULT_API = 'https://api.xlsx-for-ai.dev';
// Per-attempt timeout. Was 30s pre-3.0.7. Tighter so a stuck dial
// (IPv6 black hole, stale keep-alive) fails fast and the retry path
// reopens a fresh socket. 3 attempts × 15s = 45s ceiling, well under
// Claude Desktop's 60s client-side initialize timeout AND under the
// MCP tools/call timeout class.
const TIMEOUT_MS  = 15_000;
const MAX_ATTEMPTS = 3;

// Headers a caller's opts.headers may NOT override — the ones post() sets for
// correctness (content-type, auth) or diagnostics (the MCP telemetry pair).
// Lower-cased for case-insensitive comparison.
const RESERVED_HEADERS = new Set([
  'content-type',
  'authorization',
  'x-client-version',
  'x-xfa-privacy',
  'x-mcp-client-name',
  'x-mcp-client-version',
]);

function apiBase() {
  return (process.env.XLSX_FOR_AI_API || DEFAULT_API).replace(/\/$/, '');
}

// Per-runtime telemetry. The MCP `initialize` handshake carries
// clientInfo.name/version (which agent — Cursor / Codex / claude-code /
// Gemini-CLI — is driving us). mcp.js sets it once it's known; post()
// forwards it so the server can split door-traffic by runtime.
let mcpClientInfo = { name: undefined, version: undefined };
// Header values must be CRLF-free printable ASCII or undici throws; clientInfo
// is attacker-influenceable, so strip control/non-ASCII and cap length (the
// server caps at 128 too — keep client + server bounds aligned).
function sanitizeHeaderValue(v) {
  if (typeof v !== 'string' || v.length === 0) return undefined;
  const clean = v.replace(/[^\x20-\x7E]/g, '').trim().slice(0, 128);
  return clean.length > 0 ? clean : undefined;
}
// The fixed word that names the software, sent on a request that carries no key (set by the MCP server only).
let callerName = '';
function setCallerName(name) { callerName = name; }
function setMcpClientInfo(info) {
  mcpClientInfo = {
    name: sanitizeHeaderValue(info && info.name),
    version: sanitizeHeaderValue(info && info.version),
  };
}

// Stderr structured timing log. stdout is the MCP transport in the
// mcp-server context; never write timing data there.
function emitTiming(toolPath, attempt, phase, elapsedMs, extra) {
  // One-line JSON so future log-shipper can grep / parse. Kept compact
  // to stay inside Claude Desktop's MCP log buffer.
  const obs = {
    t: 'xlsx-for-ai-mcp.timing',
    path: toolPath,
    attempt,
    phase,
    elapsed_ms: Math.round(elapsedMs),
  };
  if (extra) Object.assign(obs, extra);
  try {
    process.stderr.write(JSON.stringify(obs) + '\n');
  } catch (_) {
    // EPIPE on stderr is swallowed by the mcp.js top-level guard;
    // here we just no-op so a missing log sink doesn't break the call.
  }
}

// Whether the service has said, in a response, that the kind of key this install
// uses will stop working (the `Sunset` and `X-XFA-Notice` headers, or
// `_meta.sunset` in the body). Only the fact is kept: the words and the date the
// service sends are meant for a terminal, so the package says its own (see
// lib/notices.js). It is never set by anything but a response.
let sunsetSignalSeen = false;
function noteSunsetHeaders(headers) {
  try {
    if (headers && (headers.get('sunset') || headers.get('x-xfa-notice'))) sunsetSignalSeen = true;
  } catch (_) { /* a response with no readable headers carries no signal */ }
}
function sunsetSignal() {
  return sunsetSignalSeen;
}

async function fetchWithTimeout(url, init, ms = TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function post(path, body, opts = {}) {
  const url = apiBase() + path;
  const headers = {
    'Content-Type': 'application/json',
    'X-Client-Version': CLIENT_VERSION,
  };

  // Where the key came from is kept on the request, so an error says what was sent, not what is saved now.
  let keySource = 'none';
  const ks = opts.auth !== false ? keyState() : { state: 'none' };
  // In the MCP server (it has a caller name) a damaged file stops the call here: never a call with no key.
  if (ks.state === 'damaged' && callerName) { const e = new Error('the saved key is damaged'); e.code = 'KEY_DAMAGED'; throw e; }
  if (ks.state === 'key') { headers['Authorization'] = `Bearer ${ks.key}`; keySource = ks.source; }
  if (keySource === 'none' && callerName) headers['X-XFA-Agent'] = callerName;

  // Privacy opt-out: XFA_PRIVACY=strict env var (or per-call override) adds
  // X-XFA-Privacy: strict to every request, preventing error-triggered capture.
  if (process.env.XFA_PRIVACY === 'strict' || opts.privacyStrict) {
    headers['X-XFA-Privacy'] = 'strict';
  }

  // Per-runtime telemetry — only when known and not in strict-privacy mode.
  // clientInfo.name/version is which MCP runtime is calling, not user content.
  if (!(process.env.XFA_PRIVACY === 'strict' || opts.privacyStrict)) {
    if (mcpClientInfo.name) headers['X-MCP-Client-Name'] = mcpClientInfo.name;
    if (mcpClientInfo.version) headers['X-MCP-Client-Version'] = mcpClientInfo.version;
  }

  // Caller-supplied extra headers (e.g. X-XFA-Internal to tag internal test
  // traffic so it doesn't inflate adoption stats). Sanitized like every other
  // header value — a key whose value is empty after sanitize is dropped. A
  // reserved header (Content-Type, Authorization, the telemetry pair) is NEVER
  // overridable here, and an invalid HTTP token name is skipped, so a caller
  // can only ADD a benign header, never clobber a load-bearing default.
  if (opts.headers && typeof opts.headers === 'object') {
    for (const [k, v] of Object.entries(opts.headers)) {
      const name = String(k).toLowerCase();
      if (RESERVED_HEADERS.has(name)) continue;
      if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(k)) continue;
      const clean = sanitizeHeaderValue(v);
      if (clean !== undefined) headers[k] = clean;
    }
  }

  const requestStart = Date.now();
  const jsonBody = JSON.stringify(body);
  // Byte length (UTF-8), not code-unit length — multi-byte chars in the
  // body would otherwise be undercounted in observability.
  const bodyBytes = Buffer.byteLength(jsonBody, 'utf8');
  // `attempt: -1` is the convention for non-attempt-scoped events
  // (per-request setup / teardown); keeps the 1..MAX_ATTEMPTS scope
  // unambiguous in log analysis.
  emitTiming(path, -1, 'send', 0, { body_bytes: bodyBytes });

  let res;
  let lastErr;
  let winningAttempt = -1;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const attemptStart = Date.now();
    try {
      res = await fetchWithTimeout(url, {
        method: 'POST',
        headers,
        body: jsonBody,
      }, opts.timeoutMs);
      const attemptElapsed = Date.now() - attemptStart;
      emitTiming(path, attempt, 'response-headers', attemptElapsed, {
        status: res.status,
      });
      lastErr = null;
      winningAttempt = attempt;
      break;
    } catch (err) {
      lastErr = err;
      const attemptElapsed = Date.now() - attemptStart;
      const errName = err && err.name ? err.name : 'Unknown';
      const errCode = err && err.code ? err.code : null;
      emitTiming(path, attempt, 'attempt-failed', attemptElapsed, {
        error_name: errName,
        error_code: errCode,
      });
      // A call given a long wait (a tool working on an uploaded file) that ran out of it is not run again.
      if (opts.timeoutMs && errName === 'AbortError') break;
      // No sleep between retries — let the underlying socket pool refresh
      // on the next fetch call. A sleep would just lengthen the total
      // wait and the SPM-evidenced symptom is already a dial stall that
      // a fresh socket fixes.
    }
  }

  if (!res) {
    const totalElapsed = Date.now() - requestStart;
    emitTiming(path, MAX_ATTEMPTS, 'all-attempts-failed', totalElapsed);
    const e = new Error(`xlsx-for-ai API unreachable: ${lastErr ? lastErr.message : 'unknown'}`);
    e.code = 'API_UNREACHABLE';
    throw e;
  }

  noteSunsetHeaders(res.headers);

  if (!res.ok) {
    let payload;
    try { payload = await res.json(); } catch (_) { payload = null; }
    // Prefer the structured `{code, message}` shape our server emits; the
    // top-level `error` / `message` fall-back keeps the older surfaces
    // working. `payload.error` could be an OBJECT — coerce to .message
    // first to avoid stringifying [object Object].
    const errField = payload?.error;
    const msg = (errField && typeof errField === 'object' ? errField.message : errField)
      || payload?.message
      || res.statusText;
    const totalElapsed = Date.now() - requestStart;
    emitTiming(path, winningAttempt, 'http-error', totalElapsed, { status: res.status });
    const e = new Error(`xlsx-for-ai API error ${res.status}: ${msg}`);
    e.status = res.status;
    e.keySource = keySource;
    e.payload = payload;
    e.code = res.status >= 500 ? 'API_SERVER_ERROR' : 'API_CLIENT_ERROR';
    throw e;
  }

  const json = await res.json();
  if (json && json._meta && json._meta.sunset) sunsetSignalSeen = true;
  const totalElapsed = Date.now() - requestStart;
  emitTiming(path, winningAttempt, 'body-complete', totalElapsed);
  return json;
}

async function callTool(toolName, body, opts) {
  return post(`/api/v1/tools/${toolName}`, body, opts);
}

module.exports = { apiBase, post, callTool, setMcpClientInfo, setCallerName, sunsetSignal };
