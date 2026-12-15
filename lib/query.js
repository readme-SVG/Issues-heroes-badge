/** Request-target parsing shared by both endpoints. */

export const DEFAULT_OWNER = 'readme-SVG';
export const DEFAULT_REPO = 'Issues-heroes-badge';

const GITHUB_NAME_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const INVALID_REF_RE = /[\u0000-\u0020\u007F~^:?*\[\\]/u;

/** GitHub identifiers must not be path-navigation segments. */
export function isGitHubIdentifier(value) {
  return typeof value === 'string' && value !== '.' && value !== '..' && GITHUB_NAME_RE.test(value);
}

/** Accepts ordinary Git refs, including branch names containing slashes. */
export function isGitRef(value) {
  if (typeof value !== 'string' || !value || value.length > 255 || value === '@') return false;
  if (INVALID_REF_RE.test(value) || value.includes('..') || value.includes('@{') || value.endsWith('.')) {
    return false;
  }
  return value.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'));
}

/** Reads a single-valued identifier; malformed parameters fall back independently. */
export function readIdentifier(value, fallback) {
  const candidate = typeof value === 'string' ? value.trim() : '';
  return isGitHubIdentifier(candidate) ? candidate : fallback;
}

/** Resolves the optional repository target without trusting inherited query values. */
export function readTarget(query) {
  const own = (key) => query != null && Object.hasOwn(query, key) ? query[key] : undefined;
  return {
    owner: readIdentifier(own('user'), DEFAULT_OWNER),
    repo: readIdentifier(own('repo'), DEFAULT_REPO),
  };
}
