import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { canModerate, createPatternLoader, resolveDictionarySource } from '../lib/dictionaries.js';

const SOURCE = { owner: 'owner', name: 'repo', branch: 'main' };
const logger = { warn() {}, error() {} };

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe('dictionary loader', () => {
  test('shares cold requests and preserves fail-fast semantics', async () => {
    const gate = deferred();
    let calls = 0;
    const load = createPatternLoader({
      getSource: () => SOURCE,
      list: () => { calls += 1; return gate.promise; },
      fetchFile: async () => 'rule',
      logger,
    });

    const soft = load();
    const strict = load({ failFast: true });
    gate.reject(new Error('offline'));

    assert.equal(canModerate(await soft), false);
    await assert.rejects(strict, /offline/);
    assert.equal(calls, 1);
    assert.equal(canModerate(await load()), false);
    assert.equal(calls, 1);
  });

  test('marks partial indexes incomplete and retains a complete stale snapshot', async () => {
    let now = 0;
    let fail = false;
    const load = createPatternLoader({
      getSource: () => SOURCE,
      list: async () => ['one.txt', 'two.txt'],
      fetchFile: async (_owner, _repo, _branch, file) => {
        if (fail && file === 'two.txt') throw new Error('offline');
        return file === 'one.txt' ? 'one' : 'two';
      },
      now: () => now,
      ttlMs: 100,
      retryMs: 20,
      logger,
    });

    const first = await load();
    assert.equal(first.complete, true);
    assert.equal(first.matches('two'), true);

    fail = true;
    now = 100;
    assert.equal(await load(), first);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(await load(), first);
    assert.equal(first.matches('two'), true);
  });

  test('does not cache an empty result as a healthy index', async () => {
    let calls = 0;
    const load = createPatternLoader({
      getSource: () => SOURCE,
      list: async () => { calls += 1; return ['empty.txt']; },
      fetchFile: async () => '',
      logger,
    });
    assert.equal(canModerate(await load()), false);
    await assert.rejects(load({ failFast: true }), /no moderation patterns/);
    assert.equal(calls, 1);
  });

  test('reports partial cold loads without allowing unchecked names', async () => {
    const load = createPatternLoader({
      getSource: () => SOURCE,
      list: async () => ['one.txt', 'two.txt'],
      fetchFile: async (_owner, _repo, _branch, file) => {
        if (file === 'two.txt') throw new Error('offline');
        return 'one';
      },
      logger,
    });
    const index = await load();
    assert.equal(index.size, 1);
    assert.equal(index.complete, false);
    assert.equal(canModerate(index), false);
  });

  test('accepts slash-containing refs but rejects unsafe source values', () => {
    const saved = [process.env.BANNED_WORDS_REPO, process.env.BANNED_WORDS_BRANCH];
    try {
      process.env.BANNED_WORDS_REPO = 'owner/repo';
      process.env.BANNED_WORDS_BRANCH = 'feature/moderation';
      assert.deepEqual(resolveDictionarySource(), { owner: 'owner', name: 'repo', branch: 'feature/moderation' });
      process.env.BANNED_WORDS_REPO = '../repo';
      assert.deepEqual(resolveDictionarySource(), { owner: 'readme-SVG', name: 'Banned-words', branch: 'main' });
    } finally {
      if (saved[0] === undefined) delete process.env.BANNED_WORDS_REPO;
      else process.env.BANNED_WORDS_REPO = saved[0];
      if (saved[1] === undefined) delete process.env.BANNED_WORDS_BRANCH;
      else process.env.BANNED_WORDS_BRANCH = saved[1];
    }
  });
});
