// Resolve the single-use URL only in memory. Playwright errors can include the full URL.
const { request } = require('node:http');
exports.openPreview = async (page, previewId) => {
  try {
    const res = await new Promise((ok, fail) => {
      const req = request(
        {
          socketPath: process.env.MARAPP_SOCKET || '/mar-app/relay.sock',
          path: '/preview',
          method: 'POST',
          agent: false
        },
        ok
      );
      req.on('error', fail);
      req.end(JSON.stringify({ previewId }));
    });
    let url = '';
    for await (const part of res) url += part;
    if (res.statusCode !== 200) throw Error();
    await page.goto(url);
    await page.waitForURL((u) => !u.hash);
  } catch {
    throw Error('Preview unavailable. Request a fresh preview and use a new page.');
  }
};
