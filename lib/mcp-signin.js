'use strict';

/**
 * Sign-in for the MCP server, which runs under a desktop app or editor with no
 * terminal.
 *
 * With no key, a tool call goes out with no key, and the service answers it. Only when
 * the service says that tool needs a sign-in (a 401 on a request that sent no key), or
 * a saved key is rejected or damaged, does the call answer with the sign-in link and
 * short code, using the same device login as `xlsx-for-ai login`.
 * The poll keeps running in the background; once the user approves, the key is
 * stored exactly as `xlsx-for-ai login` stores it, so the next tool call just
 * works with no restart.
 *
 *   - One device request at a time: a repeat call while sign-in is pending gets
 *     the same link and code back.
 *   - A code that expired, was declined or failed is dropped, so the next call
 *     starts a fresh one.
 *   - Never reads stdin, never writes stdout (stdout is the JSON-RPC channel),
 *     never runs at start-up: tools/list answers with no key.
 */

const { isCiEnvironment } = require('./register');
const { configPath } = require('./config');
const login = require('./login');

// Unref'd so a pending sign-in never keeps the server alive after the host
// closes the connection.
const unrefSleep = (ms) => new Promise((resolve) => {
  const t = setTimeout(resolve, ms);
  if (t.unref) t.unref();
});

function createMcpSignIn(deps = {}) {
  const start = deps.startDeviceRequest || login.startDeviceRequest;
  const poll = deps.pollDeviceLogin || login.pollDeviceLogin;
  const isCi = deps.isCiEnvironment || isCiEnvironment;
  const now = deps.now || Date.now;
  const sleep = deps.sleep || unrefSleep;
  const log = deps.log || ((s) => { try { process.stderr.write(s + '\n'); } catch (_) { /* no log sink */ } });

  let pending = null;   // { link, code, expiresAt, notice } while a sign-in is waiting
  let starting = null;  // promise for a device request that is in flight
  let lastFailure = null; // one short sentence: why the last sign-in did not finish

  async function begin() {
    const req = await start();
    const ttlMs = (Number(req.expiresIn) || 900) * 1000;
    const entry = {
      link: req.verificationUriComplete || req.verificationUri,
      code: req.userCode,
      expiresAt: now() + ttlMs,
      // Why this is a fresh link: the last sign-in was declined, ran out, or
      // could not be saved; or the saved key was turned down.
      failure: lastFailure,
    };
    lastFailure = null;
    pending = entry;
    // Detached on purpose. Whatever the outcome, this entry is dropped so the
    // next call either sees the stored key or starts a fresh code. A failure is
    // remembered so the next answer can say what happened before the new link.
    poll(req, { sleep, now }).then(
      () => { if (pending === entry) pending = null; },
      (err) => {
        if (pending === entry) pending = null;
        lastFailure = failureSentence(err);
        log(`xlsx-for-ai-mcp: sign-in ended (${(err && err.code) || 'error'})`);
      }
    );
    return entry;
  }

  /**
   * A fresh sign-in link on this same request, with `notice` as its first line (the
   * reason). The stored key, if any, is left alone until a new one is saved. The same
   * link is returned while one is waiting. Resolves to null in an automated run, where
   * there is no person to sign in.
   */
  async function offer(notice = NEEDS_SIGN_IN) {
    if (isCi()) return null;
    // The reason is chosen on each call; only the link and the last failure are kept.
    const said = (e) => ({ ...e, notice: [e.failure, notice].filter(Boolean).join(' ') });
    if (pending && pending.expiresAt > now()) return said(pending);
    pending = null;
    if (!starting) starting = begin().finally(() => { starting = null; });
    return said(await starting);
  }

  return { offer };
}

const NEEDS_SIGN_IN = 'This needs a sign-in. It is free.';
const REJECTED_NOTICE = 'The sign-in saved on this computer was not accepted, so this request was not run. Here is a new link to sign in again.';
const SIGN_IN_PROBLEM = {
  damaged: {
    notice: () => `The sign-in saved on this computer (${configPath()}) is damaged, so this request was not run. Here is a new link to sign in again.`,
    tail: () => `To go on without signing in, delete ${configPath()}.`,
    error: () => `the saved sign-in file ${configPath()} is damaged or cannot be read, so this request was not run. Run "xlsx-for-ai login --force" on a computer with a terminal, or delete that file to go on without signing in.`,
  },
  file: {
    notice: () => REJECTED_NOTICE,
    error: () => `the saved sign-in on this computer was not accepted, so this request was not run. Run "xlsx-for-ai login --force" on a computer with a terminal, or delete ${configPath()} to go on without one.`,
  },
};
const ENV_KEY_REFUSED = 'the key in the XLSX_FOR_AI_KEY setting was not accepted, so this request was not run. Replace it with a valid key, or remove the setting to go on without signing in. Signing in again would not help, because the setting is used before any saved sign-in.';

// The reply for a request that must not run: a damaged saved key ('damaged'), or a 401 by what the request
// sent ('env', 'file', or 'none' = the tool needs a sign-in). A link when a person is there, else an error.
// Resolves to null only for 'none' with no person, so the caller's own automated-run text applies.
async function signInReply(tool, kind) {
  if (kind === 'env') return { isError: true, content: [{ type: 'text', text: `xlsx-for-ai error: ${tool}: ${ENV_KEY_REFUSED}` }] };
  const p = SIGN_IN_PROBLEM[kind] || {};
  const info = await defaultSignIn.offer(p.notice && p.notice());
  if (info) return { content: [{ type: 'text', text: [signInMessage(info), p.tail && p.tail()].filter(Boolean).join('\n\n') }] };
  return p.error ? { isError: true, content: [{ type: 'text', text: `xlsx-for-ai error: ${tool}: ${p.error()}` }] } : null;
}

// One short sentence saying why the last sign-in did not finish.
function failureSentence(err) {
  switch (err && err.reason) {
    case 'declined': return 'The last sign-in was declined, so nothing was saved.';
    case 'expired': return 'The last sign-in link ran out of time before it was approved.';
    case 'not_issued': return 'You approved the last sign-in, but the service could not create your key, so you are not signed in yet.';
    case 'not_saved': return 'You approved the last sign-in, but the key could not be saved on this computer (the ~/.xlsx-for-ai folder may not be writable), so you are not signed in yet.';
    case 'unreachable': return 'The sign-in service stopped answering before the last sign-in finished.';
    case 'refused': return 'The sign-in service turned down the request, and asking again will not change that. Update xlsx-for-ai to the newest version, or report it at https://github.com/senoff/xlsx-for-ai/issues.';
    default: return 'The last sign-in did not finish.';
  }
}

function signInMessage(info, now = Date.now()) {
  const minutes = Math.max(1, Math.round((info.expiresAt - now) / 60000));
  return [
    info.notice || NEEDS_SIGN_IN,
    '',
    'Please show the user this message, including the link:',
    '',
    `1. Open this link in a browser: ${info.link}`,
    `2. Check that it shows the code ${info.code}, then approve.`,
    '3. Come back and ask again. The same request will work, with no restart.',
    '',
    `The link works for about ${minutes} minutes.`,
  ].join('\n');
}

const defaultSignIn = createMcpSignIn();

module.exports = {
  createMcpSignIn,
  signInMessage,
  failureSentence,
  signInReply,
};
