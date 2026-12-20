'use strict';

// XLS-12795: settings the service takes that the baked list (generated/tool-floor.generated.js) does not show yet.
// They are added next to the generated tools, never inside the generated file. Type and words are the live list's.
const FLOOR_EXTRAS = {
  xlsx_intake_rows: {
    output: {
      description: 'rows (default) returns the rows inline; rows_handle writes them as NDJSON behind a cache handle.',
      enum: ['rows', 'rows_handle'],
      type: 'string',
    },
  },
};

function addFloorExtras(tools) {
  for (const t of tools) {
    const extra = FLOOR_EXTRAS[t.name];
    if (!extra || !t.inputSchema || !t.inputSchema.properties) continue;
    t.inputSchema = { ...t.inputSchema, properties: { ...extra, ...t.inputSchema.properties } };
  }
}

module.exports = { addFloorExtras };
