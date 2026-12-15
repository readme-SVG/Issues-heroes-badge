import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';

import { fetchGitHubJson, fetchRawFile, GitHubRequestError, listFiles, repositoryIssuesPath } from '../lib/github.js';
import { isGitRef, readTarget } from '../lib/query.js';

const realFetch = globalThis.fetch;
const realWarn = console.warn;
const savedTokens = [process.env.GH_TOKEN, process.env.GITHUB_TOKEN];

function restore() {
  globalThis.fetch = realFetch;
  console.warn = realWarn;
  for (const [index, name] of ['GH_TOKEN', 'GITHUB_TOKEN'].entries()) {
    if (savedTokens[index] === undefined) delete process.env[name];
    else process.env[name] = savedTokens[index];
  }
}

function response(status = 200, { headers = {}, body = {} } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: async () => body,
    text: async () => typeof body === 'string' ? body : JSON.stringify(body),
  };
}

afterEach(restore);

describe('GitHub request boundaries', () => {
  test('rejects absolute, traversal and malformed API paths', async () => {
    for (const path of ['//evil.example', '/repos/../rate_limit', '/repos/%2e%2e/rate_limit', '/bad%']) {
      await assert.rejects(fetchGitHubJson(path), GitHubRequestError);
    }
    assert.deepEqual(readTarget(Object.create({ user: 'evil', repo: 'private' })), {
      owner: 'readme-SVG', repo: 'Issues-heroes-badge',
    });
    assert.equal(isGitRef('feature/moderation'), true);
    assert.equal(isGitRef('../main'), false);
  });

  test('follows redirects only within the original origin', async () => {
    delete process.env.GH_TOKEN;
    process.env.GITHUB_TOKEN = 'ghp_test';
    const seen = [];
    globalThis.fetch = async (url, init) => {
      seen.push({ url, headers: init.headers, redirect: init.redirect });
      return seen.length === 1
        ? response(301, { headers: { location: '/repos/new/name/issues' } })
        : response(200, { body: [] });
    };
    assert.deepEqual(await fetchGitHubJson('/repos/old/name/issues'), []);
    assert.equal(seen.length, 2);
    assert.equal(seen[1].url, 'https://api.github.com/repos/new/name/issues');
    assert.equal(seen[1].headers.Authorization, 'Bearer ghp_test');
    assert.equal(seen[1].redirect, 'manual');

    seen.length = 0;
    globalThis.fetch = async (url) => {
      seen.push(url);
      return response(302, { headers: { location: 'https://evil.example/collect' } });
    };
    await assert.rejects(fetchGitHubJson('/rate_limit'), /outside its origin/);
    assert.equal(seen.length, 1);
  });

  test('retries an exhausted token quota anonymously but not a permission error', async () => {
    delete process.env.GH_TOKEN;
    process.env.GITHUB_TOKEN = 'ghp_test';
    console.warn = () => {};
    const authorizations = [];
    globalThis.fetch = async (_url, init) => {
      authorizations.push(init.headers.Authorization ?? null);
      return authorizations.length === 1
        ? response(403, { headers: { 'x-ratelimit-remaining': '0' } })
        : response(200, { body: [] });
    };
    assert.deepEqual(await fetchGitHubJson('/rate_limit'), []);
    assert.deepEqual(authorizations, ['Bearer ghp_test', null]);

    authorizations.length = 0;
    globalThis.fetch = async (_url, init) => {
      authorizations.push(init.headers.Authorization ?? null);
      return response(403);
    };
    await assert.rejects(fetchGitHubJson('/rate_limit'), /HTTP 403/);
    assert.deepEqual(authorizations, ['Bearer ghp_test']);
  });

  test('encodes raw paths and keeps credentials off the raw host', async () => {
    process.env.GH_TOKEN = 'ghp_test';
    let seen;
    globalThis.fetch = async (url, init) => {
      seen = { url, headers: init.headers };
      return response(200, { body: 'rule' });
    };
    assert.equal(await fetchRawFile('owner', 'repo', 'feature/moderation', 'dir/a #?.txt'), 'rule');
    assert.equal(seen.url, 'https://raw.githubusercontent.com/owner/repo/feature/moderation/dir/a%20%23%3F.txt');
    assert.equal(seen.headers.Authorization, undefined);
    await assert.rejects(fetchRawFile('owner', 'repo', 'main', 'dir/../file.txt'), /Invalid GitHub file path/);
  });

  test('lists only safe blobs under the requested directory', async () => {
    globalThis.fetch = async () => response(200, { body: { tree: [
      { type: 'blob', path: 'dir/a.txt' },
      { type: 'blob', path: 'dir/../escape.txt' },
      { type: 'tree', path: 'dir/sub.txt' },
      { type: 'blob', path: 'other/a.txt' },
    ] } });
    assert.deepEqual(await listFiles('owner', 'repo', 'feature/moderation', 'dir/', '.txt'), ['dir/a.txt']);
    assert.equal(repositoryIssuesPath('owner', 'repo').includes('per_page=100'), true);
  });
});
