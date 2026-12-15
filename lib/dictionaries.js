/** Remote moderation dictionaries with single-flight loading and stale fallback. */

import { createPatternIndex, mapWithConcurrency, parseDictionary } from '../docs/validation.js';
import { fetchRawFile, listFiles } from './github.js';
import { isGitHubIdentifier, isGitRef } from './query.js';

const CACHE_TTL_MS = 5 * 60_000;
const FAILURE_RETRY_MS = 30_000;
const DEFAULT_OWNER = 'readme-SVG';
const DEFAULT_NAME = 'Banned-words';
const DEFAULT_BRANCH = 'main';
const DICTIONARY_DIRECTORY = 'Banned-words-list';
const DICTIONARY_EXTENSION = '.txt';
const DOWNLOAD_CONCURRENCY = 6;

const EMPTY_INDEX = Object.freeze({ ...createPatternIndex([]), complete: false });

/** Resolves the configured source without allowing arbitrary hosts or paths. */
export function resolveDictionarySource() {
  const repository = (process.env.BANNED_WORDS_REPO || `${DEFAULT_OWNER}/${DEFAULT_NAME}`).trim();
  const branch = (process.env.BANNED_WORDS_BRANCH || DEFAULT_BRANCH).trim();
  const [owner, name, ...rest] = repository.split('/');

  if (rest.length > 0 || !isGitHubIdentifier(owner) || !isGitHubIdentifier(name)) {
    return { owner: DEFAULT_OWNER, name: DEFAULT_NAME, branch: DEFAULT_BRANCH };
  }
  return { owner, name, branch: isGitRef(branch) ? branch : DEFAULT_BRANCH };
}

function cacheKey(source) {
  return `${source.owner.toLowerCase()}/${source.name.toLowerCase()}@${source.branch}`;
}

/** A partial or empty index must not be treated as a successful moderation check. */
export function canModerate(index) {
  return Boolean(index && index.size > 0 && index.complete !== false);
}

/** Creates an independently cached loader; dependencies are injectable for tests. */
export function createPatternLoader({
  getSource = resolveDictionarySource,
  list = listFiles,
  fetchFile = fetchRawFile,
  now = Date.now,
  ttlMs = CACHE_TTL_MS,
  retryMs = FAILURE_RETRY_MS,
  logger = console,
} = {}) {
  const cache = new Map();
  const inFlight = new Map();

  async function download(source, files) {
    let failed = 0;
    const documents = await mapWithConcurrency(files, DOWNLOAD_CONCURRENCY, async (file) => {
      try {
        return await fetchFile(source.owner, source.name, source.branch, file);
      } catch (error) {
        failed += 1;
        logger.warn(`Skipping dictionary "${file}": ${error instanceof Error ? error.message : String(error)}`);
        return '';
      }
    });

    const index = createPatternIndex(documents.flatMap(parseDictionary));
    return Object.freeze({ ...index, complete: failed === 0 });
  }

  async function refresh(source, key) {
    try {
      const files = await list(source.owner, source.name, source.branch, DICTIONARY_DIRECTORY, DICTIONARY_EXTENSION);
      if (files.length === 0) throw new Error('dictionary listing is empty');

      const index = await download(source, files);
      if (index.size === 0) throw new Error('no moderation patterns could be loaded');

      const stale = cache.get(key)?.index;
      if (!index.complete && canModerate(stale)) {
        cache.set(key, { index: stale, expiresAt: now() + retryMs });
        return stale;
      }

      cache.set(key, { index, expiresAt: now() + (index.complete ? ttlMs : retryMs) });
      return index;
    } catch (error) {
      logger.error(`Unable to refresh banned patterns: ${error instanceof Error ? error.message : String(error)}`);
      const stale = cache.get(key)?.index;
      if (stale) {
        cache.set(key, { index: stale, expiresAt: now() + retryMs });
        return stale;
      }
      cache.set(key, { error, expiresAt: now() + retryMs });
      throw error;
    }
  }

  function start(source, key) {
    let pending = inFlight.get(key);
    if (!pending) {
      pending = refresh(source, key).finally(() => inFlight.delete(key));
      inFlight.set(key, pending);
      // A stale refresh has no caller to observe a rejection; cold callers still receive it.
      void pending.catch(() => {});
    }
    return pending;
  }

  return function loadPatternIndex({ failFast = false } = {}) {
    const source = getSource();
    const key = cacheKey(source);
    const cached = cache.get(key);

    if (cached && now() < cached.expiresAt) {
      if (cached.index) return Promise.resolve(cached.index);
      return failFast ? Promise.reject(cached.error) : Promise.resolve(EMPTY_INDEX);
    }

    if (cached?.index) {
      start(source, key);
      return Promise.resolve(cached.index);
    }

    return start(source, key).catch((error) => {
      if (failFast) throw error;
      return EMPTY_INDEX;
    });
  };
}

/** Loads patterns for the configured repository. */
export const loadPatternIndex = createPatternLoader();
