'use strict';
// Task workspaces (scripts/web-tasks.js) against throwaway git repos: a bare "remote", a base
// clone in repos/, then the full lifecycle create -> commit -> archive -> reopen -> forget.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

// the test repos are throwaway: never sign their commits (a global commit.gpgsign with a hardware
// key would ask for a PIN and fail here)
Object.assign(process.env, { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false',
  GIT_CONFIG_KEY_1: 'tag.gpgsign', GIT_CONFIG_VALUE_1: 'false' });
const W = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-tasks-'));
process.env.WORKSPACE_DIR = path.join(W, 'ws');
fs.mkdirSync(process.env.WORKSPACE_DIR);
// no commit signing in the throwaway repos (a host config may sign with a hardware key)
const G = (args, cwd) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd, encoding: 'utf8',
  env: Object.assign({}, process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }) }).trim();

// remote with one commit on main
const remote = path.join(W, 'remote.git');
G(['init', '-q', '--bare', '-b', 'main', remote]);
const seed = path.join(W, 'seed');
G(['clone', '-q', remote, seed]);
fs.writeFileSync(path.join(seed, 'README.md'), 'hello\n');
G(['add', '.'], seed); G(['commit', '-q', '-m', 'init'], seed); G(['push', '-q', 'origin', 'HEAD:main'], seed);
// an existing workspace folder that becomes a base repo via {from}
G(['clone', '-q', remote, path.join(process.env.WORKSPACE_DIR, 'api.develop')]);

const tasks = require('../scripts/web-tasks.js');
const until = async (f) => { for (let i = 0; i < 100; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 50)); } throw new Error('timeout'); };

test('slugify: key + title, unicode, no leading dots', () => {
  assert.strictEqual(tasks.slugify('PROJ-123', 'Paging for /v1/items!'), 'PROJ-123-paging-for-v1-items');
  assert.strictEqual(tasks.slugify('', 'Починить алерты Grafana'), 'починить-алерты-grafana');
  assert.strictEqual(tasks.slugify('', '...'), 'task');
});

test('lifecycle: base repo, open, commit, archive, reopen, forget', async () => {
  const l0 = await tasks.list();
  assert.deepStrictEqual(l0.candidates, ['api.develop']);
  const j = tasks.addRepo({ from: 'api.develop' });                 // ".develop" suffix dropped
  assert.strictEqual(j.name, 'api');
  await until(() => j.state !== 'running');
  assert.strictEqual(j.state, 'done', j.error);
  const base = path.join(tasks.REPOS, 'api');
  assert.strictEqual(G(['remote', 'get-url', 'origin'], base), remote);   // real remote, not the folder

  const t = await tasks.open({ key: 'proj-123', title: 'Paging', url: 'https://jira/PROJ-123', repos: ['api'] });
  assert.strictEqual(t.created, true); assert.deepStrictEqual(t.errors, []);
  assert.strictEqual(t.slug, 'PROJ-123-paging'); assert.strictEqual(t.id, 'PROJ-123');
  const clone = path.join(t.path, 'api');
  assert.strictEqual(G(['rev-parse', '--abbrev-ref', 'HEAD'], clone), 'PROJ-123-paging');
  assert.strictEqual(G(['remote', 'get-url', 'origin'], clone), remote);
  assert.strictEqual(t.state, 'clean');                                  // nothing new yet
  assert.ok(tasks.isWorktree(clone), 'a worktree of the base repo, not a copy');
  assert.match(G(['worktree', 'list'], base), /PROJ-123-paging/);
  const guide = fs.readFileSync(path.join(t.path, 'CLAUDE.md'), 'utf8');
  assert.match(guide, /`api\/`: repository api, branch `PROJ-123-paging`/);
  assert.match(guide, /never edit, commit or check out branches there/);
  assert.deepStrictEqual(tasks.taskRepoDirs(t.path), [clone]);           // the session's extra directories
  assert.deepStrictEqual(tasks.taskRepoDirs(path.join(t.path, 'api')), []);

  const again = await tasks.open({ key: 'PROJ-123', title: 'whatever' });     // same id -> same task
  assert.strictEqual(again.created, false); assert.strictEqual(again.slug, t.slug);

  fs.writeFileSync(path.join(clone, 'a.txt'), 'x');
  let d = (await tasks.list()).tasks[0];
  assert.strictEqual(d.state, 'dirty');
  await assert.rejects(tasks.archive(t.slug), /uncommitted/);
  G(['add', '.'], clone); G(['commit', '-q', '-m', 'work'], clone);
  assert.strictEqual(G(['log', '-1', '--format=%s', 'PROJ-123-paging'], base), 'work');   // shared history: in the base at once
  d = (await tasks.list()).tasks[0];
  assert.strictEqual(d.state, 'unpushed'); assert.strictEqual(d.repos[0].unpushed, 1);

  const a = await tasks.archive(t.slug);
  assert.strictEqual(a.state, 'archived');
  assert.ok(!fs.existsSync(clone)); assert.ok(fs.existsSync(path.join(t.path, '.task.json')));
  assert.strictEqual(G(['log', '-1', '--format=%s', 'PROJ-123-paging'], base), 'work');   // branch kept in base

  const r = await tasks.reopen(t.slug);
  assert.strictEqual(r.archived, false);
  assert.strictEqual(G(['log', '-1', '--format=%s'], clone), 'work');
  assert.strictEqual(G(['rev-parse', '--abbrev-ref', 'HEAD'], clone), 'PROJ-123-paging');

  assert.throws(() => tasks.forget(t.slug), /archive the task first/);
  await tasks.archive(t.slug);
  tasks.forget(t.slug);
  assert.ok(!fs.existsSync(t.path));
});

test('a title equal to the key does not repeat in the folder name', async () => {
  const t = await tasks.open({ key: 'PROJ-456', title: 'PROJ-456' });
  assert.strictEqual(t.slug, 'PROJ-456');
});

test('tasks without a Jira key get a local id; unknown repos are reported, not fatal', async () => {
  const t = await tasks.open({ title: 'Fix grafana alerts', repos: ['nope'] });
  assert.match(t.id, /^local:fix-grafana-alerts$/);
  assert.strictEqual(t.errors.length, 1);
  await assert.rejects(tasks.open({}), /title or a key/);
});

test.after(() => fs.rmSync(W, { recursive: true, force: true }));

test('a repo picked by URL: remotes compare by host/owner/name, a bad URL is reported, not cloned', async () => {
  assert.strictEqual(tasks.remoteId('https://x:tok@github.com/Org/Repo.git'), 'github.com/org/repo');
  assert.strictEqual(tasks.remoteId('git@github.com:org/repo'), 'github.com/org/repo');
  const t = await tasks.open({ title: 'url repo check', repos: [{ url: 'file:///etc' }] });
  assert.strictEqual(t.errors.length, 1);
  assert.match(t.errors[0], /unsupported git URL/);
  assert.strictEqual((t.repos || []).length, 0);
});

test('repos/ stays fresh: fetch + fast-forward of the default branch; a guide someone rewrote is kept', async () => {
  const base = path.join(tasks.REPOS, 'api');
  fs.writeFileSync(path.join(seed, 'NEW.md'), 'new\n');
  G(['add', '.'], seed); G(['commit', '-q', '-m', 'upstream change'], seed); G(['push', '-q', 'origin', 'HEAD:main'], seed);
  await tasks.syncBases();
  assert.strictEqual(G(['log', '-1', '--format=%s'], base), 'upstream change');
  const t = await tasks.open({ title: 'Second task', repos: ['api'] });
  assert.ok(fs.existsSync(path.join(t.path, 'api', 'NEW.md')), 'new tasks start from the fresh default branch');
  fs.writeFileSync(path.join(t.path, 'CLAUDE.md'), '# my own notes\n');
  await tasks.addRepos(t.slug, ['api']);
  assert.strictEqual(fs.readFileSync(path.join(t.path, 'CLAUDE.md'), 'utf8'), '# my own notes\n');
});

// A new task's worktree skips its own fetch when the background sync fetched the base lately (a big
// repo's fetch takes seconds); a base not fetched for longer is fetched first, as before.
test('a fresh base is not fetched again for a new task; a stale one is', async () => {
  const base = path.join(tasks.REPOS, 'api'), fh = path.join(base, '.git', 'FETCH_HEAD');
  const push = (f) => { fs.writeFileSync(path.join(seed, f), f + '\n'); G(['add', '.'], seed); G(['commit', '-q', '-m', f], seed); G(['push', '-q', 'origin', 'HEAD:main'], seed); };
  await tasks.syncBases();                                     // just fetched: FETCH_HEAD is new
  push('FRESH.md');
  const a = await tasks.open({ title: 'Fresh base', repos: ['api'] });
  assert.ok(!fs.existsSync(path.join(a.path, 'api', 'FRESH.md')), 'no fetch: starts from the last synced origin/main');
  const old = new Date(Date.now() - 3600e3);
  fs.utimesSync(fh, old, old);                                 // last fetched an hour ago
  const b = await tasks.open({ title: 'Stale base', repos: ['api'] });
  assert.ok(fs.existsSync(path.join(b.path, 'api', 'FRESH.md')), 'fetched first: starts from the newest origin/main');
});

test('several repos are prepared at once and keep the picked order', async () => {
  G(['clone', '-q', remote, path.join(process.env.WORKSPACE_DIR, 'web.develop')]);
  const j = tasks.addRepo({ from: 'web.develop' });
  await until(() => j.state !== 'running');
  assert.strictEqual(j.state, 'done', j.error);
  const t = await tasks.open({ title: 'Two repos', repos: ['web', 'api', 'missing'] });
  assert.deepStrictEqual(t.repos.map((r) => r.name), ['web', 'api']);
  assert.strictEqual(t.errors.length, 1); assert.match(t.errors[0], /^missing:/);
  for (const n of ['web', 'api']) assert.ok(tasks.isWorktree(path.join(t.path, n)), n);
});

test('Add repo input: base name, owner/name and URLs; an unknown bare name is refused', async () => {
  assert.strictEqual(tasks.repoRef('api'), 'api');
  assert.deepStrictEqual(tasks.repoRef(' acme/widgets '), { url: 'https://github.com/acme/widgets.git' });
  assert.deepStrictEqual(tasks.repoRef('git@github.com:acme/widgets.git'), { url: 'git@github.com:acme/widgets' });
  assert.deepStrictEqual(tasks.repoRef('https://github.com/acme/widgets'), { url: 'https://github.com/acme/widgets' });
  assert.deepStrictEqual(tasks.repoRef({ url: 'x' }), { url: 'x' });
  const t = await tasks.open({ title: 'add repo input', repos: [] });
  await assert.rejects(tasks.addRepos(t.slug, ['no-such-repo']), /no base repo "no-such-repo": give owner\/name or a git URL/);
  await assert.rejects(tasks.addRepos(t.slug, [{ url: 'file://' + remote }]), /unsupported git URL/);
  const ok = await tasks.addRepos(t.slug, ['api']);
  assert.deepStrictEqual(ok.repos.map((r) => r.name), ['api']);
});
