/** Minimal GitHub REST client shared by the badge and dictionary loader. */

import { encodeRepositoryPath, isRepositoryPath, MAX_DICTIONARY_BYTES, readTextWithLimit } from '../docs/validation.js';
import { isGitHubIdentifier, isGitRef } from './query.js';

const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_RAW_BASE = 'https://raw.githubusercontent.com';
const GITHUB_API_VERSION = '2022-11-28';
const REQUEST_TIMEOUT_MS = 5_000;
const MAX_REDIRECTS = 3;
const USER_AGENT = 'issues-heroes-badge';
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export const ISSUES_PER_PAGE = 100;

/** Raised for non-success responses and transport failures. */
export class GitHubRequestError extends Error {
  constructor(message, { status = 0, rateLimited = false, cause } = {}) {
    super(message, { cause });
    this.name = 'GitHubRequestError';
    this.status = status;
    this.rateLimited = rateLimited;
  }
}

const TOKEN_ENV_VARS = Object.freeze(['GH_TOKEN', 'GITHUB_TOKEN']);

function normalizeToken(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/^(['"])(.*)\1$/s, '$2').trim();
  if (!trimmed || !/^[\x21-\x7E]+$/u.test(trimmed) || /['"]/u.test(trimmed)) return null;
  return trimmed;
}

/** Returns the first usable credential, or null for anonymous requests. */
export function resolveToken() {
  for (const name of TOKEN_ENV_VARS) {
    const token = normalizeToken(process.env[name]);
    if (token) return token;
  }
  return null;
}

/** Describes credential availability without exposing its value. */
export function describeToken() {
  for (const name of TOKEN_ENV_VARS) {
    if (normalizeToken(process.env[name])) return { configured: true, source: name };
  }
  return { configured: false, source: null };
}

function buildHeaders(url, token) {
  const headers = {
    Accept: url.origin === GITHUB_RAW_BASE ? 'text/plain' : 'application/vnd.github+json',
    'User-Agent': USER_AGENT,
    'X-GitHub-Api-Version': GITHUB_API_VERSION,
  };
  if (token && url.origin === GITHUB_API_BASE) headers.Authorization = `Bearer ${token}`;
  return headers;
}

function apiUrl(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.includes('\\')) {
    throw new GitHubRequestError('Invalid GitHub API path');
  }
  const pathname = path.split(/[?#]/u, 1)[0];
  if (pathname.split('/').some((part) => {
    try {
      const decoded = decodeURIComponent(part);
      return decoded.split('/').some((segment) => segment === '.' || segment === '..') || decoded.includes('\\');
    } catch {
      return true;
    }
  })) throw new GitHubRequestError('Invalid GitHub API path');

  const url = new URL(path, GITHUB_API_BASE);
  if (url.origin !== GITHUB_API_BASE || url.username || url.password) {
    throw new GitHubRequestError('Invalid GitHub API path');
  }
  return url;
}

function repositoryPath(owner, repo) {
  if (!isGitHubIdentifier(owner) || !isGitHubIdentifier(repo)) {
    throw new GitHubRequestError('Invalid GitHub repository');
  }
  return `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

/** The badge and health endpoint must observe the same issue listing. */
export function repositoryIssuesPath(owner, repo) {
  return `/repos/${repositoryPath(owner, repo)}/issues?state=all&sort=created&direction=desc&per_page=${ISSUES_PER_PAGE}`;
}

async function discard(response) {
  try { await response.body?.cancel?.(); } catch {}
}

async function send(initialUrl, { token, accept }) {
  let url = initialUrl;

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const headers = buildHeaders(url, token);
    if (accept) headers.Accept = accept;

    let response;
    try {
      response = await fetch(url.href, {
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (cause) {
      throw new GitHubRequestError('GitHub request failed', { cause });
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers?.get('location');
      await discard(response);
      if (!location || redirects === MAX_REDIRECTS) {
        throw new GitHubRequestError('GitHub returned an invalid redirect', { status: response.status });
      }
      try {
        url = new URL(location, url);
      } catch {
        throw new GitHubRequestError('GitHub returned an invalid redirect', { status: response.status });
      }
      if (url.origin !== initialUrl.origin || url.username || url.password) {
        throw new GitHubRequestError('GitHub redirected outside its origin', { status: response.status });
      }
      continue;
    }

    if (!response.ok) {
      const rateLimited = response.status === 403 && response.headers?.get('x-ratelimit-remaining') === '0';
      await discard(response);
      if (rateLimited) {
        const scope = token && url.origin === GITHUB_API_BASE ? 'token' : 'anonymous';
        console.warn(`GitHub ${scope} rate limit exhausted for ${url.href}`);
      }
      throw new GitHubRequestError(`GitHub responded with HTTP ${response.status}`, {
        status: response.status,
        rateLimited,
      });
    }

    return response;
  }

  throw new GitHubRequestError('GitHub returned too many redirects');
}

async function request(url, { token = resolveToken(), accept } = {}) {
  try {
    return await send(url, { token, accept });
  } catch (error) {
    const credentialRejected = token !== null && url.origin === GITHUB_API_BASE &&
      error instanceof GitHubRequestError && (error.status === 401 || (error.status === 403 && error.rateLimited));
    if (!credentialRejected) throw error;

    console.warn(error.status === 401
      ? 'GitHub rejected the configured token (HTTP 401); retrying anonymously.'
      : 'GitHub token rate limit exhausted; retrying anonymously.');
    return send(url, { token: null, accept });
  }
}

/** Fetches JSON from a root-relative GitHub API path. */
export async function fetchGitHubJson(path, options = {}) {
  const response = await request(apiUrl(path), options);
  try {
    return await response.json();
  } catch (cause) {
    throw new GitHubRequestError('GitHub returned invalid JSON', { cause });
  }
}

/** Fetches raw text without forwarding the API credential. */
export async function fetchRawFile(owner, repo, branch, path) {
  const repository = repositoryPath(owner, repo);
  if (!isGitRef(branch) || !isRepositoryPath(path)) throw new GitHubRequestError('Invalid GitHub file path');
  const ref = encodeRepositoryPath(branch);
  const url = new URL(`${GITHUB_RAW_BASE}/${repository}/${ref}/${encodeRepositoryPath(path)}`);
  const response = await request(url, { token: null });
  return readTextWithLimit(response, MAX_DICTIONARY_BYTES);
}

/** Lists blobs below a directory, rejecting truncated repository trees. */
export async function listFiles(owner, repo, branch, directory, extension, options = {}) {
  if (typeof directory === 'string') directory = directory.replace(/\/+$/u, '');
  if (!isGitRef(branch) || !isRepositoryPath(directory) || typeof extension !== 'string' ||
      !extension.startsWith('.') || /[\\/]/u.test(extension)) {
    throw new GitHubRequestError('Invalid GitHub tree path');
  }
  const path = `/repos/${repositoryPath(owner, repo)}/git/trees/${encodeURIComponent(branch)}?recursive=1`;
  const tree = await fetchGitHubJson(path, options);
  if (!tree || !Array.isArray(tree.tree)) throw new GitHubRequestError('GitHub returned an unexpected tree payload');
  if (tree.truncated) throw new GitHubRequestError('GitHub truncated the repository tree');

  const prefix = `${directory}/`;
  return tree.tree
    .filter((entry) => entry?.type === 'blob' && isRepositoryPath(entry.path) &&
      entry.path.startsWith(prefix) && entry.path.endsWith(extension))
    .map((entry) => entry.path)
    .sort();
}
