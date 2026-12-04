'use strict';
// worktreeHint (scripts/web-chat.js): a session bound to a git worktree whose folder git no longer
// knows (its .git/worktrees/<name> record removed outside the box) fails every resume with
// "could not verify worktree …"; the chat adds a hint saying which folder and what to do.
// Run: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-wt-'));
process.env.HOME = tmp;
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { worktreeHint } = require('../scripts/web-chat.js');
const repo = path.join(tmp, 'repo');
const wt = path.join(repo, '.claude', 'worktrees', 'bugfix+PROJ-123-fix');
const admin = path.join(repo, '.git', 'worktrees', 'bugfix+PROJ-123-fix');
fs.mkdirSync(wt, { recursive: true });
fs.writeFileSync(path.join(wt, '.git'), 'gitdir: ' + admin + '\n');
const err = (p) => 'Claude Code returned an error result: Error: could not verify worktree ' + p
  + ' for this resume, so the resume was aborted rather than continuing without isolation.';

test('folder left, git record gone -> delete the folder', () => {
  const h = worktreeHint(err(wt));
  assert.ok(h, 'hint expected');
  assert.match(h.text, /git no longer knows it/);
  assert.strictEqual(h.cmd, "rm -rf '" + wt + "'");
});

test('git record still there -> check with git, nothing deleted', () => {
  fs.mkdirSync(admin, { recursive: true });
  try {
    const h = worktreeHint(err(wt));
    assert.ok(h, 'hint expected');
    assert.strictEqual(h.cmd, "git -C '" + wt + "' status");
  } finally { fs.rmSync(admin, { recursive: true, force: true }); }
});

test('the other refusal wording is recognised too', () => {
  const h = worktreeHint('Error: cannot resume into worktree ' + wt + ': not a git repository');
  assert.ok(h && /^rm -rf /.test(h.cmd));
});

test('folder already gone, or another error -> no hint', () => {
  assert.strictEqual(worktreeHint(err(path.join(tmp, 'nope'))), null);
  assert.strictEqual(worktreeHint('Error: 401 unauthorized'), null);
  assert.strictEqual(worktreeHint(''), null);
});
