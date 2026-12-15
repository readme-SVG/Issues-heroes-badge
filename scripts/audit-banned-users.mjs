/** Counts bot-confirmed violations and updates the moderation ledger. */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const BAN_THRESHOLD = 10;
const LEDGER_PATH = 'banned-user/banned-user.txt';
const VIOLATION_MARKER = 'Username contains a banned word.';
const BLOCK_NOTICE_MARKER = 'has been blocked from the organization';
const BOT_LOGIN = 'github-actions[bot]';

function botComment(comment, marker) {
  return comment.user?.login?.toLowerCase() === BOT_LOGIN &&
    typeof comment.body === 'string' && comment.body.includes(marker);
}

function parseLedger(text) {
  const ledger = new Map();
  for (const line of text.split('\n')) {
    const [rawLogin, rawCount] = line.split('|').map((part) => part.trim());
    if (!rawLogin || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/u.test(rawLogin) || rawLogin.includes('--')) continue;
    const count = rawCount && /^\d+$/u.test(rawCount) ? Number(rawCount) : 0;
    if (!Number.isSafeInteger(count)) continue;
    const login = rawLogin.toLowerCase();
    ledger.set(login, Math.max(ledger.get(login) ?? 0, count));
  }
  return ledger;
}

/** Audits issues and writes the ledger; blocking failures never produce success notices. */
export async function auditBannedUsers({ github, context, workspace = process.env.GITHUB_WORKSPACE ?? process.cwd(), logger = console }) {
  const repo = context.repo;
  const issues = (await github.paginate(github.rest.issues.listForRepo, {
    ...repo, state: 'all', labels: 'Invalid', per_page: 100,
  })).filter((issue) => !issue.pull_request && issue.labels?.some((label) => label.name === 'Invalid'));

  const violations = new Map();
  const violationIssues = new Map();

  for (const issue of issues) {
    const login = issue.user?.login?.toLowerCase();
    if (!login || login.endsWith('[bot]')) continue;

    const comments = await github.paginate(github.rest.issues.listComments, {
      ...repo, issue_number: issue.number, per_page: 100,
    });
    if (!comments.some((comment) => botComment(comment, VIOLATION_MARKER))) continue;

    violations.set(login, (violations.get(login) ?? 0) + 1);
    const tracked = violationIssues.get(login) ?? [];
    tracked.push({ number: issue.number, comments });
    violationIssues.set(login, tracked);
  }

  const ledgerPath = path.join(workspace, LEDGER_PATH);
  let previous = '';
  try {
    previous = await readFile(ledgerPath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const ledger = parseLedger(previous);
  for (const [login, count] of violations) ledger.set(login, Math.max(ledger.get(login) ?? 0, count));

  const contents = [...ledger.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([login, count]) => `${login} | ${count}`)
    .join('\n');
  await mkdir(path.dirname(ledgerPath), { recursive: true });
  await writeFile(ledgerPath, contents ? `${contents}\n` : '', 'utf8');

  for (const [login, count] of ledger) {
    if (count < BAN_THRESHOLD) continue;

    try {
      await github.rest.orgs.blockUser({ org: repo.owner, username: login });
      logger.log(`Blocked ${login} (${count} violations).`);
    } catch (error) {
      logger.log(`Could not block ${login}: ${error.message}`);
      continue;
    }

    for (const issue of violationIssues.get(login) ?? []) {
      if (issue.comments.some((comment) => botComment(comment, BLOCK_NOTICE_MARKER))) continue;
      await github.rest.issues.createComment({
        ...repo,
        issue_number: issue.number,
        body: `🚫 This account has been blocked from the organization after repeated banned word violations (${count} in total).`,
      });
    }
  }
}
