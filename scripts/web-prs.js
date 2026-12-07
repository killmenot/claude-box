'use strict';
// The session's PR tab data (web-prs.js): one cached, gh-backed view per pull request.
// Every refresh is two gh calls: `gh pr view --json ...` for the core facts and one GraphQL
// query for review threads (the resolved flag is GraphQL-only). Results live in
// ~/.claude/web-prs-cache/<owner>--<repo>#<num>.json and are served stale-while-revalidate:
// an expired entry answers at once while a single in-flight promise refreshes it. All gh
// traffic goes through the injectable `run`, so tests never talk to GitHub.
// Read-only: nothing here writes to GitHub; actions stay behind the launcher's "Open on GitHub".
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const PR_URL = /github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/;
const FILE_CAP = 300;
const VIEW_FIELDS = 'url,number,title,state,isDraft,author,baseRefName,headRefName,commits,labels,body,updatedAt,reviewDecision,reviews,reviewRequests,mergeStateStatus,statusCheckRollup';
const THREADS_Q = 'query($owner:String!,$name:String!,$num:Int!){repository(owner:$owner,name:$name){pullRequest(number:$num)'
  + '{reviewThreads(first:50){nodes{isResolved,isOutdated,path,line,comments(first:20){nodes{author{login},body,createdAt}}}}}}}';
const BODY_MAX = 4000;

const clip = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) + '…' : s; };
const msg = (er) => String((er && er.message) || er || 'gh failed');

let run = (cmd, args) => new Promise((res, rej) => {
  execFile(cmd, args, { timeout: 15000, maxBuffer: 8 * 1024 * 1024 }, (e, out, err) => {
    if (e) rej(new Error(String((err || '').trim() || e.message || 'gh failed'))); else res(out);
  });
});
let now = Date.now, dir = '', ttlMs = 60000;
const PER_PR = new Map();          // pr url -> {p, at, view, busy}   (the web-context PR_FACTS shape)

function init(o) {
  o = o || {};
  if (o.run) run = o.run;
  if (o.now) now = o.now;
  if (o.ttlMs) ttlMs = o.ttlMs;
  dir = o.dir || path.join(process.env.HOME || '/home/node', '.claude', 'web-prs-cache');
  fs.mkdirSync(dir, { recursive: true });
  PER_PR.clear();
}

const parse = (url) => {
  const m = PR_URL.exec(String(url || ''));
  if (!m) return null;
  const repo = m[2].replace(/\.git$/, '');
  return { owner: m[1], repo, number: +m[3], key: `${m[1]}--${repo}#${m[3]}` };
};
const cacheName = (p) => p.key + '.json';

function entry(url) {
  const p = parse(url);
  if (!p) return null;
  let e = PER_PR.get(url);
  if (!e) {
    e = { p, at: 0, view: null, busy: null, files: null, filesBusy: null };
    try {                                   // warm from disk: entries survive restarts
      const f = JSON.parse(fs.readFileSync(path.join(dir, cacheName(p)), 'utf8'));
      if (f && f.view) { e.view = f.view; e.at = f.at || 0; }
      if (f && f.files) e.files = f.files;
    } catch (_) {}
    PER_PR.set(url, e);
  }
  return e;
}

function persist(e) {
  try {
    const file = path.join(dir, cacheName(e.p));
    const t = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(t, JSON.stringify({ at: e.at, view: e.view, files: e.files }));
    fs.renameSync(t, file);
  } catch (_) {}
}

// ---------- gh shapes -> the ViewData the tab renders ----------
function mapChecks(rollup) {
  const r = Array.isArray(rollup) ? rollup : [];
  return r.map((x) => {
    const status = String((x && (x.status || x.state)) || '');
    const pending = /PENDING|QUEUED|IN_PROGRESS|EXPECTED|WAITING/.test(status) || (!status && !x.conclusion);
    return { name: (x && (x.name || x.context || x.title)) || '', state: pending ? 'pending' : 'done', conclusion: (x && x.conclusion) || null };
  });
}

function mapThreads(nodes) {
  const arr = Array.isArray(nodes) ? nodes : (nodes && nodes.nodes) || [];
  return arr.map((t) => ({
    path: t.path || '', line: t.line || 0, resolved: !!t.isResolved, outdated: !!t.isOutdated,
    comments: (((t && t.comments) || {}).nodes || []).map((c) => ({
      by: (c.author && c.author.login) || '', body: clip(c.body, 1000), at: c.createdAt || '',
    })),
  }));
}

// Threads without GraphQL: the box's token often has only the `repo` scope, and on org repos the
// GraphQL query needs read:org. REST review comments still give the threads themselves (path,
// line, replies) but nothing about their resolved state - those come back marked approx:true.
function threadsFromRest(list) {
  const byRoot = new Map(), roots = [];
  for (const c of Array.isArray(list) ? list : []) {
    const comment = { by: (c.user && c.user.login) || '', body: clip(c.body, 1000), at: c.created_at || '' };
    const root = (c.in_reply_to_id && byRoot.get(c.in_reply_to_id)) || null;
    if (root) root.comments.push(comment);
    else {
      const t = { path: c.path || '', line: c.line || 0, resolved: false, approx: true, comments: [comment] };
      roots.push(t);
      if (c.id != null) byRoot.set(c.id, t);
    }
  }
  return roots;
}

// -> {gql: <parsed GraphQL>} or, when GraphQL is not allowed, {rest: <review comments>} or {gql: null}
function threadsFor(e) {
  return run('gh', ['api', 'graphql', '-f', 'query=' + THREADS_Q, '-f', 'owner=' + e.p.owner, '-f', 'name=' + e.p.repo, '-F', 'num=' + e.p.number])
    .then((o) => ({ gql: JSON.parse(o) }))
    .catch(() => run('gh', ['api', `repos/${e.p.owner}/${e.p.repo}/pulls/${e.p.number}/comments?per_page=100`])
      .then((o) => ({ rest: JSON.parse(o) }), () => ({ gql: null })));
}

function toView(p, v, th) {
  const state = v.state === 'MERGED' ? 'merged' : v.state === 'CLOSED' ? 'closed' : v.isDraft ? 'draft' : 'open';
  const rev = new Map();                       // latest review per login wins
  for (const r of v.reviews || []) {
    const st = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes' }[r.state];
    const by = (r.author && r.author.login) || '';
    if (st && by) rev.set(by, st);
  }
  for (const rq of v.reviewRequests || []) {
    const by = (typeof rq === 'string' && rq) || rq.login || (rq.requestedReviewer && rq.requestedReviewer.login) || '';
    if (by && !rev.has(by)) rev.set(by, 'review');
  }
  const gql = (th && th.gql && th.gql.data && th.gql.data.repository && th.gql.data.repository.pullRequest) || {};
  const threads = th && th.rest ? threadsFromRest(th.rest) : mapThreads(gql.reviewThreads);
  return {
    url: v.url || `https://github.com/${p.owner}/${p.repo}/pull/${p.number}`,
    owner: p.owner, repo: p.repo, number: p.number,
    title: clip(v.title, 200), state, author: (v.author && v.author.login) || '',
    base: v.baseRefName || '', head: v.headRefName || '', commits: (v.commits || []).length,
    labels: (v.labels || []).map((l) => l && l.name).filter(Boolean),
    reviewDecision: String(v.reviewDecision || '').toLowerCase(),
    reviewers: [...rev].map(([login, state]) => ({ login, state })),
    mergeable: v.mergeStateStatus || '',
    checks: mapChecks(v.statusCheckRollup),
    body: clip(v.body, BODY_MAX),
    threads,
    updatedAt: v.updatedAt || '',
  };
}

function kick(e, url) {
  const core = run('gh', ['pr', 'view', url, '--json', VIEW_FIELDS]).then((out) => JSON.parse(out));
  e.busy = Promise.all([core, threadsFor(e)]).then(([v, th]) => {
    const data = toView(e.p, v, th);
    e.view = data; e.at = now(); e.busy = null;
    persist(e);
    return data;
  }, (er) => { e.busy = null; throw er; });
  return e.busy;
}

// -> a plain result for the sync paths (fresh hit / miss / stale serve) or, with opts.refresh,
//    a Promise that settles when the forced fetch does. Callers may always Promise.resolve() it.
function view(url, opts) {
  opts = opts || {};
  const e = entry(url);
  if (!e) return { error: 'not a PR url' };
  if (opts.refresh) {
    const pr = e.busy || kick(e, url);         // a refresh joins an in-flight batch, never forks one
    return pr.then((d) => ({ fresh: true, data: d }), (er) => ({ error: msg(er) }));
  }
  if (e.view && now() - e.at <= ttlMs) return { fresh: true, data: e.view };
  if (e.view) {                                // expired: stale-while-revalidate
    if (!e.busy) kick(e, url);
    return { fresh: false, data: e.view, when: e.busy };
  }
  if (!e.busy) kick(e, url);
  return { fresh: false, error: 'no data yet', when: e.busy };
}

// ---------- changed files: one paginated gh api call, patches kept out of the list response ----------
function mapFiles(list) {
  const arr = Array.isArray(list) ? list : [];
  return {
    list: arr.slice(0, FILE_CAP).map((f) => ({
      path: f.filename || '', status: f.status || '', additions: f.additions || 0, deletions: f.deletions || 0,
      hasPatch: typeof f.patch === 'string',
    })),
    truncated: arr.length > FILE_CAP,
  };
}

function fetchFiles(e) {
  const grab = (page) => run('gh', ['api', `repos/${e.p.owner}/${e.p.repo}/pulls/${e.p.number}/files?per_page=100${page > 1 ? '&page=' + page : ''}`])
    .then((o) => JSON.parse(o));
  const pull = (page, acc) => grab(page).then((part) => {
    acc = acc.concat(part);
    if (part.length === 100 && acc.length < FILE_CAP && page < 4) return pull(page + 1, acc);
    return acc;
  });
  return pull(1, []).then((all) => {
    const mapped = mapFiles(all);
    const patches = {};
    for (const f of all.slice(0, FILE_CAP)) if (typeof f.patch === 'string') patches[f.filename] = f.patch;
    return Object.assign(mapped, { patches });
  });
}

function filesInner(e, file) {
  if (!file) return { files: { list: e.files.list, truncated: e.files.truncated } };
  const hit = e.files.list.find((f) => f.path === file);
  if (!hit) return { file: { path: file, hasPatch: false } };
  return { file: { path: file, hasPatch: hit.hasPatch, patch: hit.hasPatch ? e.files.patches[hit.path] : undefined } };
}

// -> a Promise of {fresh:true, files|file} or {error}; the list has the same TTL as the view,
//    the patches ride along in the cache (the browser asks for one file at a time).
function files(url, file) {
  const e = entry(url);
  if (!e) return Promise.resolve({ error: 'not a PR url' });
  if (!e.files || now() - e.files.at > ttlMs) {
    if (!e.filesBusy) {
      e.filesBusy = fetchFiles(e).then((f) => {
        e.files = Object.assign({ at: now() }, f);
        e.filesBusy = null;
        persist(e);
      }, (er) => { e.filesBusy = null; throw er; });
    }
    return e.filesBusy.then(() => Object.assign({ fresh: true }, filesInner(e, file)), (er) => ({ error: msg(er) }));
  }
  return Promise.resolve(Object.assign({ fresh: true }, filesInner(e, file)));
}

// ---------- the sidecar hook ----------
const json = (res, code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };

// -> true when the path belongs here (and the response has been written or is on its way)
function route(path, req, res) {
  if (path !== '/pr/view' && path !== '/pr/view/files') return false;
  const q = new URL(req.url, 'http://x').searchParams;
  const url = q.get('url') || '';
  if (!PR_URL.test(url)) { json(res, 400, { error: 'missing or invalid ?url=' }); return true; }
  if (path === '/pr/view') {
    Promise.resolve(view(url, { refresh: q.get('refresh') === '1' })).then((r) => {
      if (r.error === 'not a PR url') return json(res, 400, { error: r.error });
      if (r.error && r.fresh === undefined) return json(res, 502, { error: r.error });
      json(res, 200, r);                       // a plain miss ('no data yet') is a 200: the tab re-polls
    });
    return true;
  }
  files(url, q.get('file') || '').then((r) => {
    if (r.error) json(res, 502, { error: r.error }); else json(res, 200, r);
  });
  return true;
}

module.exports = { init, view, files, route, mapChecks, mapThreads, mapFiles };
