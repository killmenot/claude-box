'use strict';
// scripts/gh-scope.js: GITHUB_OWNERS narrows what the box shows from GitHub (Today panel PRs, repo picker).
// Run: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const { config, inScope, qualifiers, label } = require('../scripts/gh-scope.js');
const { gql } = require('../scripts/web-panel.js');

test('not set or empty: everything is in scope, no qualifiers', () => {
  for (const v of [undefined, '', '""', "''", '  ']) {
    const c = config({ GITHUB_OWNERS: v });
    assert.strictEqual(c.on, false, String(v));
    assert.strictEqual(inScope('anyone/anything', c), true);
    assert.strictEqual(qualifiers(c), '');
    assert.strictEqual(label(c), '');
  }
});

test('owners and repos, space or comma separated, quoted, deduplicated, case-insensitive', () => {
  const c = config({ GITHUB_OWNERS: '"acme, Acme-Labs other/Tools  acme https://github.com/third/app.git"' });
  assert.deepStrictEqual(c.owners, ['acme', 'acme-labs']);
  assert.deepStrictEqual(c.repos, ['other/tools', 'third/app']);
  assert.deepStrictEqual(c.bad, []);
  assert.strictEqual(c.on, true);
  assert.strictEqual(label(c), 'acme, acme-labs, other/tools, third/app');
});

test('bad entries are dropped and reported', () => {
  const c = config({ GITHUB_OWNERS: 'acme a/b/c -bad user:x "q' });
  assert.deepStrictEqual(c.owners, ['acme']);
  assert.deepStrictEqual(c.bad, ['a/b/c', '-bad', 'user:x', '"q']);
});

test('inScope: a whole owner, or one repo of another owner', () => {
  const c = config({ GITHUB_OWNERS: 'acme other/tools' });
  assert.strictEqual(inScope('acme/api', c), true);
  assert.strictEqual(inScope('ACME/Api', c), true);
  assert.strictEqual(inScope('other/tools', c), true);
  assert.strictEqual(inScope('other/site', c), false);
  assert.strictEqual(inScope('acme-labs/api', c), false);    // a prefix of the owner is not the owner
  assert.strictEqual(inScope('someone/acme', c), false);
  assert.strictEqual(inScope('', c), false);
});

test('qualifiers: user: per owner, repo: per repo (GitHub ORs them)', () => {
  assert.strictEqual(qualifiers(config({ GITHUB_OWNERS: 'acme other/tools' })), 'user:acme repo:other/tools');
});

test('panel query: unscoped keeps viewer.pullRequests; scoped searches my PRs and narrows every search', () => {
  const open = gql('2026-01-01', '');
  assert.match(open, /viewer \{ login pullRequests\(first: 40/);
  assert.doesNotMatch(open, /mine: search/);
  assert.doesNotMatch(open, /user:/);

  const q = gql('2026-01-01', 'user:acme repo:other/tools');
  assert.match(q, /viewer \{ login \}/);
  assert.match(q, /mine: search\(query: "is:pr is:open author:@me sort:updated-desc user:acme repo:other\/tools"/);
  for (const name of ['direct', 'team', 'authored', 'reviewed']) {
    assert.match(q, new RegExp(name + ': search\\(query: "[^"]* user:acme repo:other/tools"'), name);
  }
  // my PRs carry the same fields either way (CI, review decision, comments, last review)
  for (const f of ['statusCheckRollup', 'reviewDecision', 'comments { totalCount }', 'reviews(last: 1)']) {
    assert.ok(q.includes(f) && open.includes(f), f);
  }
});
