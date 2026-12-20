#!/usr/bin/env node
'use strict';

/**
 * xlsx-for-ai CLI (2.0) — thin client over the hosted API.
 *
 * Usage:
 *   xlsx-for-ai <file.xlsx> [--json] [--md] [--sheet <name>] [--evaluate]
 *   xlsx-for-ai <file.xlsx> --clean [--execute] [--json] [--sheet <name>] [--detectors <list>]
 *   xlsx-for-ai --telemetry-status
 *   xlsx-for-ai --enable-telemetry
 *   xlsx-for-ai --disable-telemetry
 *
 * `xfa` is the short alias for `xlsx-for-ai` (same entrypoint) — e.g. `xfa
 * <file.xlsx>`, `xfa samples`, `xfa --version`. cursor-reads-xlsx is a
 * back-compat alias for the same command.
 */

const fs   = require('fs');
const path = require('path');

const { ensureRegistered, isCiEnvironment } = require('./lib/register');
const { sunsetSignal } = require('./lib/client');
const { runTool: callTool, releaseAll, packedResult } = require('./lib/files');
const { SUNSET_NOTICE_CLI } = require('./lib/notices');
const { updateNotice } = require('./lib/auto-upgrade');
const { surface4xx, surface5xx, scrubSensitive, surfaceAutomated401 } = require('./lib/inline-4xx');
const { looksLikeLink, LINK_NOT_SUPPORTED_MESSAGE, fileTooLargeSentence } = require('./lib/read-file');
const { downloadLink, linkFailedSentence } = require('./lib/fetch-link');
const {
  telemetryStatus,
  enableTelemetry,
  disableTelemetry,
} = require('./lib/config');

// ---------------------------------------------------------------------------
// Arg parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = { file: null, format: 'text', sheet: null, evaluate: false,
    telemetryStatus: false, enableTelemetry: false, disableTelemetry: false,
    privacyStrict: false, showVersion: false,
    clean: false, execute: false, detectors: null };
  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    if      (a === '--json')               opts.format = 'json';
    else if (a === '--md')                 opts.format = 'markdown';
    else if (a === '--evaluate')           opts.evaluate = true;
    else if (a === '--sheet')              { opts.sheet = argv[++i]; }
    else if (a === '--telemetry-status')   opts.telemetryStatus = true;
    else if (a === '--enable-telemetry')   opts.enableTelemetry = true;
    else if (a === '--disable-telemetry')  opts.disableTelemetry = true;
    else if (a === '--privacy=strict')     opts.privacyStrict = true;
    else if (a === '--version' || a === '-v') opts.showVersion = true;
    else if (a === '--clean')              opts.clean = true;
    else if (a === '--execute')            opts.execute = true;
    else if (a === '--detectors') {
      // Validate the next arg exists + isn't another flag — otherwise
      // `--detectors --json` would silently swallow `--json` as the
      // value. Caught by gpt-5 pre-push panel.
      const next = argv[++i];
      // Reject undefined, any `-`-prefixed token, or empty string —
      // `--detectors ""` would otherwise silently disable detection.
      // Caught by gpt-5 pre-push runs 2 + 3.
      if (next === undefined || next.startsWith('-') || next.trim() === '') {
        process.stderr.write('xlsx-for-ai: --detectors requires a non-empty value (comma-separated detector names)\n');
        process.exit(2);
      }
      opts.detectors = next;
    }
    else if (!a.startsWith('--'))          opts.file = a;
    i++;
  }
  return opts;
}

// ---------------------------------------------------------------------------
// --clean flag — data-cleaning pipeline (xlsx_data_clean tool)
// ---------------------------------------------------------------------------

async function runClean(opts, absPath) {
  const body = { file_path: absPath, mode: opts.execute ? 'execute' : 'diagnose' };
  if (opts.sheet) body.sheets = [opts.sheet];
  if (opts.detectors) body.detectors = opts.detectors.split(',').map((s) => s.trim()).filter(Boolean);

  let result;
  try {
    result = await callTool('xlsx_data_clean', body);
  } catch (err) {
    process.stderr.write(friendlyCliError('xlsx-for-ai --clean', err) + '\n');
    await releaseAll();
    process.exit(exitCodeFor(err));
  }

  const meta = (result && result._meta) || {};
  if (opts.format === 'json') {
    // Strip the cleaned-bytes blob from the JSON payload — it's
    // re-emitted as a saved file below so stdout JSON stays small
    // + human-readable.
    const jsonOut = { ...meta };
    delete jsonOut.file_b64;
    process.stdout.write(JSON.stringify(jsonOut, null, 2) + '\n');
  } else {
    // Default: print the receipt markdown the server already
    // synthesized.
    const text = (result.content || []).map((c) => c.text).join('\n');
    process.stdout.write(text + '\n');
  }

  // Execute mode + applied changes → save cleaned file next to the
  // source. Cross-platform path derivation via Node's path.parse
  // (caught by gpt-5 pre-push run 2): the earlier lastIndexOf('/')
  // shortcut broke on Windows backslash paths + on directories with
  // dots in the name. path.parse handles both.
  if (opts.execute && packedResult(result)) {
    let outPath = process.env.XFA_CLEAN_OUT;
    if (!outPath) {
      const parsed = path.parse(absPath);
      outPath = path.join(parsed.dir, `${parsed.name}-cleaned${parsed.ext || '.xlsx'}`);
    }
    if (path.resolve(outPath) === path.resolve(absPath)) {
      process.stderr.write('xlsx-for-ai --clean: refusing to overwrite source; set XFA_CLEAN_OUT to an explicit output path\n');
      await releaseAll(); process.exit(1);
    }
    try {
      fs.writeFileSync(outPath, Buffer.from(packedResult(result), 'base64'));
      process.stderr.write(`Cleaned file written to: ${outPath}\n`);
    } catch (e) {
      // Caught by gpt-5 pre-push run 2: writeFileSync throws on
      // missing directory / permissions / disk-full. Wrap so the
      // user sees a clear error + exit code, not a stack trace.
      process.stderr.write(`xlsx-for-ai --clean: failed to write ${outPath}: ${e.message}\n`);
      await releaseAll(); process.exit(1);
    }
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Stamp / Receipt subcommands — thin wrappers around the MCP tool relays.
//
// CLI surface (per ana/specs/stamp.md §4.2 + ana/specs/receipt.md §4.4):
//   xlsx-for-ai stamp <path> --checks <file.json> [--out <path>] [--exclude <s>...] [--supervisor <ver>]
//   xlsx-for-ai verify-stamp <path>
//   xlsx-for-ai receipt <path> --agent <name> [--display-name <s>] [--identity-url <u>]
//       [--source <name>=<sha256>...] [--prompt-hash <sha256>] [--mcp-tool <name>...]
//       [--description <s>] [--cover-sheet <s>...] [--out <path>]
//   xlsx-for-ai verify-receipt <path>
//
// Exit codes (per spec/stamp.md §4.9):
//   0 = success; 1 = verify returned valid=false; 2 = usage error;
//   3 = server-side error; 4 = local file error.
// ---------------------------------------------------------------------------

const STAMP_SUBCOMMANDS = new Set(['stamp', 'verify-stamp', 'receipt', 'verify-receipt']);
const HEAL_SUBCOMMANDS = new Set(['heal']);

// Strip _meta.file_b64 before writing the meta block to stdout. The
// stamped/receipted workbook can be megabytes; dumping it to a terminal
// or CI log clobbers scrollback AND leaks PII-bearing workbook contents
// to whatever consumes stdout. The file is already saved to disk via
// the sidecar / --out path; the b64 in stdout serves no consumer.
// Pre-Friday-external CRITICAL per the Tier-1 audit.
function metaForStdout(meta) {
  if (!meta || typeof meta !== 'object') return meta;
  const out = { ...meta };
  delete out.file_b64;
  return out;
}

// CLI-side error formatter. Same posture as friendlyErrorMessage in
// mcp.js: known operational codes get short, client-safe text; everything
// else collapses to a generic message. err.message can carry absolute
// file paths, upstream stack traces, and third-party HTTP response
// bodies — none of those belong in user-facing CLI stderr or in CI logs.
// Set XFA_DEBUG=1 to add the underlying message for incident triage, with
// tokens, keys, emails and file paths masked.
function friendlyCliError(prefix, err) {
  const code = err && err.code;
  if (err && err.userMessage) return `${prefix}: ${err.userMessage}`;
  const showRaw = process.env.XFA_DEBUG === '1';
  const base = (() => {
    switch (code) {
      case 'LOGIN_REQUIRED':        return `${prefix}: not signed in. Run \`xlsx-for-ai login\`, then retry.`;
      // The sign-in is waiting for the person: the message already carries the
      // link, the code and "run the same command again".
      case 'LOGIN_PENDING':         return `${prefix}: ${err.message}`;
      // The sign-in messages are fixed text from lib/login.js, never a server's
      // words and never a token, so the real reason (declined, expired, not
      // saved) is shown. The one path they can name is the person's own config
      // folder, when that folder is what has to be fixed.
      case 'LOGIN_FAILED':          return `${prefix}: ${String(err.message || 'sign-in failed.').replace(/^login:\s*/i, '')}`;
      case 'API_UNREACHABLE':       return `${prefix}: API is unreachable — check network connectivity.`;
      case 'API_SERVER_ERROR':      return surface5xx(prefix, err);
      // 4xx: surface the server's validation message (the caller's own
      // input shape, e.g. `Sheet "X" not found. Available sheets: ...`)
      // through the SAME sanitizer the MCP path uses. 5xx above stays
      // generic. XFA_DEBUG=1 still appends the masked underlying message.
      case 'API_CLIENT_ERROR':
        // The server turned the stored key down: name the one command that fixes it.
        // (An automated run has no person to sign in, so it keeps the server's words.)
        if (Number(err.status) === 401 && !isCiEnvironment()) {
          return `${prefix}: the saved sign-in was not accepted. Run \`xlsx-for-ai login --force\` to sign in again.`;
        }
        // An automated run has no person to sign in, so say what it needs instead
        // of repeating "Invalid or missing API key" (B2-8).
        if (Number(err.status) === 401) return surfaceAutomated401(prefix);
        return surface4xx(prefix, err);
      case 'EMPTY_FILE':            return `${prefix}: this file is empty.`;
      case 'LINK_NOT_SUPPORTED':    return `${prefix}: ${LINK_NOT_SUPPORTED_MESSAGE}`;
      case 'LINK_FETCH_FAILED':
      case 'LINK_NOT_SPREADSHEET':  return `${prefix}: ${linkFailedSentence(err)}`;
      case 'DISALLOWED_EXTENSION':  return `${prefix}: file must be a workbook (allowed: .xlsx/.xls/.xlsm/.xlsb/.csv/.ods/.fods/.numbers/.tsv).`;
      case 'FILE_TOO_LARGE':        return `${prefix}: ${fileTooLargeSentence(err)}`;
      case 'FILE_NOT_FOUND':        return `${prefix}: file not found.`;
      case 'SYMLINK_REJECTED':      return `${prefix}: refusing to read a symlink — pass the real file path.`;
      case 'NOT_REGULAR_FILE':      return `${prefix}: not a regular file (directory, device, or socket).`;
      case 'MISSING_TOKEN':         return `${prefix}: required token env var is not set.`;
      case 'RATE_LIMITED':          return surface4xx(prefix, { status: 429, payload: err && err.payload, message: err && err.message });
      default:                     return `${prefix}: request failed${code ? ` (code=${code})` : ''}.`;
    }
  })();
  // The underlying message can hold whatever a server sent back, so even the
  // debug line is masked (tokens, keys, emails, file paths) before it is shown.
  const raw = showRaw && err ? scrubSensitive(err.message) : '';
  return raw ? `${base}\nRaw: ${raw}` : base;
}

// Exit code for a failed request:
//   5  the service answered 501: this function is not built yet. Nothing is wrong
//      with the file or the command, and running it again changes nothing, so a
//      script can tell it apart from a failure worth retrying.
//   3  the service could not be reached, or had a server error: try again shortly.
//   1  anything else (the request was refused, the sign-in failed, ...).
const EXIT_NOT_BUILT_YET = 5;
function exitCodeFor(err) {
  if (err && err.code === 'API_SERVER_ERROR' && Number(err.status) === 501) return EXIT_NOT_BUILT_YET;
  return err && (err.code === 'API_UNREACHABLE' || err.code === 'API_SERVER_ERROR') ? 3 : 1;
}

// A web link given where a file path goes: one message and one exit code (4) on
// every command. The write is guarded so a closed stderr cannot turn the exit
// into an uncaught exception.
function exitIfLink(arg) {
  if (!looksLikeLink(arg)) return;
  try { process.stderr.write(`xlsx-for-ai: ${LINK_NOT_SUPPORTED_MESSAGE}\n`); } catch (_) { /* nowhere to show it */ }
  process.exit(4);
}

// Download a pasted link for the plain read; the temp copy is removed when the
// process exits. A link that cannot be opened gets one sentence and exit 4, the
// same code as every other link refusal.
async function downloadLinkOrExit(link) {
  try {
    const got = await downloadLink(link);
    process.once('exit', got.cleanup);
    return got.path;
  } catch (err) {
    const text = err && err.code === 'FILE_TOO_LARGE' ? fileTooLargeSentence(err) : linkFailedSentence(err);
    try { process.stderr.write(`xlsx-for-ai: ${text}\n`); } catch (_) { /* nowhere to show it */ }
    process.exit(4);
  }
}

function nextRequiredArg(argv, i, flag) {
  const v = argv[i + 1];
  if (v === undefined || v.startsWith('-')) {
    process.stderr.write(`xlsx-for-ai ${flag} requires a value\n`);
    process.exit(2);
  }
  return v;
}

function loadChecksFile(checksPath) {
  let raw;
  try { raw = fs.readFileSync(path.resolve(checksPath), 'utf8'); }
  catch (e) { process.stderr.write(`Cannot read --checks file: ${e.message}\n`); process.exit(4); }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (e) { process.stderr.write(`--checks file is not valid JSON: ${e.message}\n`); process.exit(2); }
  if (!Array.isArray(parsed)) {
    process.stderr.write('--checks file must contain a JSON array of {id, name, status, detail?}\n');
    process.exit(2);
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Heal subcommand — exposes the healer-deep HTTP routes from the CLI.
//
//   xlsx-for-ai heal <path>                                          diagnose-only (default)
//   xlsx-for-ai heal <path> --diagnose-only                          explicit form of the default
//   xlsx-for-ai heal <path> --operation <op> --params <json>         apply one cure operation
//   xlsx-for-ai heal <path> --intent <make-it-work|make-standalone|migrate>
//                           [--from <prefix>] [--to <prefix>]        intent-driven cure (plan + apply)
//                           [--confirm]                              required for --mode in_place
//   xlsx-for-ai heal <path> [--mode as_copy|in_place] [--out <path>] [--format text|json]
//
// The intent path requires the /api/v1/tools/xlsx_healer_intent route
// to be live; it's been deployed since 2026-06-04. `--from` and `--to`
// are required when intent=migrate (the route also enforces this); for
// other intents they're ignored.
// ---------------------------------------------------------------------------

const VALID_INTENTS = new Set(['make-it-work', 'make-standalone', 'migrate']);

async function runHealSubcommand(rest) {
  if (rest.length === 0 || rest[0].startsWith('-')) {
    process.stderr.write(
      'Usage: xlsx-for-ai heal <file.xlsx>\n' +
        '         [--diagnose-only]\n' +
        '         [--operation <op> --params <json>]\n' +
        '         [--intent <make-it-work|make-standalone|migrate> [--from <prefix>] [--to <prefix>] [--confirm]]\n' +
        '         [--mode as_copy|in_place] [--out <path>] [--format text|json]\n',
    );
    process.exit(2);
  }
  exitIfLink(rest[0]);
  const filePath = path.resolve(rest[0]);
  if (!fs.existsSync(filePath)) {
    process.stderr.write(`File not found: ${filePath}\n`);
    process.exit(4);
  }

  // Parse flags
  let diagnoseOnly = false;
  let operation = null;
  let paramsJson = null;
  let intent = null;
  let intentFrom = null;
  let intentTo = null;
  let confirm = false;
  let mode = 'as_copy';
  let outPath = null;
  let format = 'text';
  for (let i = 1; i < rest.length; i++) {
    const a = rest[i];
    if      (a === '--diagnose-only')   diagnoseOnly = true;
    else if (a === '--operation')       operation = nextRequiredArg(rest, i++, '--operation');
    else if (a === '--params')          paramsJson = nextRequiredArg(rest, i++, '--params');
    else if (a === '--intent')          intent     = nextRequiredArg(rest, i++, '--intent');
    else if (a === '--from')            intentFrom = nextRequiredArg(rest, i++, '--from');
    else if (a === '--to')              intentTo   = nextRequiredArg(rest, i++, '--to');
    else if (a === '--confirm')         confirm    = true;
    else if (a === '--mode')            mode       = nextRequiredArg(rest, i++, '--mode');
    else if (a === '--out')             outPath    = nextRequiredArg(rest, i++, '--out');
    else if (a === '--format')          format     = nextRequiredArg(rest, i++, '--format');
    else {
      process.stderr.write(`Unknown flag: ${a}\n`);
      process.exit(2);
    }
  }

  // Validate mutually-exclusive shapes early — clearer than letting
  // the server emit `conflicting_repair_directives` on its O8 check.
  const modeCount = (diagnoseOnly ? 1 : 0) + (operation ? 1 : 0) + (intent ? 1 : 0);
  if (modeCount > 1) {
    process.stderr.write(
      'xlsx-for-ai heal: --diagnose-only, --operation, and --intent are mutually exclusive — pick one.\n',
    );
    process.exit(2);
  }
  if (modeCount === 0) {
    // Default to diagnose-only — first-touch use of `xlsx-for-ai heal`
    // should show the user what's wrong before they pick a cure.
    diagnoseOnly = true;
  }
  if (intent !== null && !VALID_INTENTS.has(intent)) {
    process.stderr.write(
      `xlsx-for-ai heal: --intent must be one of: ${[...VALID_INTENTS].join(', ')} (got '${intent}')\n`,
    );
    process.exit(2);
  }
  if (intent === 'migrate' && (!intentFrom || !intentTo)) {
    process.stderr.write(
      'xlsx-for-ai heal: --intent migrate requires both --from <prefix> and --to <prefix>\n',
    );
    process.exit(2);
  }
  if (mode !== 'as_copy' && mode !== 'in_place') {
    process.stderr.write(`xlsx-for-ai heal: --mode must be 'as_copy' or 'in_place' (got '${mode}')\n`);
    process.exit(2);
  }
  if (mode === 'in_place' && !confirm && (operation || intent)) {
    // Server-side intent route enforces confirm for in_place — surface
    // the same gate client-side so the CLI's error message matches the
    // intent of the safety check (don't overwrite without confirmation).
    process.stderr.write(
      'xlsx-for-ai heal: --mode in_place requires --confirm (explicit overwrite gate)\n',
    );
    process.exit(2);
  }
  if (format !== 'text' && format !== 'json') {
    process.stderr.write(`xlsx-for-ai heal: --format must be 'text' or 'json' (got '${format}')\n`);
    process.exit(2);
  }

  await ensureRegistered();

  // ---- diagnose path -----------------------------------------------------
  if (diagnoseOnly) {
    let result;
    try {
      result = await callTool('xlsx_healer_diagnose', { file_path: filePath });
    } catch (err) {
      // friendlyCliError (defined above in this file) maps known
      // API error codes to short canned messages — raw err.message
      // is suppressed unless XFA_DEBUG=1 is set, so internal server
      // detail / paths / stack traces never reach the user's
      // terminal or CI logs by default. Same sanitization shape
      // the other subcommands use for API failures.
      process.stderr.write(friendlyCliError('xlsx-for-ai heal --diagnose-only', err) + '\n');
      await releaseAll();
      process.exit(exitCodeFor(err));
    }
    const meta = (result && result._meta) || {};
    if (format === 'json') {
      // metaForStdout strips file_b64 if present — diagnose has none,
      // but the helper is safe to call unconditionally.
      process.stdout.write(JSON.stringify(metaForStdout(meta) || {}, null, 2) + '\n');
    } else {
      const text = (result.content || []).map((c) => c.text).join('\n');
      process.stdout.write(text + '\n');
    }
    return 0;
  }

  // ---- cure or intent path -----------------------------------------------
  let result;
  let healLabel; // for the friendly error prefix
  if (intent) {
    // Intent path — server plans + applies. intent_params carries the
    // optional from/to prefix pair for the migrate intent.
    const intentParams = {};
    if (intentFrom) intentParams.from = intentFrom;
    if (intentTo)   intentParams.to   = intentTo;
    const body = { file_path: filePath, intent, mode };
    if (Object.keys(intentParams).length > 0) body.intent_params = intentParams;
    if (mode === 'in_place') body.confirm = true;
    healLabel = `--intent ${intent}`;
    try {
      result = await callTool('xlsx_healer_intent', body);
    } catch (err) {
      process.stderr.write(friendlyCliError(`xlsx-for-ai heal ${healLabel}`, err) + '\n');
      await releaseAll();
      process.exit(exitCodeFor(err));
    }
  } else {
    let cureParams = {};
    if (paramsJson !== null) {
      try {
        cureParams = JSON.parse(paramsJson);
      } catch (e) {
        process.stderr.write(`xlsx-for-ai heal: --params is not valid JSON: ${e.message}\n`);
        process.exit(2);
      }
      if (cureParams === null || typeof cureParams !== 'object' || Array.isArray(cureParams)) {
        process.stderr.write('xlsx-for-ai heal: --params must be a JSON object\n');
        process.exit(2);
      }
    }

    const body = { file_path: filePath, operation, cure_params: cureParams, mode };
    if (mode === 'in_place') body.confirm = true;
    healLabel = `--operation ${operation}`;
    try {
      result = await callTool('xlsx_healer_cure', body);
    } catch (err) {
      // Same sanitization shape as the diagnose path — friendlyCliError
      // (above) maps known codes to canned messages; raw err.message
      // only surfaces with XFA_DEBUG=1 for incident triage.
      process.stderr.write(friendlyCliError(`xlsx-for-ai heal ${healLabel}`, err) + '\n');
      await releaseAll();
      process.exit(exitCodeFor(err));
    }
  }

  const meta = (result && result._meta) || {};

  // Write the cured workbook to disk when `as_copy` mode produced
  // bytes. `in_place` mode is server-side conceptual; the client
  // still receives the cured bytes here (we'd overwrite the input
  // file). Refuse to overwrite the source unless the caller passed
  // --out explicitly.
  if (packedResult(result)) {
    let resolvedOut = outPath;
    if (!resolvedOut) {
      const parsed = path.parse(filePath);
      resolvedOut = path.join(parsed.dir, `${parsed.name}-healed${parsed.ext || '.xlsx'}`);
    }
    const sourceIsTarget = path.resolve(resolvedOut) === path.resolve(filePath);
    if (sourceIsTarget && mode !== 'in_place') {
      process.stderr.write(
        'xlsx-for-ai heal: refusing to overwrite source — pass --out <other-path> or --mode in_place\n',
      );
      await releaseAll(); process.exit(2);
    }
    try {
      fs.writeFileSync(resolvedOut, Buffer.from(packedResult(result), 'base64'));
    } catch (e) {
      process.stderr.write(`xlsx-for-ai heal: failed to write ${resolvedOut}: ${e.message}\n`);
      await releaseAll(); process.exit(4);
    }
    process.stderr.write(`Wrote ${resolvedOut}\n`);
  }

  if (format === 'json') {
    process.stdout.write(JSON.stringify(metaForStdout(meta) || {}, null, 2) + '\n');
  } else {
    const text = (result.content || []).map((c) => c.text).join('\n');
    process.stdout.write(text + '\n');
  }
  return 0;
}

async function runStampSubcommand(subcmd, rest) {
  if (rest.length === 0 || rest[0].startsWith('-')) {
    process.stderr.write(`Usage: xlsx-for-ai ${subcmd} <path> [...]\n`);
    process.exit(2);
  }
  exitIfLink(rest[0]);
  const filePath = path.resolve(rest[0]);
  if (!fs.existsSync(filePath)) {
    process.stderr.write(`File not found: ${filePath}\n`);
    process.exit(4);
  }
  await ensureRegistered();

  if (subcmd === 'stamp') {
    let checksPath = null, outPath = null, supervisor = null;
    const excludeSheets = [];
    for (let i = 1; i < rest.length; i++) {
      const a = rest[i];
      if (a === '--checks')          checksPath = nextRequiredArg(rest, i++, '--checks');
      else if (a === '--out')        outPath    = nextRequiredArg(rest, i++, '--out');
      else if (a === '--supervisor') supervisor = nextRequiredArg(rest, i++, '--supervisor');
      else if (a === '--exclude')    excludeSheets.push(nextRequiredArg(rest, i++, '--exclude'));
      else { process.stderr.write(`Unknown flag: ${a}\n`); process.exit(2); }
    }
    if (!checksPath) { process.stderr.write('--checks <file.json> is required for stamp\n'); process.exit(2); }
    const body = { file_path: filePath, checks: loadChecksFile(checksPath) };
    if (excludeSheets.length) body.exclude_sheets = excludeSheets;
    if (supervisor) body.generated_by = { npm: 'xlsx-for-ai@' + require('./package.json').version, supervisor };
    const result = await callServerForStamp('xlsx_stamp', body, outPath, filePath, '.stamped.xlsx');
    process.stdout.write(JSON.stringify(metaForStdout(result._meta) || {}, null, 2) + '\n');
    return 0;
  }

  if (subcmd === 'verify-stamp') {
    const body = { file_path: filePath };
    const result = await callTool('xlsx_verify_stamp', body);
    const meta = result._meta || {};
    process.stdout.write(JSON.stringify(metaForStdout(meta), null, 2) + '\n');
    return meta.valid === true ? 0 : 1;
  }

  if (subcmd === 'receipt') {
    let agentName = null, displayName = null, identityUrl = null;
    let promptHash = null, description = null, outPath = null;
    const sourceFileHashes = [];
    const mcpToolsCalled = [];
    const coverSheets = [];
    for (let i = 1; i < rest.length; i++) {
      const a = rest[i];
      if (a === '--agent')              agentName     = nextRequiredArg(rest, i++, '--agent');
      else if (a === '--display-name')  displayName   = nextRequiredArg(rest, i++, '--display-name');
      else if (a === '--identity-url')  identityUrl   = nextRequiredArg(rest, i++, '--identity-url');
      else if (a === '--prompt-hash')   promptHash    = nextRequiredArg(rest, i++, '--prompt-hash');
      else if (a === '--description')   description   = nextRequiredArg(rest, i++, '--description');
      else if (a === '--out')           outPath       = nextRequiredArg(rest, i++, '--out');
      else if (a === '--mcp-tool')      mcpToolsCalled.push(nextRequiredArg(rest, i++, '--mcp-tool'));
      else if (a === '--cover-sheet')   coverSheets.push(nextRequiredArg(rest, i++, '--cover-sheet'));
      else if (a === '--source') {
        const pair = nextRequiredArg(rest, i++, '--source');
        const eqIdx = pair.indexOf('=');
        if (eqIdx < 0) {
          process.stderr.write('--source requires <name>=<sha256> form\n');
          process.exit(2);
        }
        sourceFileHashes.push({ name: pair.slice(0, eqIdx), sha256: pair.slice(eqIdx + 1) });
      }
      else { process.stderr.write(`Unknown flag: ${a}\n`); process.exit(2); }
    }
    if (!agentName) { process.stderr.write('--agent <name> is required for receipt\n'); process.exit(2); }
    const body = { file_path: filePath, agent: { name: agentName } };
    if (displayName)  body.agent.display_name  = displayName;
    if (identityUrl)  body.agent.identity_url  = identityUrl;
    const inputs = {};
    if (sourceFileHashes.length) inputs.source_file_hashes = sourceFileHashes;
    if (promptHash)              inputs.prompt_hash         = promptHash;
    if (mcpToolsCalled.length)   inputs.mcp_tools_called    = mcpToolsCalled;
    if (Object.keys(inputs).length) body.inputs = inputs;
    if (description) body.description = description;
    if (coverSheets.length) body.covers_sheets = coverSheets;
    const result = await callServerForStamp('xlsx_receipt', body, outPath, filePath, '.receipted.xlsx');
    process.stdout.write(JSON.stringify(metaForStdout(result._meta) || {}, null, 2) + '\n');
    return 0;
  }

  if (subcmd === 'verify-receipt') {
    const body = { file_path: filePath };
    const result = await callTool('xlsx_verify_receipt', body);
    const meta = result._meta || {};
    process.stdout.write(JSON.stringify(metaForStdout(meta), null, 2) + '\n');
    return meta.valid === true ? 0 : 1;
  }
  return 2;
}

async function callServerForStamp(tool, body, explicitOutPath, sourcePath, sidecarSuffix) {
  let result;
  try {
    result = await callTool(tool, body);
  } catch (err) {
    process.stderr.write(friendlyCliError(`xlsx-for-ai ${tool}`, err) + '\n');
    await releaseAll();
    process.exit(exitCodeFor(err));
  }
  const meta = result._meta || {};
  if (!packedResult(result)) return result;
  let outPath = explicitOutPath;
  if (!outPath) {
    const parsed = path.parse(sourcePath);
    outPath = path.join(parsed.dir, `${parsed.name}${sidecarSuffix}`);
  }
  if (path.resolve(outPath) === path.resolve(sourcePath)) {
    process.stderr.write(`xlsx-for-ai ${tool}: refusing to overwrite source — pass --out <other-path>\n`);
    await releaseAll(); process.exit(2);
  }
  try { fs.writeFileSync(outPath, Buffer.from(packedResult(result), 'base64')); }
  catch (e) { process.stderr.write(`xlsx-for-ai ${tool}: failed to write ${outPath}: ${e.message}\n`); await releaseAll(); process.exit(4); }
  process.stderr.write(`Wrote ${outPath}\n`);
  return result;
}

// ---------------------------------------------------------------------------
// samples subcommand — copy the bundled demo workbooks into the cwd and print
// paste-ready prompts so a fresh install has something to run against.
// ---------------------------------------------------------------------------
const SAMPLE_FILES = ['reporting-pack-v1.xlsx', 'reporting-pack-v2.xlsx'];

function runSamplesSubcommand(rest) {
  const force = rest.includes('--force');
  const srcDir = path.join(__dirname, 'samples');
  const written = [];

  for (const name of SAMPLE_FILES) {
    const src = path.join(srcDir, name);
    if (!fs.existsSync(src)) {
      process.stderr.write(`xlsx-for-ai samples: bundled sample missing: ${src}\n`);
      return 1;
    }
    const dest = path.resolve(process.cwd(), name);
    if (fs.existsSync(dest) && !force) {
      process.stderr.write(`Skipped ${name} (already exists — pass --force to overwrite)\n`);
      written.push(dest);
      continue;
    }
    try {
      fs.copyFileSync(src, dest);
    } catch (e) {
      process.stderr.write(`xlsx-for-ai samples: could not write ${dest}: ${e.message}\n`);
      return 1;
    }
    process.stderr.write(`Wrote ${dest}\n`);
    written.push(dest);
  }

  const [v1, v2] = written;
  process.stdout.write(
    '\nDemo workbooks ready. Try these in your AI agent:\n\n' +
    `  • "Diff ${path.basename(v1)} against ${path.basename(v2)} and tell me what changed."\n` +
    `  • "Validate ${path.basename(v2)} and report whether it loads cleanly."\n` +
    `  • "Redact any PII in ${path.basename(v2)} and show me a manifest of what was found."\n` +
    `  • "Give me a one-call health report on ${path.basename(v1)}."  (xlsx_doctor)\n\n`,
  );
  return 0;
}

async function main() {
  // Subcommand dispatch — stamp/verify-stamp/receipt/verify-receipt
  // route through dedicated handlers; everything else uses the legacy
  // flag-only CLI (xlsx-for-ai <file> [--json|--md|--clean|...]).
  const argv = process.argv.slice(2);
  if (argv.length > 0 && STAMP_SUBCOMMANDS.has(argv[0])) {
    const code = await runStampSubcommand(argv[0], argv.slice(1));
    await releaseAll();
    process.exit(code);
  }
  if (argv.length > 0 && HEAL_SUBCOMMANDS.has(argv[0])) {
    const code = await runHealSubcommand(argv.slice(1));
    await releaseAll();
    process.exit(code);
  }
  if (argv.length > 0 && argv[0] === 'samples') {
    process.exit(runSamplesSubcommand(argv.slice(1)));
  }
  if (argv.length > 0 && argv[0] === 'login') {
    try {
      // Same test the request code and the MCP sign-in check use (B1-12): a saved
      // key counts as signed in whether or not the config also holds a client_id.
      if (require('./lib/config').hasStoredKey() && !argv.includes('--force')) {
        process.stderr.write('Already signed in. Use `xlsx-for-ai login --force` to sign in again.\n');
        process.exit(0);
      }
      await require('./lib/login').deviceLogin();
      process.exit(0);
    } catch (err) {
      process.stderr.write(`${err && err.message ? err.message : 'login failed'}\n`);
      process.exit(1);
    }
  }
  if (argv.length > 0 && argv[0] === 'setup') {
    process.exit(require('./lib/setup').runSetup(argv.slice(1)));
  }
  if (argv.length > 0 && (argv[0] === 'feedback' || argv[0] === 'support')) {
    const { runFeedbackSubcommand, runSupportSubcommand } = require('./lib/feedback');
    const rest = argv.slice(1);
    const code = argv[0] === 'feedback'
      ? await runFeedbackSubcommand(rest)
      : await runSupportSubcommand(rest);
    // exitCode + return (not process.exit) so buffered stdout/stderr flush
    // when piped.
    process.exitCode = code;
    return;
  }

  // Bare `xfa` or `xfa --help`: show how to read a file plus the orientation
  // block (the two inbound channels + the tool list). `--version` is handled
  // below via parseArgs, so it doesn't fall in here. (XLS-264)
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write('Usage: xfa <file.xlsx> [--json] [--md] [--sheet <name>] [--evaluate]\n');
    require('./lib/orientation').printOrientation();
    process.exit(0);
  }

  const opts = parseArgs(argv);

  if (opts.showVersion) { console.log(require('./package.json').version); return; }
  if (opts.telemetryStatus) { console.log(telemetryStatus()); return; }
  const setTelemetry = (change, done) => {
    try { change(); console.log(done); } catch (e) {
      if (!e || e.code !== 'CONFIG_DAMAGED') throw e;
      process.stderr.write(`${e.message}\n`); process.exitCode = 1;
    }
  };
  if (opts.enableTelemetry)  { setTelemetry(enableTelemetry, 'Telemetry enabled.'); return; }
  if (opts.disableTelemetry) { setTelemetry(disableTelemetry, 'Telemetry disabled.'); return; }

  if (!opts.file) {
    process.stderr.write('Usage: xfa <file.xlsx> [--json] [--md] [--sheet <name>] [--evaluate]\n');
    process.exit(1);
  }

  // A pasted link is downloaded to a private temp file and read like any other
  // file (XLS-4526). --clean saves its result next to the source, which a link
  // does not have, so it keeps the plain refusal.
  let absPath;
  if (looksLikeLink(opts.file) && !opts.clean) {
    absPath = await downloadLinkOrExit(opts.file);
  } else {
    exitIfLink(opts.file);
    absPath = path.resolve(opts.file);
    if (!fs.existsSync(absPath)) {
      process.stderr.write(`File not found: ${absPath}\n`);
      process.exit(1);
    }
  }

  // A person at a terminal gets the out-of-date check too (B3-6). It is looked up
  // in the background, never installs anything, and never holds the command up.
  // Piped runs (an assistant's shell, a script) only show what an earlier check saved.
  if (process.stderr.isTTY) {
    try {
      require('./lib/auto-upgrade')
        .checkForUpgrade({ currentVersion: require('./package.json').version, noticeOnly: true, log: () => {} })
        .catch(() => {});
    } catch (_) { /* never let a version check stop a command */ }
  }

  await ensureRegistered();

  // Privacy strict: --privacy=strict flag sets the env var for this process
  // so callTool() (which reads XFA_PRIVACY) adds the header automatically.
  if (opts.privacyStrict) {
    process.env.XFA_PRIVACY = 'strict';
  }

  // --clean diverts to the data-cleaning pipeline before falling
  // through to the default xlsx_read path.
  if (opts.clean) {
    await runClean(opts, absPath);
    return;
  }

  // Server format enum is 'md' | 'json' | 'sql'. The legacy CLI default 'text'
  // maps to the server's default (md). Don't send 'text' — server rejects it.
  const apiFormat = opts.format === 'text' ? undefined : opts.format;
  const body = {
    file_path: absPath,
    options: { format: apiFormat, evaluate: opts.evaluate },
  };
  // Omit sheet unless --sheet was given: an empty/null sheet name is read by the server as
  // the sheet named "", which answers 400 Sheet "" not found instead of the first sheet.
  if (opts.sheet) body.options.sheet = opts.sheet;

  let result;
  try {
    result = await callTool('xlsx_read', body);
  } catch (err) {
    process.stderr.write(friendlyCliError('xlsx-for-ai', err) + '\n');
    await releaseAll();
    process.exit(exitCodeFor(err));
  }

  const text = (result.content || []).map((c) => c.text).join('\n');
  process.stdout.write(text + '\n');
  printNotices();
}

// Notices go to stderr, after the result, so a pipe reading stdout is unaffected:
//   - the service has said the kind of key in use will stop working (B1-27);
//   - this copy is out of date (B3-6).
function printNotices() {
  const lines = [];
  if (sunsetSignal()) lines.push(SUNSET_NOTICE_CLI);
  try {
    const update = updateNotice(require('./package.json').version);
    if (update) lines.push(update);
  } catch (_) { /* no notice */ }
  for (const line of lines) {
    try { process.stderr.write(line + '\n'); } catch (_) { /* nowhere to show it */ }
  }
}

main().then(releaseAll).catch(async (err) => {
  process.stderr.write(friendlyCliError('xlsx-for-ai', err) + '\n');
  await releaseAll();
  process.exit(1);
});
