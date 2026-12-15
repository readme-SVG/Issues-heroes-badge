import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  createPatternIndex,
  encodeRepositoryPath,
  findDictionaryMatch,
  isRepositoryPath,
  MAX_RULE_LENGTH,
  parseDictionary,
  readTextWithLimit,
  validateIssueTitle,
} from '../docs/validation.js';
import { createDictionaryLoader, validateTitle } from '../docs/validator.js';

function dictionaries(path, rules) {
  return new Map([[path, createPatternIndex(rules)]]);
}

describe('shared validation', () => {
  test('reports title and name length errors separately', () => {
    assert.equal(validateIssueTitle('').error, 'empty');
    assert.equal(validateIssueTitle(`<HeroeName|${'x'.repeat(41)}>`).error, 'name-length');
    assert.equal(validateIssueTitle('x'.repeat(61)).error, 'title-length');
    assert.deepEqual(validateIssueTitle('<HeroeName|Ольга|#ABC>').entry, { name: 'Ольга', color: '#abc' });
  });

  test('deduplicates rules and reports the first matching rule in file order', () => {
    const index = createPatternIndex(['*word*', 'word', 'word', 'alpha && beta', '&&']);
    assert.equal(index.size, 3);
    assert.equal(index.findMatch('WORD'), '*word*');
    assert.equal(index.findMatch('alpha beta'), null);
    assert.equal(index.matches('word'), true);
    assert.deepEqual(findDictionaryMatch(new Map([['en.txt', index]]), 'word'), {
      path: 'en.txt', rule: '*word*',
    });
  });

  test('rejects oversized rules and handles Unicode literal runs', () => {
    const oversized = 'x'.repeat(MAX_RULE_LENGTH + 1);
    const index = createPatternIndex([oversized, `${oversized}*`, '*+😀', '+', '*']);
    assert.equal(index.size, 3);
    assert.equal(index.matches('a😀'), true);
    assert.equal(index.matches('😀'), true);
    assert.deepEqual(parseDictionary(`${oversized}\nvalid\nvalid`), ['valid']);
  });

  test('encodes repository paths without allowing traversal', () => {
    assert.equal(encodeRepositoryPath('dir/a #?.txt'), 'dir/a%20%23%3F.txt');
    assert.equal(isRepositoryPath('dir/../file.txt'), false);
    assert.equal(isRepositoryPath('dir\\file.txt'), false);
    assert.throws(() => encodeRepositoryPath('../file.txt'), /Invalid repository path/);
  });

  test('bounds streamed and fallback text responses by bytes', async () => {
    assert.equal(await readTextWithLimit(new Response('hello'), 5), 'hello');
    await assert.rejects(readTextWithLimit(new Response('hello'), 4), /exceeds 4 bytes/);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('😀'));
        controller.close();
      },
    });
    await assert.rejects(readTextWithLimit(new Response(stream), 3), /exceeds 3 bytes/);
  });
});

describe('browser validator', () => {
  test('checks global and local dictionaries concurrently', async () => {
    const calls = [];
    const result = await validateTitle('<HeroeName|safe>', {
      load: async (source) => {
        calls.push(source.repo);
        return dictionaries(`${source.repo}.txt`, ['other']);
      },
    });
    assert.equal(result.state, 'valid');
    assert.deepEqual(calls, ['Banned-words', 'Issues-heroes-badge']);
  });

  test('global rejection takes precedence over a local outage', async () => {
    const result = await validateTitle('<HeroeName|blocked>', {
      load: async (source) => {
        if (source.repo === 'Banned-words') return dictionaries('global.txt', ['blocked']);
        throw new Error('offline');
      },
    });
    assert.equal(result.state, 'invalid');
    assert.match(result.lines[0], /globally banned/);
  });

  test('does not report a partial or unavailable lookup as valid', async () => {
    const result = await validateTitle('<HeroeName|safe>', {
      load: async (source) => {
        if (source.repo === 'Banned-words') return dictionaries('global.txt', ['other']);
        throw new Error('offline');
      },
    });
    assert.equal(result.state, 'unknown');
  });

  test('shares concurrent loads and retries after a failed dictionary file', async () => {
    let attempts = 0;
    const load = createDictionaryLoader({
      list: async () => ['one.txt', 'two.txt'],
      fetchFile: async (url) => {
        attempts += 1;
        if (url.endsWith('two.txt')) throw new Error('offline');
        return 'safe';
      },
    });
    const source = { owner: 'owner', repo: 'repo', branch: 'main' };
    const [first, second] = await Promise.allSettled([load(source, 'dir'), load(source, 'dir')]);
    assert.equal(first.status, 'rejected');
    assert.equal(second.status, 'rejected');
    assert.equal(attempts, 2);
    await assert.rejects(load(source, 'dir'), /could not be read/);
    assert.equal(attempts, 4);
  });
});
