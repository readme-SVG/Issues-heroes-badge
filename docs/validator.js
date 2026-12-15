/** Standalone validator for GitHub Pages and the deployment root. */

import {
  createPatternIndex,
  encodeRepositoryPath,
  findDictionaryMatch,
  isRepositoryPath,
  mapWithConcurrency,
  MAX_DICTIONARY_BYTES,
  MAX_NAME_LENGTH,
  MAX_TITLE_LENGTH,
  parseDictionary,
  readTextWithLimit,
  validateIssueTitle,
} from './validation.js';

const GLOBAL_SOURCE = { owner: 'readme-SVG', repo: 'Banned-words', branch: 'main' };
const LOCAL_SOURCE = { owner: 'readme-SVG', repo: 'Issues-heroes-badge', branch: 'main' };
const GLOBAL_DIRECTORY = 'Banned-words-list';
const LOCAL_DIRECTORY = 'banned-words';
const REQUEST_TIMEOUT_MS = 8_000;
const DOWNLOAD_CONCURRENCY = 6;

function treeUrl({ owner, repo, branch }) {
  return `https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`;
}

function rawUrl({ owner, repo, branch }, path) {
  return `https://raw.githubusercontent.com/${owner}/${repo}/${encodeRepositoryPath(branch)}/${encodeRepositoryPath(path)}`;
}

async function fetchText(url) {
  const response = await fetch(url, {
    headers: { Accept: 'text/plain' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return readTextWithLimit(response, MAX_DICTIONARY_BYTES);
}

async function listDictionaryFiles(source, directory) {
  const response = await fetch(treeUrl(source), {
    headers: { Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);

  const tree = await response.json();
  if (!Array.isArray(tree?.tree)) throw new Error('invalid repository listing');
  if (tree.truncated) throw new Error('repository listing is truncated');

  const prefix = `${directory}/`;
  return tree.tree
    .filter((entry) => entry?.type === 'blob' && isRepositoryPath(entry.path) &&
      entry.path.startsWith(prefix) && entry.path.endsWith('.txt'))
    .map((entry) => entry.path)
    .sort();
}

/** Memoises successful loads; failed lookups remain retryable. */
export function createDictionaryLoader({ list = listDictionaryFiles, fetchFile = fetchText } = {}) {
  const pending = new Map();

  return function load(source, directory) {
    const key = `${source.owner}/${source.repo}@${source.branch}|${directory}`;
    if (pending.has(key)) return pending.get(key);

    const request = (async () => {
      const files = await list(source, directory);
      if (files.length === 0) throw new Error('no dictionaries could be loaded');

      let failed = 0;
      const documents = await mapWithConcurrency(files, DOWNLOAD_CONCURRENCY, async (path) => {
        try {
          return await fetchFile(rawUrl(source, path));
        } catch {
          failed += 1;
          return '';
        }
      });
      if (failed > 0) throw new Error(`${failed} dictionary file(s) could not be read`);

      const byFile = new Map();
      files.forEach((path, index) => {
        const dictionary = createPatternIndex(parseDictionary(documents[index]));
        if (dictionary.size > 0) byFile.set(path, dictionary);
      });
      if (byFile.size === 0) throw new Error('no dictionaries could be loaded');
      return byFile;
    })();

    pending.set(key, request);
    void request.catch(() => pending.delete(key));
    return request;
  };
}

const loadDictionaries = createDictionaryLoader();

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function formatProblem(validation) {
  switch (validation.error) {
    case 'empty': return 'Enter an issue title first.';
    case 'title-length': return `Title is ${validation.length} characters long; the limit is ${MAX_TITLE_LENGTH}.`;
    case 'name': return `Username must be 1 to ${MAX_NAME_LENGTH} characters long.`;
    case 'name-length': return `Username is ${validation.length} characters long; the limit is ${MAX_NAME_LENGTH}.`;
    default: return 'Expected `<HeroeName|Username>` or `<HeroeName|Username|#RRGGBB>` with no extra text.';
  }
}

/** Validates format and dictionaries without reporting a partial lookup as valid. */
export async function validateTitle(title, { load = loadDictionaries } = {}) {
  const validation = validateIssueTitle(title);
  if (validation.error) return { state: 'invalid', lines: [formatProblem(validation)] };

  const name = validation.entry.name.toLowerCase();
  const globalRequest = Promise.resolve().then(() => load(GLOBAL_SOURCE, GLOBAL_DIRECTORY));
  const localRequest = Promise.resolve().then(() => load(LOCAL_SOURCE, LOCAL_DIRECTORY))
    .then((value) => ({ value }), (error) => ({ error }));
  let globalDictionaries;
  try {
    globalDictionaries = await globalRequest;
  } catch (error) {
    return {
      state: 'unknown',
      lines: [
        'The title is well formed, but the global dictionaries could not be read,',
        `so banned words were not checked (${errorMessage(error)}).`,
        'The workflow will run the full check when the issue is created.',
      ],
    };
  }

  const globalMatch = findDictionaryMatch(globalDictionaries, name);
  if (globalMatch) {
    return {
      state: 'invalid',
      lines: [
        'Username contains a globally banned word.',
        `File: ${globalMatch.path}`,
        `Rule: ${globalMatch.rule}`,
      ],
    };
  }

  const localResult = await localRequest;
  if (Object.hasOwn(localResult, 'error')) {
    return {
      state: 'unknown',
      lines: [
        'The title is well formed and passes the global dictionaries,',
        `but the local dictionaries could not be read (${errorMessage(localResult.error)}).`,
      ],
    };
  }

  const localMatch = findDictionaryMatch(localResult.value, name);
  if (localMatch) {
    return {
      state: 'suspicious',
      lines: [
        'The title is valid, but the username matches a local dictionary entry.',
        'This is logged for manual review and does not block the submission.',
        `File: ${localMatch.path}`,
        `Rule: ${localMatch.rule}`,
      ],
    };
  }

  return { state: 'valid', lines: ['The title is valid and no dictionary entry matches.'] };
}
