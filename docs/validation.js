/**
 * Portable validation primitives shared by the badge, browser and issue workflow.
 * This lives in the static publish root so GitHub Pages can import it directly.
 */

export const MAX_TITLE_LENGTH = 60;
export const MAX_NAME_LENGTH = 40;
export const MAX_RULE_LENGTH = 200;
export const MAX_DICTIONARY_BYTES = 2 * 1024 * 1024;

const ALLOWED_NAME_CHARS = "a-zA-Z\\u0400-\\u04FF0-9_ .!,?:;'-";

export const ISSUE_TITLE_RE = new RegExp(
  `^<\\s*HeroeName\\s*\\|\\s*([${ALLOWED_NAME_CHARS}]{1,${MAX_NAME_LENGTH}})\\s*` +
    '(?:\\|\\s*(#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}))\\s*)?>\\s*$',
  'i',
);

const TITLE_PARTS_RE = /^<\s*HeroeName\s*\|\s*([^|<>]*)(?:\|\s*([^|<>]*))?\s*>$/i;
const NAME_RE = new RegExp(`^[${ALLOWED_NAME_CHARS}]+$`);
const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** Returns a lowercase colour, or null when the value is not a supported hex colour. */
export function normalizeHexColor(value) {
  return typeof value === 'string' && HEX_COLOR_RE.test(value) ? value.toLowerCase() : null;
}

/** Validates a title and distinguishes malformed input from an oversized name. */
export function validateIssueTitle(title) {
  const trimmed = typeof title === 'string' ? title.trim() : '';
  if (!trimmed) return { entry: null, error: 'empty' };
  if (trimmed.length > MAX_TITLE_LENGTH) {
    return { entry: null, error: 'title-length', length: trimmed.length };
  }

  const match = ISSUE_TITLE_RE.exec(trimmed);
  if (match) {
    const name = match[1].trim();
    if (!name) return { entry: null, error: 'name' };
    return { entry: { name, color: normalizeHexColor(match[2]) }, error: null };
  }

  const parts = TITLE_PARTS_RE.exec(trimmed);
  const name = parts?.[1].trim() ?? '';
  if (name.length > MAX_NAME_LENGTH && NAME_RE.test(name)) {
    return { entry: null, error: 'name-length', length: name.length };
  }
  return { entry: null, error: 'format' };
}

/** Parses an issue title into a display name and optional colour. */
export function parseIssueTitle(title) {
  return validateIssueTitle(title).entry;
}

const STAR = 1;
const PLUS = 2;
const WHITESPACE = new Set(
  ' \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff',
);

function tokenize(rule) {
  return Array.from(rule, (character) => {
    if (character === '*') return STAR;
    if (character === '+') return PLUS;
    return character;
  });
}

/** Evaluates wildcards in O(rule × input) time without backtracking. */
function matchTokens(tokens, chars) {
  const length = chars.length;
  let next = new Uint8Array(length + 1);
  let current = new Uint8Array(length + 1);
  next[length] = 1;

  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    current.fill(0);
    const token = tokens[i];

    if (token === STAR) {
      current[length] = next[length];
      for (let j = length - 1; j >= 0; j -= 1) current[j] = next[j] | current[j + 1];
    } else if (token === PLUS) {
      for (let j = length - 1; j >= 0; j -= 1) {
        current[j] = WHITESPACE.has(chars[j]) ? 0 : next[j + 1] | current[j + 1];
      }
    } else {
      for (let j = length - 1; j >= 0; j -= 1) current[j] = chars[j] === token ? next[j + 1] : 0;
    }

    [next, current] = [current, next];
  }

  return next[0] === 1;
}

function longestLiteralRun(tokens) {
  let best = { start: -1, length: 0, text: '' };
  let start = -1;
  let text = '';

  for (let index = 0; index <= tokens.length; index += 1) {
    const token = tokens[index];
    if (typeof token === 'string') {
      if (start === -1) start = index;
      text += token;
      continue;
    }

    if (start !== -1 && index - start > best.length) {
      best = { start, length: index - start, text };
    }
    start = -1;
    text = '';
  }

  return best;
}

function createPrefilter(tokens) {
  const run = longestLiteralRun(tokens);
  if (run.length === 0) return () => true;
  if (run.start === 0) return (value) => value.startsWith(run.text);
  if (run.start + run.length === tokens.length) return (value) => value.endsWith(run.text);
  return (value) => value.includes(run.text);
}

function compileWildcardRule(rule) {
  const tokens = tokenize(rule.replace(/\*{2,}/gu, '*'));
  if (tokens.length === 1 && tokens[0] === STAR) return () => true;
  if (tokens.length === 1 && tokens[0] === PLUS) {
    return (value) => value.length > 0 && !/\s/u.test(value);
  }

  const head = tokens[0] === STAR;
  const tail = tokens.at(-1) === STAR;
  const body = tokens.slice(head ? 1 : 0, tail ? -1 : undefined);

  if (body.length > 0 && body.every((token) => typeof token === 'string')) {
    const literal = body.join('');
    if (head && tail) return (value) => value.includes(literal);
    if (head) return (value) => value.endsWith(literal);
    if (tail) return (value) => value.startsWith(literal);
  }

  const prefilter = createPrefilter(tokens);
  return (value, characters) => prefilter(value) && matchTokens(tokens, characters());
}

function compileRule(rule) {
  const parts = rule.split('&&').map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return null;

  const matchers = parts.map((part) => {
    if (!/[*+]/u.test(part)) return (value) => value === part;
    return compileWildcardRule(part);
  });

  return matchers.length === 1
    ? matchers[0]
    : (value, characters) => matchers.every((matcher) => matcher(value, characters));
}

/** Builds an immutable index; exact rules are checked in O(1). */
export function createPatternIndex(rules) {
  const literals = new Set();
  const matchers = [];
  const ordered = new Map();

  for (const rawRule of rules) {
    if (typeof rawRule !== 'string') continue;
    const rule = rawRule.trim().toLowerCase();
    if (!rule || rule.length > MAX_RULE_LENGTH || ordered.has(rule)) continue;

    if (!/[*+]/u.test(rule) && !rule.includes('&&')) {
      literals.add(rule);
      ordered.set(rule, null);
      continue;
    }

    const matcher = compileRule(rule);
    if (matcher) {
      matchers.push(matcher);
      ordered.set(rule, matcher);
    }
  }

  function normalize(value) {
    return String(value ?? '').trim().toLowerCase();
  }

  return Object.freeze({
    size: ordered.size,

    matches(value) {
      const normalized = normalize(value);
      if (!normalized) return false;
      if (literals.has(normalized)) return true;
      if (matchers.length === 0) return false;
      let chars;
      const characters = () => (chars ??= Array.from(normalized));
      return matchers.some((matcher) => matcher(normalized, characters));
    },

    findMatch(value) {
      const normalized = normalize(value);
      if (!normalized) return null;
      let chars;
      const characters = () => (chars ??= Array.from(normalized));
      for (const [rule, matcher] of ordered) {
        if (matcher ? matcher(normalized, characters) : rule === normalized) return rule;
      }
      return null;
    },
  });
}

/** Splits a dictionary into unique, normalised rules in file order. */
export function parseDictionary(text) {
  if (typeof text !== 'string') return [];
  const rules = [];
  const seen = new Set();

  for (const line of text.split('\n')) {
    const rule = line.trim().toLowerCase();
    if (!rule || rule.length > MAX_RULE_LENGTH || seen.has(rule)) continue;
    seen.add(rule);
    rules.push(rule);
  }

  return rules;
}

/** Returns the first matching rule and its file for user-facing diagnostics. */
export function findDictionaryMatch(dictionaries, value) {
  for (const [path, index] of dictionaries) {
    const rule = index.findMatch(value);
    if (rule !== null) return { path, rule };
  }
  return null;
}

/** Bounds concurrent work while keeping results in input order. */
export async function mapWithConcurrency(items, limit, mapper) {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('Concurrency must be positive');
  const results = new Array(items.length);
  let cursor = 0;

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await mapper(items[index], index);
    }
  }));

  return results;
}

/** Accepts only relative repository paths that cannot escape their directory. */
export function isRepositoryPath(path) {
  return typeof path === 'string' && path.length > 0 && !/[\\\u0000-\u001F\u007F]/u.test(path) &&
    path.split('/').every((segment) => segment && segment !== '.' && segment !== '..');
}

/** Encodes each path segment without changing Git's directory separators. */
export function encodeRepositoryPath(path) {
  if (!isRepositoryPath(path)) throw new TypeError('Invalid repository path');
  return path.split('/').map(encodeURIComponent).join('/');
}

/** Reads UTF-8 text with a hard byte limit, including for chunked responses. */
export async function readTextWithLimit(response, limit) {
  const length = Number(response.headers?.get('content-length'));
  if (Number.isFinite(length) && length > limit) {
    try { await response.body?.cancel?.(); } catch {}
    throw new Error(`Response exceeds ${limit} bytes`);
  }

  if (!response.body?.getReader) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > limit) throw new Error(`Response exceeds ${limit} bytes`);
    return text;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > limit) {
        try { await reader.cancel(); } catch {}
        throw new Error(`Response exceeds ${limit} bytes`);
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock?.();
  }
}
