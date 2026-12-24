'use strict';

// XLS-12767: the tools that take a file, read from the real lists (the built-in tools and the generated list),
// and the one argument table. A tool that takes a file and has no row fails the guard: it is never skipped.
const path = require('node:path');
const { TOOLS } = require('../../../mcp.js');
const { GENERATED_FLOOR_TOOLS, GENERATED_FLOOR_ANNOTATIONS } = require('../../../generated/tool-floor.generated.js');

const EXCEPTIONS = new Set(['printful_catalog_import', 'printify_catalog_import']); // card D of XLS-12767
const FILE_INPUTS = ['file_path', 'file_path_a', 'file_b64', 'file', 'file_handle', 'base_file_path', 'base_file_b64', 'snapshot_b64'];
const NAME_IS_SENT = new Set(['xlsx_post_slack', 'xlsx_post_teams']); // they send the file's name when no filename is given (a fact of 4.4.0)

const takesFile = (t) => FILE_INPUTS.some((k) => k in ((t.inputSchema && t.inputSchema.properties) || {}));
const ALL = [...new Map([...GENERATED_FLOOR_TOOLS, ...TOOLS].map((t) => [t.name, t])).values()];
const FILE_TOOLS = ALL.filter((t) => takesFile(t) && !EXCEPTIONS.has(t.name));

// The one argument table. A value is the arguments besides the file (a function gets the folder).
const PREDICATE = [{ column: 'id', op: 'eq', value: 1 }];
const ROWS = {
  xlsx_read: {}, xlsx_list_sheets: {}, xlsx_schema: {}, xlsx_diff: {}, xlsx_write: {},
  xlsx_redact: (d) => ({ out_path: path.join(d, 'r.xlsx') }),
  xlsx_describe: {}, xlsx_filter: { predicates: PREDICATE },
  xlsx_aggregate: { group_by: ['id'], aggs: [{ column: 'id', fn: 'count' }] },
  xlsx_named_ranges: {}, xlsx_sort: { by: [{ column: 'id' }] }, xlsx_value_counts: { column: 'id' },
  xlsx_formulas: {}, xlsx_tables: {}, xlsx_pivot: { index: ['id'], values: ['id'] }, xlsx_eval: { formulas: ['1+1'] },
  xlsx_convert: (d) => ({ to: 'xlsm', out_path: path.join(d, 'c.xlsm') }),
  xlsx_data_clean: (d) => ({ mode: 'execute', out_path: path.join(d, 'dc.xlsx') }),
  xlsx_validate: {}, xlsx_data_validations: {}, xlsx_hyperlinks: {}, xlsx_topology: {}, xlsx_conditional_formats: {},
  xlsx_comments: {}, xlsx_doctor: {}, xlsx_form_controls: {}, xlsx_macros: {}, xlsx_merged_cells: {}, xlsx_workbook_views: {},
  xlsx_print_settings: {}, xlsx_properties: {}, xlsx_external_links: {}, xlsx_slicers_timelines: {}, xlsx_pivot_tables: {},
  xlsx_images: {}, xlsx_charts: {}, xlsx_protection: {}, xlsx_styles: {},
  xlsx_post_slack: { channel: 'C1', slack_token: 'xoxb-test' }, xlsx_post_teams: { team_id: 't', channel_id: 'c', graph_token: 'g' },
  xlsx_stamp: { checks: [] }, xlsx_verify_stamp: {}, xlsx_receipt: { agent_name: 'test-agent' }, xlsx_verify_receipt: {},
  xlsx_healer_diagnose: {}, xlsx_healer_cure: { operation: 'make_standalone' }, xlsx_healer_simulate: { accessible_paths: ['/x'] },
  xlsx_healer_intent: { intent: 'make-it-work' },
  importable_convert: { entity: 'products' },
  csv_check: {}, xlsx_check: {}, xlsx_intake_rows: {}, xlsx_pii_scan: {}, xlsx_pii_clean: { selection: { all: true } },
  xlsx_vault_scan: {}, xlsx_vault_cure: { selection: { all: true } },
  shopify_amazon_feed: {}, shopify_collections_import: {}, shopify_ebay_feed: { category_map: {}, options: {} },
  shopify_google_feed: {}, shopify_inventory_import: {}, shopify_metafields_safe_reimport: {}, shopify_product_metafields_import: {},
  shopify_products_import: {}, shopify_products_import_fix: {}, shopify_ups_feed: {}, shopify_url_redirects_import: {},
  shopify_variant_metafields_import: {},
};


module.exports = { ROWS, FILE_TOOLS, ALL, EXCEPTIONS, NAME_IS_SENT, GENERATED_FLOOR_TOOLS, GENERATED_FLOOR_ANNOTATIONS };
