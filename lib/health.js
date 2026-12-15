/**
 * Deployment diagnostics.
 *
 * The badge endpoint answers with an SVG document, which is exactly what a README
 * needs and exactly what an operator cannot read: a broken deployment and a
 * working one both look like "an image did not load". This module gathers the
 * same information as plain data, so `/api/health` can answer the two questions
 * that matter after a deploy — can the function reach GitHub with the credential
 * it was given, and did the moderation dictionaries load? — without ever
 * revealing the credential itself.
 */

import { canModerate, loadPatternIndex, resolveDictionarySource } from './dictionaries.js';
import { MAX_BADGE_ENTRIES, selectBadgeEntries } from './entries.js';
import { describeToken, fetchGitHubJson, repositoryIssuesPath, resolveToken } from './github.js';

export const SERVICE_NAME = 'issues-heroes-badge';

/** Quota GitHub grants to unauthenticated callers; above it a token was used. */
const ANONYMOUS_HOURLY_LIMIT = 60;

function describeError(error) {
  let message;
  try { message = String(error instanceof Error ? error.message : error); } catch { message = 'Unknown error'; }
  const token = resolveToken();
  if (token) message = message.split(token).join('[redacted]');
  return message.replace(/https?:\/\/[^\s]+/giu, '[redacted URL]')
    .replace(/Bearer\s+[^\s]+/giu, 'Bearer [redacted]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/gu, '[redacted]')
    .slice(0, 200);
}

/**
 * Formats a dictionary source the way an operator writes it.
 *
 * @param {{ owner: string, name: string, branch: string }} source Resolved source.
 * @returns {string} `owner/name@branch`.
 */
export function formatSource(source) {
  return `${source.owner}/${source.name}@${source.branch}`;
}

/**
 * Summarises a GitHub `/rate_limit` payload.
 *
 * That endpoint does not count against the quota, which makes it the cheapest
 * possible proof that a credential is accepted: an authenticated answer reports
 * a limit far above the anonymous 60 requests per hour.
 *
 * @param {unknown} payload Parsed `/rate_limit` response.
 * @returns {{ limit: number, remaining: number | null, resetAt: string | null,
 *     authenticated: boolean } | null} Summary, or `null` when the payload is not
 *     shaped like GitHub's answer.
 */
export function summarizeRateLimit(payload) {
  const core = payload?.resources?.core;
  if (!core || !Number.isFinite(core.limit)) return null;

  const reset = Number.isFinite(core.reset) ? new Date(core.reset * 1_000) : null;
  return {
    limit: core.limit,
    remaining: Number.isFinite(core.remaining) ? core.remaining : null,
    resetAt: reset && Number.isFinite(reset.getTime()) ? reset.toISOString() : null,
    authenticated: core.limit > ANONYMOUS_HOURLY_LIMIT,
  };
}

/**
 * Collects a health report for one repository.
 *
 * Each probe is isolated: a dictionary outage must not hide the fact that GitHub
 * is reachable, and a missing repository must not hide a misconfigured token.
 * Failures are reported as short messages that contain no URLs and no
 * credentials, because this document is meant to be pasted into an issue.
 *
 * @param {{ owner: string, repo: string }} target Repository to inspect.
 * @param {{ fetchJson?: (path: string) => Promise<unknown>,
 *     loadPatterns?: () => Promise<{ size: number, complete?: boolean, matches: (value: string) => boolean }> }}
 *     [dependencies] Overridable data sources, used by the tests.
 * @returns {Promise<Record<string, unknown>>} The report.
 */
export async function collectHealth(
  { owner, repo },
  { fetchJson = fetchGitHubJson, loadPatterns = loadPatternIndex } = {},
) {
  const startedAt = Date.now();
  const errors = [];

  const github = { ok: false, token: describeToken(), rateLimit: null };
  const dictionaries = {
    ok: false,
    source: formatSource(resolveDictionarySource()),
    patterns: 0,
  };
  const issues = { ok: false, fetched: 0, accepted: 0, slots: MAX_BADGE_ENTRIES };

  const [quota, dictionaryResult, listingResult] = await Promise.allSettled([
    Promise.resolve().then(() => fetchJson('/rate_limit')),
    Promise.resolve().then(() => loadPatterns()),
    Promise.resolve().then(() => fetchJson(repositoryIssuesPath(owner, repo))),
  ]);

  if (quota.status === 'fulfilled') {
    github.rateLimit = summarizeRateLimit(quota.value);
    github.ok = github.rateLimit !== null;
    if (!github.ok) errors.push('github: unexpected rate limit payload');
  } else {
    errors.push(`github: ${describeError(quota.reason)}`);
  }

  const patterns = dictionaryResult.status === 'fulfilled' &&
    typeof dictionaryResult.value?.matches === 'function' && Number.isFinite(dictionaryResult.value.size)
    ? dictionaryResult.value : null;
  if (dictionaryResult.status === 'fulfilled' && patterns) {
    dictionaries.patterns = patterns.size;
    dictionaries.ok = canModerate(patterns);
    if (!dictionaries.ok) {
      errors.push(patterns.size > 0
        ? 'dictionaries: some moderation dictionaries could not be loaded'
        : 'dictionaries: no moderation patterns loaded');
    }
  } else if (dictionaryResult.status === 'fulfilled') {
    errors.push('dictionaries: unexpected moderation payload');
  } else {
    errors.push(`dictionaries: ${describeError(dictionaryResult.reason)}`);
  }

  if (listingResult.status === 'fulfilled') {
    const listing = listingResult.value;
    if (Array.isArray(listing)) {
      issues.fetched = listing.length;
      try {
        issues.accepted = selectBadgeEntries(listing, {
          isBanned: (name) => !canModerate(patterns) || patterns.matches(name),
        }).length;
        issues.ok = true;
      } catch (error) {
        errors.push(`issues: ${describeError(error)}`);
      }
    } else {
      errors.push('issues: unexpected issues payload');
    }
  } else {
    errors.push(`issues: ${describeError(listingResult.reason)}`);
  }

  return {
    // The badge is only broken when GitHub or the target repository is
    // unreachable; missing dictionaries degrade it and are reported separately.
    ok: github.ok && issues.ok,
    degraded: !dictionaries.ok,
    service: SERVICE_NAME,
    generatedAt: new Date(startedAt).toISOString(),
    durationMs: Date.now() - startedAt,
    runtime: {
      node: process.version,
      environment: process.env.VERCEL_ENV ?? 'local',
      url: process.env.VERCEL_URL ?? null,
      productionUrl: process.env.VERCEL_PROJECT_PRODUCTION_URL ?? null,
    },
    target: { owner, repo },
    github,
    dictionaries,
    issues,
    ...(errors.length > 0 ? { errors } : {}),
  };
}
