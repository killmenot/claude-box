'use strict';
// The PR tab's server module (scripts/web-prs.js): cached PR views assembled from gh.
// All gh traffic goes through an injected `run`, so no test talks to GitHub.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const NOW = 1796400000000;
const URL_ = 'https://github.com/acme/checkout/pull/148';

// a minimal `gh pr view --json ...` response for the fake PR
const PRV = {
  url: URL_, number: 148,
  title: 'Add idempotency keys to payment retries',
  state: 'OPEN', isDraft: true,
  author: { login: 'dev-anna' },
  baseRefName: 'main', headRefName: 'feat/idempotency-retry',
  commits: [{ oid: 'a' }, { oid: 'b' }, { oid: 'c' }, { oid: 'd' }],
  labels: [{ name: 'payments' }, { name: 'backend' }],
  body: 'Payment retries could double-charge on timeouts.',
  updatedAt: '2026-12-04T10:00:00Z',
  reviewDecision: 'REVIEW_REQUIRED',
  reviews: [{ author: { login: 'max' }, state: 'CHANGES_REQUESTED', body: '' }],
  reviewRequests: [{ login: 'max' }],
  mergeStateStatus: 'CONFLICTING',
  statusCheckRollup: [
    { name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' },
    { name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' },
    { name: 'e2e', status: 'COMPLETED', conclusion: 'FAILURE' },
  ],
};

// a minimal GraphQL reviewThreads response: one resolved thread with 2 comments, one open
const GQL = { data: { repository: { pullRequest: { reviewThreads: { nodes: [
  { isResolved: true, isOutdated: false, path: 'tests/retry.test.ts', line: 12,
    comments: { nodes: [
      { author: { login: 'max' }, body: 'Cover the NX-collision case too?', createdAt: '2026-12-03T15:00:00Z' },
      { author: { login: 'dev-anna' }, body: 'Added in 7f21c', createdAt: '2026-12-03T16:00:00Z' },
    ] } },
  { isResolved: false, isOutdated: true, path: 'src/payments/retry.ts', line: null,
    comments: { nodes: [
      { author: { login: 'max' }, body: 'Can we cap retries at 3 here?', createdAt: '2026-12-04T09:00:00Z' },
    ] } },
] } } } } };

// a gh runner stub: answers `gh pr view` and `gh api graphql`, counts every call.
// `hold: 'view'|'graphql'` parks that one call on a promise the test resolves via holdRes.
function fakeRun(over) {
  const st = { calls: 0, hold: null, holdRes: null, filesArgs: [] };
  st.run = (cmd, args) => {
    st.calls++;
    if (over && over.reject) return Promise.reject(new Error('gh failed'));
    const isView = args[0] === 'pr' && args[1] === 'view', isGql = args.includes('graphql');
    if (st.noGql && isGql) return Promise.reject(new Error("GraphQL: Your token has not been granted the required scopes to execute this query. The 'login' field requires one of the following scopes: ['read:org']"));
    if (args[0] === 'api' && /pulls\/\d+\/comments/.test(args[1] || '')) {
      return Promise.resolve(JSON.stringify(st.restComments || []));
    }
    if (args[0] === 'api' && /pulls\/\d+\/files/.test(args[1] || '')) {
      st.filesArgs.push(args[1]);
      const all = (over && over.files) || FILES3;
      const page = /[?&]page=(\d+)/.exec(args[1]);          // not per_page!
      const start = page ? (+page[1] - 1) * 100 : 0;
      return Promise.resolve(JSON.stringify(all.slice(start, start + 100)));
    }
    if (st.hold && ((st.hold === 'view' && isView) || (st.hold === 'graphql' && isGql))) {
      return new Promise((res) => { st.holdRes = res; });
    }
    if (isGql) return Promise.resolve(JSON.stringify(GQL));
    if (isView) return Promise.resolve(JSON.stringify((over && over.prv) || PRV));
    return Promise.reject(new Error('unexpected gh call: ' + args.join(' ')));
  };
  return st;
}

function fresh(st, over) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-prs-'));
  const prs = require('../scripts/web-prs.js');
  prs.init(Object.assign({ run: st.run, now: () => NOW, dir }, over || {}));
  return { prs, dir, clean: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const cacheFile = (dir) => path.join(dir, 'acme--checkout#148.json');

test('mapChecks: rollup entries become {name,state,conclusion}, pending stays pending', () => {
  const { mapChecks } = require('../scripts/web-prs.js');
  assert.deepStrictEqual(mapChecks([]), []);
  const out = mapChecks([{ conclusion: 'SUCCESS' }, { conclusion: 'FAILURE' }, { status: 'PENDING' }]);
  assert.strictEqual(out.length, 3);
  assert.strictEqual(out[1].conclusion, 'FAILURE');
  assert.strictEqual(out[2].state, 'pending');
  const named = mapChecks(PRV.statusCheckRollup);
  assert.strictEqual(named.length, 3);
  assert.strictEqual(named[0].name, 'build');
  assert.strictEqual(named[2].state, 'done');
});

test('mapThreads: resolved flag, line null becomes 0, comments keep {by,body,at}', () => {
  const { mapThreads } = require('../scripts/web-prs.js');
  const out = mapThreads(GQL.data.repository.pullRequest.reviewThreads.nodes);
  assert.strictEqual(out.length, 2);
  assert.strictEqual(out[0].resolved, true);
  assert.strictEqual(out[0].comments.length, 2);
  assert.deepStrictEqual(out[0].comments[0], { by: 'max', body: 'Cover the NX-collision case too?', at: '2026-12-03T15:00:00Z' });
  assert.strictEqual(out[1].resolved, false);
  assert.strictEqual(out[1].line, 0);
  assert.strictEqual(out[1].outdated, true);
});

test('view: a miss kicks the background fetch; the next call returns the assembled data', async () => {
  const st = fakeRun();
  const { prs, dir, clean } = fresh(st);
  try {
    const r1 = prs.view(URL_);
    assert.strictEqual(r1.fresh, false);
    assert.strictEqual(r1.error, 'no data yet');
    assert.ok(r1.when, 'the miss exposes the pending refresh');
    await r1.when;
    const r2 = prs.view(URL_);
    assert.strictEqual(r2.fresh, true);
    assert.strictEqual(r2.data.title, 'Add idempotency keys to payment retries');
    assert.strictEqual(r2.data.state, 'draft');
    assert.strictEqual(r2.data.checks.length, 3);
    assert.strictEqual(r2.data.threads.length, 2);
    assert.strictEqual(r2.data.owner, 'acme');
    assert.strictEqual(r2.data.repo, 'checkout');
    assert.strictEqual(r2.data.number, 148);
    assert.strictEqual(r2.data.author, 'dev-anna');
    assert.strictEqual(r2.data.mergeable, 'CONFLICTING');
    assert.deepStrictEqual(r2.data.reviewers, [{ login: 'max', state: 'changes' }]);
    assert.strictEqual(r2.data.commits, 4);
    assert.ok(fs.existsSync(cacheFile(dir)), 'the cache file exists for the next call');
  } finally { clean(); }
});

test('view: state maps MERGED and CLOSED to merged/closed, draft wins on OPEN', async () => {
  const st = fakeRun({ prv: Object.assign({}, PRV, { state: 'MERGED', isDraft: false }) });
  const { prs, dir, clean } = fresh(st);
  try {
    const merged = await prs.view(URL_, { refresh: true });
    assert.strictEqual(merged.data.state, 'merged');
    const st2 = fakeRun({ prv: Object.assign({}, PRV, { state: 'CLOSED', isDraft: false }) });
    prs.init({ run: st2.run, now: () => NOW, dir });
    const closed = await prs.view(URL_, { refresh: true });
    assert.strictEqual(closed.data.state, 'closed');
  } finally { clean(); }
});

test('view: two calls in the same tick dedupe into one fetch batch (2 gh calls, not 4)', async () => {
  const st = fakeRun();
  const { prs, clean } = fresh(st);
  try {
    const a = prs.view(URL_);
    const b = prs.view(URL_);
    await a.when; await b.when;
    const r = prs.view(URL_);
    assert.strictEqual(r.fresh, true);
    assert.strictEqual(st.calls, 2, 'one gh pr view + one graphql, shared by both callers');
  } finally { clean(); }
});

test('view: expired cache is served at once (fresh:false) while one refresh runs', async () => {
  const st = fakeRun();
  const { prs, dir, clean } = fresh(st);
  try {
    const warm = await prs.view(URL_, { refresh: true });
    assert.strictEqual(warm.fresh, true);
    st.hold = 'graphql';                                     // park the next graphql call
    const f = JSON.parse(fs.readFileSync(cacheFile(dir), 'utf8'));
    f.at = NOW - 120000;                                     // age the cached entry itself
    fs.writeFileSync(cacheFile(dir), JSON.stringify(f));
    prs.init({ run: st.run, now: () => NOW, dir });          // drop the in-memory entry: reload from disk
    const r = prs.view(URL_);
    assert.strictEqual(r.fresh, false);
    assert.strictEqual(r.data.title, warm.data.title, 'stale data comes back at once');
    assert.ok(r.when, 'a background refresh is in flight');
    assert.strictEqual(st.calls, 4, 'exactly one extra batch started (2 + 2), no stampede');
    st.hold = null;
    st.holdRes(JSON.stringify(GQL));
    await r.when;
    assert.strictEqual(prs.view(URL_).fresh, true);
    assert.strictEqual(st.calls, 4);
  } finally { clean(); }
});

test('view: refresh:true ignores the TTL and returns the new data', async () => {
  const st = fakeRun({ prv: Object.assign({}, PRV, { title: 'Renamed PR' }) });
  const { prs, dir, clean } = fresh(st);
  try {
    await prs.view(URL_, { refresh: true });
    const st2 = fakeRun({ prv: Object.assign({}, PRV, { title: 'Renamed PR' }) });
    prs.init({ run: st2.run, now: () => NOW, dir });          // same dir: warm cache on disk
    const r = await prs.view(URL_, { refresh: true });
    assert.strictEqual(r.fresh, true);
    assert.strictEqual(r.data.title, 'Renamed PR');
  } finally { clean(); }
});

test('view: a failing gh run resolves {error}, does not throw, leaves the cache empty', async () => {
  const st = fakeRun({ reject: true });
  const { prs, dir, clean } = fresh(st);
  try {
    const r = await prs.view(URL_, { refresh: true });
    assert.strictEqual(r.error, 'gh failed');
    assert.ok(!fs.existsSync(cacheFile(dir)), 'nothing cached on failure');
    const again = prs.view(URL_);
    assert.strictEqual(again.error, 'no data yet', 'the failed entry is not stuck as busy');
    await again.when.catch(() => {});                        // the retry rejects too; nothing hangs
  } finally { clean(); }
});

// ---------- Task 2: changed files + route dispatcher ----------

const FILES3 = [
  { filename: 'src/payments/retry.ts', status: 'modified', additions: 18, deletions: 5, patch: '@@ -18,12 +18,31 @@' },
  { filename: 'src/payments/idempotency.ts', status: 'added', additions: 12, deletions: 0, patch: '@@ -0,0 +1,12 @@' },
  { filename: 'assets/logo.png', status: 'modified', additions: 0, deletions: 0, patch: null },
];
const tick = () => new Promise((r) => setTimeout(r, 10));
function stubRes() {
  const r = { code: 0, body: '' };
  r.writeHead = (c) => { r.code = c; };
  r.end = (b) => { r.body = String(b || ''); };
  return r;
}

test('mapFiles: list without patch bodies, hasPatch per file, capped at 300', () => {
  const { mapFiles } = require('../scripts/web-prs.js');
  const out = mapFiles(FILES3);
  assert.strictEqual(out.truncated, false);
  assert.deepStrictEqual(out.list[0], { path: 'src/payments/retry.ts', status: 'modified', additions: 18, deletions: 5, hasPatch: true });
  assert.strictEqual(out.list[2].hasPatch, false);
  const big = mapFiles(Array.from({ length: 305 }, (_, i) => ({ filename: 'f' + i, status: 'modified', additions: 1, deletions: 0, patch: '@@' })));
  assert.strictEqual(big.truncated, true);
  assert.strictEqual(big.list.length, 300);
});

test('files: one page of gh api, list cached, the per-file patch served from it', async () => {
  const st = fakeRun();
  const { prs, clean } = fresh(st);
  try {
    const r = await prs.files(URL_);
    assert.strictEqual(r.fresh, true);
    assert.strictEqual(st.filesArgs[0], 'repos/acme/checkout/pulls/148/files?per_page=100');
    assert.strictEqual(r.files.list.length, 3);
    assert.strictEqual(st.calls, 1, 'the list call is the only gh call');
    const one = await prs.files(URL_, 'src/payments/retry.ts');
    assert.strictEqual(one.file.hasPatch, true);
    assert.strictEqual(one.file.patch, '@@ -18,12 +18,31 @@');
    assert.strictEqual(st.calls, 1, 'the patch comes from the cached list, no second call');
    const bin = await prs.files(URL_, 'assets/logo.png');
    assert.strictEqual(bin.file.hasPatch, false);
    const again = await prs.files(URL_);
    assert.strictEqual(st.calls, 1, 'the list is served from cache within the TTL');
  } finally { clean(); }
});

test('files: pagination walks up to the cap', async () => {
  const st = fakeRun({ files: Array.from({ length: 150 }, (_, i) => ({ filename: 'f' + i, status: 'modified', additions: 1, deletions: 0, patch: '@@' })) });
  const { prs, clean } = fresh(st);
  try {
    const r = await prs.files(URL_);
    assert.strictEqual(st.calls, 2, 'two pages for 150 files');
    assert.ok(st.filesArgs[1].includes('page=2'));
    assert.strictEqual(r.files.list.length, 150);
    assert.strictEqual(r.files.truncated, false);
  } finally { clean(); }
});

test('files: a failing gh call resolves {error}', async () => {
  const st = fakeRun({ reject: true });
  const { prs, clean } = fresh(st);
  try {
    const r = await prs.files(URL_);
    assert.strictEqual(r.error, 'gh failed');
  } finally { clean(); }
});

test('route: /pr/view answers 200 with data, /pr/view/files serves a patch, bad urls 400, other paths false', async () => {
  const st = fakeRun();
  const { prs, clean } = fresh(st);
  try {
    assert.strictEqual(prs.route('/pr/other', { url: '/' }, stubRes()), false);
    const bad = stubRes();
    prs.route('/pr/view', { url: '/?url=' }, bad);
    await tick();
    assert.strictEqual(bad.code, 400);
    const warm = stubRes();
    prs.route('/pr/view', { url: '/?url=' + encodeURIComponent(URL_) + '&refresh=1' }, warm);
    await tick();
    assert.strictEqual(warm.code, 200);
    assert.strictEqual(JSON.parse(warm.body).data.title, PRV.title);
    const one = stubRes();
    prs.route('/pr/view/files', { url: '/?url=' + encodeURIComponent(URL_) + '&file=src/payments/retry.ts' }, one);
    await tick();
    assert.strictEqual(one.code, 200);
    assert.strictEqual(JSON.parse(one.body).file.patch, '@@ -18,12 +18,31 @@');
  } finally { clean(); }
});

test('route: a gh failure on refresh answers 502, a plain miss answers 200', async () => {
  const st = fakeRun({ reject: true });
  const { prs, clean } = fresh(st);
  try {
    const bad = stubRes();
    prs.route('/pr/view', { url: '/?url=' + encodeURIComponent(URL_) + '&refresh=1' }, bad);
    await tick();
    assert.strictEqual(bad.code, 502);
    assert.strictEqual(JSON.parse(bad.body).error, 'gh failed');
  } finally { clean(); }
  const st2 = fakeRun();
  const f2 = fresh(st2);
  try {
    const miss = stubRes();
    f2.prs.route('/pr/view', { url: '/?url=' + encodeURIComponent(URL_) }, miss);
    await tick();
    assert.strictEqual(miss.code, 200);
    assert.strictEqual(JSON.parse(miss.body).error, 'no data yet', 'the tab re-polls a miss');
  } finally { f2.clean(); }
});

// ---------- Task 3: the sidecar mounts the routes ----------
// Source assertions, the web-serve TDZ-guard way: the wiring itself only runs in the box.
test('sidecar: prs is required, init()ed in a try/catch, and routed before the /pr/view paths', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'web-sidecar.js'), 'utf8');
  const req = src.indexOf("require(process.env.WEB_PRS_MODULE || './web-prs.js')");
  assert.ok(req > 0, 'web-prs.js is required via WEB_PRS_MODULE');
  const init = src.indexOf('prs.init(');
  assert.ok(init > req, 'prs.init() right after the require');
  const block = src.slice(src.lastIndexOf('let prs', req), req + 200);
  assert.match(block, /try \{[\s\S]*\}\s*catch \(e\) \{ console\.error\('prs disabled:', e\.message\); \}/, 'the init is wrapped in try/catch logging "prs disabled:"');
  const route = src.indexOf("path === '/pr/view'");
  assert.ok(route > init, 'the /pr/view routes come after the init (the bgModel TDZ rule)');
  assert.match(src.slice(route, route + 220), /if \(!prs\) \{ json\(res, 503, \{ enabled: false, error: 'prs module not loaded' \}\); return; \}/, 'a missing module answers 503');
  assert.match(src.slice(route, route + 320), /prs\.route\(path, req, res\); return;/, 'the routes delegate to prs.route');
});

// ---------- fix: a GraphQL failure must not kill the whole view ----------
// The box's token often has only the `repo` scope; review threads via GraphQL need read:org on
// org repos. The view itself (REST) must survive, and the threads fall back to the REST review
// comments (resolved state unknown there -> approx:true).
test('view survives a GraphQL failure: data lands, threads empty', async () => {
  const st = fakeRun();
  const { prs, dir, clean } = fresh(st);
  st.noGql = true;                                          // the graphql call rejects
  try {
    const r = await prs.view(URL_, { refresh: true });
    assert.strictEqual(r.fresh, true);
    assert.strictEqual(r.data.title, PRV.title);
    assert.deepStrictEqual(r.data.threads, []);
    assert.ok(fs.existsSync(cacheFile(dir)), 'the view is cached despite the graphql failure');
  } finally { clean(); }
});

test('threads fall back to REST review comments when GraphQL is not allowed', async () => {
  const st = fakeRun();
  const { prs, clean } = fresh(st);
  st.noGql = true;
  st.restComments = [
    { id: 1, in_reply_to_id: null, path: 'src/payments/retry.ts', line: 24, body: 'Can we cap retries at 3 here?', user: { login: 'max' }, created_at: '2026-12-04T09:00:00Z' },
    { id: 2, in_reply_to_id: 1, path: 'src/payments/retry.ts', line: 24, body: 'MAX_ATTEMPTS is the cap, pushing.', user: { login: 'dev-anna' }, created_at: '2026-12-04T09:30:00Z' },
    { id: 3, in_reply_to_id: null, path: 'README.md', line: 8, body: 'Document the TTL?', user: { login: 'max' }, created_at: '2026-12-04T10:00:00Z' },
  ];
  try {
    const r = await prs.view(URL_, { refresh: true });
    assert.strictEqual(r.fresh, true);
    assert.strictEqual(r.data.threads.length, 2, 'two threads: the retry.ts one with a reply, the README one');
    const t0 = r.data.threads[0];
    assert.strictEqual(t0.path, 'src/payments/retry.ts');
    assert.strictEqual(t0.line, 24);
    assert.strictEqual(t0.comments.length, 2);
    assert.strictEqual(t0.approx, true, 'resolved state is unknown without GraphQL');
    assert.strictEqual(t0.comments[1].by, 'dev-anna');
  } finally { clean(); }
});
