'use strict';

// XLS-12767: for tests that stand in for `fetch` in this process. A file now goes to an upload link first (the
// link, then the bytes), and only then is the tool called. This answers the first two and hands the tool call
// to `onTool(url, init)`. `uploaded` collects the raw bytes that were PUT.
function doorFetch(onTool, uploaded = []) {
  const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
  return async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/api/v1/tools/xlsx_upload_link')) return json({ content: [{ type: 'text', text: 'link' }], _meta: { upload_url: 'https://api.example.test/u/t', file_handle: 'h1' } });
    if (u.includes('/u/')) {
      if (init.method === 'PUT') uploaded.push(Buffer.from(init.body));
      return json({ ok: true, complete: true });
    }
    return onTool(u, init);
  };
}

module.exports = { doorFetch };
