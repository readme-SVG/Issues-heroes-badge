import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';

import badgeHandler from '../api/index.js';
import healthHandler from '../api/health.js';

const realFetch = globalThis.fetch;
const realError = console.error;
const saved = [process.env.BANNED_WORDS_REPO, process.env.BANNED_WORDS_BRANCH];

function response() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    send(body) { this.body = body; return this; },
    json(body) { this.body = body; return this; },
  };
}

function githubResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, headers: new Headers(), json: async () => body, text: async () => body };
}

afterEach(() => {
  globalThis.fetch = realFetch;
  console.error = realError;
  for (const [index, name] of ['BANNED_WORDS_REPO', 'BANNED_WORDS_BRANCH'].entries()) {
    if (saved[index] === undefined) delete process.env[name];
    else process.env[name] = saved[index];
  }
});

describe('serverless handlers', () => {
  test('renders a safe 404 SVG for a missing repository', async () => {
    process.env.BANNED_WORDS_REPO = 'owner/api-missing';
    console.error = () => {};
    globalThis.fetch = async (url) => url.includes('/issues?')
      ? githubResponse(404, {})
      : githubResponse(200, { tree: [] });
    const res = response();
    await badgeHandler({ method: 'GET', query: { user: 'owner', repo: 'missing' } }, res);
    assert.equal(res.statusCode, 404);
    assert.match(res.body, /Repository not found/);
    assert.equal(res.headers['Content-Type'], 'image/svg+xml; charset=utf-8');
    assert.equal(res.headers['Cache-Control'], 'no-store');
  });

  test('keeps the badge available but hides unchecked names during a dictionary outage', async () => {
    process.env.BANNED_WORDS_REPO = 'owner/api-outage';
    console.error = () => {};
    globalThis.fetch = async (url) => {
      if (url.includes('/issues?')) return githubResponse(200, [{
        title: '<HeroeName|unchecked>', labels: [{ name: 'Valid' }], user: { login: 'author' },
      }]);
      return githubResponse(503, {});
    };
    const res = response();
    await badgeHandler({ method: 'GET', query: { user: 'owner', repo: 'repo' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.includes('unchecked'), false);
    assert.match(res.body, /Write-Issues/);
  });

  test('rejects unsupported methods for both endpoints', async () => {
    for (const handler of [badgeHandler, healthHandler]) {
      const res = response();
      await handler({ method: 'POST', query: {} }, res);
      assert.equal(res.statusCode, 405);
      assert.equal(res.headers.Allow, 'GET, HEAD');
      assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
    }
  });

  test('does not expose unexpected diagnostics errors', async () => {
    const original = Date.now;
    console.error = () => {};
    Date.now = () => { throw new Error('private detail'); };
    try {
      const res = response();
      await healthHandler({ method: 'GET', query: {} }, res);
      assert.equal(res.statusCode, 500);
      assert.deepEqual(res.body.errors, ['health: diagnostics could not be collected']);
    } finally {
      Date.now = original;
    }
  });
});
