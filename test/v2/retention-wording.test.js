'use strict';

/**
 * XLS-12921: what the package and its docs say about how long a file is kept. A file is kept 60 minutes
 * from the last request on it, never more than 24 hours after upload. The table pins each place; the sweep
 * finds the old claims anywhere in what ships, and in the two docs read on GitHub.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

const S1 = 'Your file is kept for 60 minutes after your last request on it, and never more than 24 hours after upload.';
const S5 = 'An edit session is kept for 60 minutes after your last request on it, and never more than 24 hours after upload.';

// [file, place, old words that must be gone, new words (each with its neighbours, so one sentence cannot
// satisfy two places)]
const ROWS = [
  ['mcp.js', 'the edit path parameter',
    'A copy is kept for up to 60 minutes.',
    [`to edit. ${S1} When omitted, a fresh workbook is created.`]],
  ['lib/discover.js', 'the file_path parameter',
    'A copy is kept for up to 60 minutes.',
    [`do not open the file yourself. ${S1}`]],
  ['lib/files.js', 'the full-store error',
    'try again in an hour',
    ['there is no room for this file right now; a copy is removed 60 minutes after your last request on it, so try again later']],
  ['README.md', 'privacy modes',
    'turns off the 60-minute download copy of files a tool produces.',
    [`turns off the download copy of files a tool produces. ${S1} ${S5}`]],
  ['README.md', 'how files are sent, with sign-in',
    'Files are not persisted beyond the duration of a single request.',
    [`over HTTPS and processed in memory. ${S1} Sign-in is with a Google account;`]],
  ['README.md', 'the security section',
    'Files are not retained beyond the duration of a single request.',
    [`All file content is transmitted to \`https://api.xlsx-for-ai.dev\` over HTTPS. ${S1}`]],
  ['PRIVACY.md', 'what leaves your machine',
    'Some are kept for up to 60 minutes, or up to 4 hours for an edit session',
    [`for every tool call.** ${S1} ${S5}`, '(#what-happens-to-the-file-bytes)']],
  ['PRIVACY.md', 'file bytes in memory',
    'File bytes are processed in memory for the request.',
    ['File bytes are processed in memory.']],
  ['PRIVACY.md', 'in one sentence',
    'A file is held until its upload handle or download link expires (60 minutes; an edit session up to 4 hours).',
    [`**In one sentence:** ${S1} ${S5} No debugging copy is kept;`]],
  ['PRIVACY.md', 'temporary copies',
    'Each is deleted after 60 minutes (an edit session can keep its workbook up to 4 hours)',
    [`so you can download it. ${S1} ${S5} A download link serves only the account that produced it.`]],
  ['PRIVACY.md', 'the privacy level none',
    'turns off the 60-minute download copy',
    ['on every request, which turns off the download copy:']],
  ['WHY.md', 'the hosted API paragraph',
    'Files are processed in memory and are **not** persisted beyond the duration of a single request.',
    [`Files are processed in memory. ${S1}`]],
];

for (const [file, place, old, now] of ROWS) {
  test(`${file}, ${place}: the new words, not the old`, () => {
    const text = read(file);
    assert.ok(!text.includes(old), `${file} still says: ${old}`);
    for (const words of now) assert.ok(text.includes(words), `${file} does not say: ${words}`);
  });
}

const FALSE_CLAIMS = [
  /\b(5|five)[ -]?min/i,
  /\b4 hours/i, // not the "24 hours" of the true sentence
  /60-minute/i,
  /up to 60 minutes/i,
  /not (be )?retained/i,
  /not (be )?persisted/i,
  /single request/i,
  /deleted immediately/i,
  /never stored/i,
  /in an hour/i,
  /within the hour/i,
  /one hour/i,
  /processed in memory for the request/i,
];

// True where they stand: matched by file and exact words, and only those words are passed over.
const ALLOWED = {
  'generated/tool-floor.generated.js': 'Used for this request only; never stored or logged.',
  'lib/files.js': 'a copy not given back goes by itself within the hour',
};

test('no shipped file, and neither PRIVACY.md nor WHY.md, makes a false claim about how long a file is kept', () => {
  const shipped = JSON.parse(read('package.json')).files;
  const files = [...new Set([...shipped, 'README.md', 'PRIVACY.md', 'WHY.md'])]
    .filter((f) => !/^samples\/.*\.xlsx$/.test(f));
  const hits = [];
  for (const file of files) {
    read(file).split('\n').forEach((line, i) => {
      let words = line.replaceAll('**', '');
      if (ALLOWED[file]) words = words.replaceAll(ALLOWED[file], '');
      for (const claim of FALSE_CLAIMS) {
        const found = words.match(claim);
        if (found) hits.push(`${file}:${i + 1} "${found[0]}"`);
      }
    });
  }
  assert.deepEqual(hits, [], `false retention wording:\n${hits.join('\n')}`);
});
