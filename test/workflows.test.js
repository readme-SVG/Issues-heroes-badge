import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';

import { createPatternIndex } from '../docs/validation.js';
import { auditBannedUsers } from '../scripts/audit-banned-users.mjs';
import { validateIssue } from '../scripts/validate-issue.mjs';

const repo = { owner: 'owner', repo: 'repo' };
const temporary = [];

function issue(number, title, overrides = {}) {
  return { number, title, user: { login: 'author' }, labels: [], created_at: `2026-01-0${number}T00:00:00Z`, ...overrides };
}

function fakeGitHub({ issues = [], comments = new Map() } = {}) {
  const calls = { labels: [], removed: [], comments: [], blocks: [], listings: [] };
  const github = {
    paginate: async (method, options) => {
      if (method === github.rest.issues.listLabelsForRepo) return ['Valid', 'Invalid', 'Suspicious', 'Stopped'].map((name) => ({ name }));
      if (method === github.rest.issues.listForRepo) { calls.listings.push(options); return issues; }
      if (method === github.rest.issues.listComments) return comments.get(options.issue_number) ?? [];
      return [];
    },
    rest: {
      issues: {
        listLabelsForRepo() {}, listForRepo() {}, listComments() {},
        addLabels: async (options) => calls.labels.push(options),
        removeLabel: async (options) => calls.removed.push(options),
        createComment: async (options) => calls.comments.push(options),
        createLabel: async () => {},
        getLabel: async () => ({}),
      },
      orgs: { blockUser: async (options) => calls.blocks.push(options) },
    },
  };
  return { github, calls };
}

function index(pathname, rules) {
  return new Map([[pathname, createPatternIndex(rules)]]);
}

async function workspace() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'badge-audit-'));
  temporary.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('issue workflow', () => {
  test('marks globally banned names invalid with the audit marker', async () => {
    const { github, calls } = fakeGitHub();
    await validateIssue({
      github, context: { repo, payload: { issue: issue(1, '<HeroeName|blocked>') } },
      loadGlobal: async () => index('global.txt', ['blocked']),
      loadLocal: async () => { throw new Error('local unavailable'); },
    });
    assert.equal(calls.labels[0].labels[0], 'Invalid');
    assert.match(calls.comments[0].body, /Username contains a banned word\./);
    assert.equal(calls.listings.length, 0);
  });

  test('keeps local matches suspicious without blocking admission', async () => {
    const { github, calls } = fakeGitHub();
    await validateIssue({
      github, context: { repo, payload: { issue: issue(1, '<HeroeName|local>') } },
      loadGlobal: async () => index('global.txt', ['other']),
      loadLocal: async () => index('local.txt', ['local']),
    });
    assert.deepEqual(calls.labels.map((entry) => entry.labels[0]), ['Valid', 'Suspicious']);
    assert.match(calls.comments[1].body, /manual review/);
  });

  test('does not label a valid title when moderation could not be checked', async () => {
    const { github, calls } = fakeGitHub();
    await assert.rejects(validateIssue({
      github, context: { repo, payload: { issue: issue(1, '<HeroeName|safe>', { labels: [{ name: 'Valid' }] }) } },
      loadGlobal: async () => { throw new Error('offline'); },
      loadLocal: async () => index('local.txt', ['other']),
    }), /offline/);
    assert.equal(calls.labels.length, 0);
    assert.ok(calls.removed.some((entry) => entry.name === 'Valid'));
  });

  test('does not remove an existing label when only the suspicious lookup fails', async () => {
    const { github, calls } = fakeGitHub();
    await assert.rejects(validateIssue({
      github, context: { repo, payload: { issue: issue(1, '<HeroeName|safe>', { labels: [{ name: 'Valid' }] }) } },
      loadGlobal: async () => index('global.txt', ['other']),
      loadLocal: async () => { throw new Error('local offline'); },
    }), /local offline/);
    assert.equal(calls.labels.length, 0);
    assert.equal(calls.removed.length, 0);
  });

  test('rotates the two newest submissions and includes the triggering issue', async () => {
    const older = issue(1, '<HeroeName|old>', { labels: [{ name: 'Valid' }] });
    const middle = issue(2, '<HeroeName|middle>', { labels: [{ name: 'Valid' }] });
    const current = issue(3, '<HeroeName|new>');
    const { github, calls } = fakeGitHub({ issues: [older, middle] });
    await validateIssue({
      github, context: { repo, payload: { issue: current } },
      loadGlobal: async () => index('global.txt', ['other']),
      loadLocal: async () => index('local.txt', ['other']),
    });
    assert.equal(calls.listings[0].creator, 'author');
    assert.equal(calls.listings[0].labels, 'Valid');
    assert.ok(calls.removed.some((entry) => entry.issue_number === 1 && entry.name === 'Valid'));
    assert.ok(calls.labels.some((entry) => entry.issue_number === 1 && entry.labels[0] === 'Stopped'));
    assert.ok(calls.comments.some((entry) => entry.issue_number === 1 && entry.body.includes('#3')));
  });
});

describe('banned-user audit', () => {
  test('counts only bot-authored violation comments', async () => {
    const directory = await workspace();
    const issues = [
      issue(1, 'one', { labels: [{ name: 'Invalid' }] }),
      issue(2, 'two', { labels: [{ name: 'Invalid' }] }),
    ];
    const comments = new Map([
      [1, [{ user: { login: 'attacker' }, body: 'Username contains a banned word.' }]],
      [2, [{ user: { login: 'github-actions[bot]' }, body: 'Username contains a banned word.' }]],
    ]);
    const { github } = fakeGitHub({ issues, comments });
    await auditBannedUsers({ github, context: { repo }, workspace: directory, logger: { log() {} } });
    assert.equal(await readFile(path.join(directory, 'banned-user/banned-user.txt'), 'utf8'), 'author | 1\n');
  });

  test('does not announce a block when GitHub rejects it', async () => {
    const directory = await workspace();
    const issues = Array.from({ length: 10 }, (_, index) =>
      issue(index + 1, 'bad', { labels: [{ name: 'Invalid' }] }));
    const comments = new Map(issues.map((entry) => [entry.number, [
      { user: { login: 'github-actions[bot]' }, body: 'Username contains a banned word.' },
    ]]));
    const { github, calls } = fakeGitHub({ issues, comments });
    github.rest.orgs.blockUser = async () => { throw new Error('forbidden'); };
    await auditBannedUsers({ github, context: { repo }, workspace: directory, logger: { log() {} } });
    assert.equal(calls.comments.length, 0);
  });
});
