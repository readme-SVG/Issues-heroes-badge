/** Issue admission and rotation used by the GitHub Actions workflow. */

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { createPatternIndex, findDictionaryMatch, isRepositoryPath, mapWithConcurrency, MAX_NAME_LENGTH, MAX_TITLE_LENGTH, parseDictionary, validateIssueTitle } from '../docs/validation.js';
import { resolveDictionarySource } from '../lib/dictionaries.js';
import { MAX_ENTRIES_PER_AUTHOR, VALID_LABEL } from '../lib/entries.js';
import { fetchRawFile, listFiles } from '../lib/github.js';

const GLOBAL_DIRECTORY = 'Banned-words-list';
const LOCAL_DIRECTORY = 'banned-words';
const EXTENSION = '.txt';
const CONCURRENCY = 6;

const LABELS = [
  { name: 'Valid', color: '0E8A16', description: 'Issue title passed validation' },
  { name: 'Invalid', color: 'D93F0B', description: 'Issue title failed validation' },
  { name: 'Suspicious', color: 'FBCA04', description: 'Matched a local dictionary entry' },
  { name: 'Stopped', color: '1E90FF', description: 'Replaced by a newer submission' },
];

function inlineCode(value) {
  const text = String(value);
  const runs = text.match(/`+/gu) ?? [];
  const fence = '`'.repeat(Math.max(0, ...runs.map((run) => run.length)) + 1);
  return `${fence} ${text} ${fence}`;
}

function formatProblem(validation) {
  switch (validation.error) {
    case 'empty': return 'The title must not be empty.';
    case 'title-length': return `Title is ${validation.length} characters long; the limit is ${MAX_TITLE_LENGTH}.`;
    case 'name': return `Username must be 1 to ${MAX_NAME_LENGTH} characters long.`;
    case 'name-length': return `Username is ${validation.length} characters long; the limit is ${MAX_NAME_LENGTH}.`;
    default: return 'The title must be exactly `<HeroeName|Username>` or `<HeroeName|Username|#RRGGBB>`.';
  }
}

async function loadGlobalDictionaries() {
  const source = resolveDictionarySource();
  const files = await listFiles(source.owner, source.name, source.branch, GLOBAL_DIRECTORY, EXTENSION);
  if (files.length === 0) throw new Error('global dictionary listing is empty');

  const documents = await mapWithConcurrency(files, CONCURRENCY, (file) =>
    fetchRawFile(source.owner, source.name, source.branch, file));
  const dictionaries = new Map();
  files.forEach((file, index) => {
    const indexForFile = createPatternIndex(parseDictionary(documents[index]));
    if (indexForFile.size > 0) dictionaries.set(file, indexForFile);
  });
  if (dictionaries.size === 0) throw new Error('no global moderation patterns could be loaded');
  return dictionaries;
}

async function loadLocalDictionaries(workspace) {
  const directory = path.join(workspace, LOCAL_DIRECTORY);
  const files = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && isRepositoryPath(entry.name) && entry.name.endsWith(EXTENSION))
    .map((entry) => entry.name)
    .sort();

  const documents = await mapWithConcurrency(files, CONCURRENCY, (file) =>
    readFile(path.join(directory, file), 'utf8'));
  const dictionaries = new Map();
  files.forEach((file, index) => {
    const indexForFile = createPatternIndex(parseDictionary(documents[index]));
    if (indexForFile.size > 0) dictionaries.set(`${LOCAL_DIRECTORY}/${file}`, indexForFile);
  });
  if (dictionaries.size === 0) throw new Error('no local moderation patterns could be loaded');
  return dictionaries;
}

async function ensureLabels(github, repo) {
  const existing = new Set((await github.paginate(github.rest.issues.listLabelsForRepo, {
    ...repo, per_page: 100,
  })).map((label) => label.name));

  for (const label of LABELS) {
    if (existing.has(label.name)) continue;
    try {
      await github.rest.issues.createLabel({ ...repo, ...label });
    } catch (error) {
      if (error.status !== 422) throw error;
      await github.rest.issues.getLabel({ ...repo, name: label.name });
    }
  }
}

async function removeLabel(github, repo, issueNumber, name) {
  try {
    await github.rest.issues.removeLabel({ ...repo, issue_number: issueNumber, name });
  } catch (error) {
    if (error.status !== 404) throw error;
  }
}

async function rotate(github, repo, issue) {
  const author = issue.user?.login;
  if (!author) return;

  const candidates = await github.paginate(github.rest.issues.listForRepo, {
    ...repo, state: 'all', creator: author, labels: VALID_LABEL, per_page: 100,
  });
  const byNumber = new Map(candidates.map((candidate) => [candidate.number, candidate]));
  byNumber.set(issue.number, { ...issue, labels: [...(issue.labels ?? []), { name: VALID_LABEL }] });

  const submissions = [...byNumber.values()]
    .filter((candidate) => candidate.user?.login?.toLowerCase() === author.toLowerCase() &&
      !candidate.pull_request && candidate.labels?.some((label) => label.name === VALID_LABEL) &&
      validateIssueTitle(candidate.title).entry)
    .sort((left, right) => (Date.parse(right.created_at) || 0) - (Date.parse(left.created_at) || 0) ||
      right.number - left.number);

  for (const stale of submissions.slice(MAX_ENTRIES_PER_AUTHOR)) {
    await removeLabel(github, repo, stale.number, VALID_LABEL);
    await github.rest.issues.addLabels({ ...repo, issue_number: stale.number, labels: ['Stopped'] });
    await github.rest.issues.createComment({
      ...repo,
      issue_number: stale.number,
      body: `⏹ This submission has been replaced by a newer one (#${submissions[0].number}) and is no longer shown on the badge.`,
    });
  }
}

/** Validates one issue; dependencies are injectable for deterministic workflow tests. */
export async function validateIssue({
  github,
  context,
  workspace = process.env.GITHUB_WORKSPACE ?? process.cwd(),
  loadGlobal = loadGlobalDictionaries,
  loadLocal = loadLocalDictionaries,
}) {
  const issue = context.payload.issue;
  const repo = context.repo;
  const validation = validateIssueTitle(issue.title);
  const problems = validation.error ? [`- ${formatProblem(validation)}`] : [];
  let suspicious = null;

  if (validation.entry) {
    const globalRequest = Promise.resolve().then(() => loadGlobal());
    const localRequest = Promise.resolve().then(() => loadLocal(workspace))
      .then((value) => ({ value }), (error) => ({ error }));
    let global;
    try {
      global = await globalRequest;
    } catch (error) {
      if (issue.labels?.some((label) => label.name === VALID_LABEL)) {
        await removeLabel(github, repo, issue.number, VALID_LABEL);
      }
      throw error;
    }

    const name = validation.entry.name.toLowerCase();
    const banned = findDictionaryMatch(global, name);
    if (banned) {
      problems.push('- Username contains a banned word.');
      problems.push(`- File: ${inlineCode(banned.path)}`);
      problems.push(`- Rule: ${inlineCode(banned.rule)}`);
    } else {
      const localResult = await localRequest;
      if (Object.hasOwn(localResult, 'error')) throw localResult.error;
      suspicious = findDictionaryMatch(localResult.value, name);
    }
  }

  await ensureLabels(github, repo);
  const valid = problems.length === 0;
  await github.rest.issues.addLabels({ ...repo, issue_number: issue.number, labels: [valid ? 'Valid' : 'Invalid'] });
  await removeLabel(github, repo, issue.number, valid ? 'Invalid' : 'Valid');
  await removeLabel(github, repo, issue.number, 'Stopped');

  if (!valid) {
    await removeLabel(github, repo, issue.number, 'Suspicious');
    await github.rest.issues.createComment({
      ...repo,
      issue_number: issue.number,
      body: `❌ **Validation failed.** Edit the issue to fix the following:\n\n${problems.join('\n')}`,
    });
    return;
  }

  let body = '✅ **Validation passed!** This submission will appear on the badge.';
  if (!validation.entry.color) {
    body += '\n\n💡 **Want a custom colour?** Edit the title to include one:\n' +
      `\`\`\`\n<HeroeName|${validation.entry.name}|#FF0000>\n\`\`\`\n` +
      'Any hex colour works (for example `#00FFAA`). Without it a colour is picked automatically.';
  }
  await github.rest.issues.createComment({ ...repo, issue_number: issue.number, body });

  if (suspicious) {
    await github.rest.issues.addLabels({ ...repo, issue_number: issue.number, labels: ['Suspicious'] });
    await github.rest.issues.createComment({
      ...repo,
      issue_number: issue.number,
      body: '⚠️ **Suspicious:** the username matched a local dictionary entry.\n\n' +
        `File: ${inlineCode(suspicious.path)}\nRule: ${inlineCode(suspicious.rule)}\n\n` +
        'This does not affect the validation result; it is logged for manual review.',
    });
  } else {
    await removeLabel(github, repo, issue.number, 'Suspicious');
  }

  await rotate(github, repo, issue);
}
