'use strict';

// XLS-12767: what may leave this computer is what the tool lists. checkArgs() runs before anything is sent.
// A name spelled another way (outPath, File_Path, options.sheet) is taken as the listed one. A name the tool
// does not list is never sent: a place on this computer stops the call, anything else is left out and said so.

const path = require('path');

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v) && !Buffer.isBuffer(v);
const fold = (k) => k.toLowerCase().replace(/[^a-z0-9]/g, '');
const PLACE_NAME = /^((out|output|result|export)(file)?(path|dir|folder|location|to|file|filename)|(save|saved|dest|destination)(file)?(path|dir|folder|location|to|as|in|name|filename)?|(local|source|input|base|spec|workbook)?(file)?path[ab]?|(target)?(folder|directory|dir))$/;
const PATH_VALUE = /^\s*(file:|sandbox:|(~|\$HOME|%\w+%)?[\\/][^\s\\/]|\.{1,2}[\\/]|[a-z]:[\\/]|(?!https?:)\S+\.(xlsx|xlsm|xlsb|xls|csv|tsv|ods|fods|dbf|numbers|zip|json)\s*$)/i;
const isPath = (v) => typeof v === 'string' && PATH_VALUE.test(v);
const isPlace = (k, v) => typeof v === 'string' && (isPath(v) || PLACE_NAME.test(fold(k)));

// A place on this computer inside the tool's own data (spec, cure_params, ...). The data is never changed here.
function placeInside(v, schema, at) {
  if (Array.isArray(v)) {
    for (const x of v) { const hit = placeInside(x, schema && schema.items, `${at}[]`); if (hit) return hit; }
  } else if (isObject(v)) {
    const props = schema && schema.properties;
    const ownKeys = isObject(schema && schema.additionalProperties); // the caller's own names: categories, columns
    for (const [k, x] of Object.entries(v)) {
      const listed = props && Object.hasOwn(props, k);
      if (!listed && [].concat(x).some((y) => typeof y === 'string' && ((!ownKeys && PLACE_NAME.test(fold(k))) || ((props || ownKeys) && isPath(y))))) return `${at}.${k}`;
      const hit = placeInside(x, listed ? props[k] : undefined, `${at}.${k}`);
      if (hit) return hit;
    }
  }
  return null;
}

function checkArgs(tool, given, schema) {
  const props = schema && schema.properties;
  if (!isObject(given) || !props || !Object.keys(props).length) return { args: given };
  // out_path stays on this computer, so every tool may be given it; filename is sent on purpose.
  const top = { ...props, out_path: {}, filename: {} };
  const own = (props.options && props.options.properties) || {};
  const find = (names, k) => (Object.hasOwn(names, k) ? k : Object.keys(names).find((n) => fold(n) === fold(k)));
  const args = {}; const options = {}; const unused = []; let sentOptions = false;
  const put = (box, names, k, v, label) => {
    const name = find(names, k);
    if (!name || (name !== k && Object.hasOwn(box, name))) return false;
    if (Object.hasOwn(box, name)) unused.push(label); else box[name] = v;
    return true;
  };
  // A name is shown as given unless it looks like a place itself; a message never repeats a path.
  const shown = (label) => (/[\\/:~]/.test(label) ? 'a name' : label);
  const opens = ['file_path', 'file_path_a', 'file_path_b', 'base_file_path'].filter((n) => n in props);
  const refuse = (label) => ({ refused: `"${shown(label)}" is not an argument of ${tool}, so nothing was sent. ${opens.length ? `The file to open goes in ${opens.join(' or ')}. ` : ''}The place to save goes in out_path.` });
  // Exact names first, so a second spelling never replaces them.
  const entries = Object.entries(given).filter(([k, v]) => v !== undefined && fold(k) !== 'options');
  for (const [k, v] of entries.sort(([a], [b]) => Object.hasOwn(top, b) - Object.hasOwn(top, a))) {
    if (put(args, top, k, v, k)) continue;
    if (isPlace(k, v)) return refuse(k);
    unused.push(k);
  }
  for (const [k0, box] of Object.entries(given).filter(([k]) => fold(k) === 'options')) {
    if (!isObject(box)) { if (box != null) unused.push(k0); continue; }
    sentOptions = true;
    for (const [k, v] of Object.entries(box)) {
      if (put(options, own, k, v, `options.${k}`) || put(args, top, k, v, `options.${k}`)) continue;
      if (isPlace(k, v)) return refuse(`options.${k}`);
      unused.push(`options.${k}`);
    }
  }
  if (props.options && sentOptions) args.options = options;
  if (args.file_url != null && !/^\s*https?:\/\//i.test(args.file_url)) return { refused: 'file_url takes a web link that starts with https://, so nothing was sent. A file on this computer goes in file_path.' };
  for (const k of ['file_handle', 'workbook_handle']) {
    if (args[k] != null && (typeof args[k] !== 'string' || /[\\/]/.test(args[k]) || isPath(args[k]))) return { refused: `${k} takes the handle from an earlier result, so nothing was sent.${'file_path' in props ? ' A file on this computer goes in file_path.' : ''}` };
  }
  // An object sent as text is read here, so what is inside it is checked too.
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && props[k] && ['object', 'array'].includes(props[k].type) && /^\s*[[{]/.test(v)) { try { args[k] = JSON.parse(v); } catch (_) { /* the service answers */ } }
  }
  for (const k of Object.keys(args)) {
    if (!(props[k] && props[k].enum && isPath(args[k]))) continue;
    return { refused: `"${k}" takes ${props[k].enum.join(' or ')}. Nothing was sent.` };
  }
  for (const k of ['file_name', 'filename']) if (typeof args[k] === 'string') args[k] = path.win32.basename(args[k]);
  for (const [k, v] of Object.entries(args)) {
    const hit = placeInside(v, top[k], k);
    if (hit) return refuse(hit);
  }
  const takes = Object.keys(props).join(', ');
  return { args, note: unused.length ? `Not used: ${unused.map(shown).join(', ')}. ${tool} takes ${takes}.` : '' };
}

module.exports = { checkArgs, placeInside };
