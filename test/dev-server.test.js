import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, describe, test } from 'node:test';

import { createDevServer } from '../scripts/dev-server.mjs';

let server;
let origin;

before(async () => {
  server = createDevServer();
  server.listen(0, '0.0.0.0');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
});

describe('local runtime', () => {
  test('serves only the documented static assets', async () => {
    const root = await fetch(`${origin}/`);
    assert.equal(root.status, 200);
    assert.match(root.headers.get('content-type'), /text\/html/);
    assert.equal(root.headers.get('x-content-type-options'), 'nosniff');

    const core = await fetch(`${origin}/validation.js`);
    assert.equal(core.status, 200);
    assert.match(core.headers.get('content-type'), /javascript/);
    assert.equal((await fetch(`${origin}/docs/validation.js`)).status, 200);

    for (const pathname of ['/package.json', '/lib/github.js', '/.git/config', '/%2e%2e/package.json']) {
      assert.equal((await fetch(`${origin}${pathname}`)).status, 404, pathname);
    }
  });

  test('rejects unsupported methods without calling upstream services', async () => {
    const staticResponse = await fetch(`${origin}/`, { method: 'POST' });
    assert.equal(staticResponse.status, 405);
    assert.equal(staticResponse.headers.get('allow'), 'GET, HEAD');

    const apiResponse = await fetch(`${origin}/api`, { method: 'POST' });
    assert.equal(apiResponse.status, 405);
    assert.equal(apiResponse.headers.get('allow'), 'GET, HEAD');
  });
});
