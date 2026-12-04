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
    e = { p, at: 0, view: null, busy: null };
    try {                                   // warm from disk: entries survive restarts
      const f = JSON.parse(fs.readFileSync(path.join(dir, cacheName(p)), 'utf8'));
      if (f && f.view) { e.view = f.view; e.at = f.at || 0; }
    } catch (_) {}
    PER_PR.set(url, e);
  }
  return e;
}

function writeCache(p, data, at) {
  try {
    const file = path.join(dir, cacheName(p));
    const t = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(t, JSON.stringify({ at, view: data }));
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

function toView(p, v, g) {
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
  const gql = (g && g.data && g.data.repository && g.data.repository.pullRequest) || {};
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
    threads: mapThreads(gql.reviewThreads),
    updatedAt: v.updatedAt || '',
  };
}

function kick(e, url) {
  e.busy = Promise.all([
    run('gh', ['pr', 'view', url, '--json', VIEW_FIELDS]),
    run('gh', ['api', 'graphql', '-f', 'query=' + THREADS_Q, '-f', 'owner=' + e.p.owner, '-f', 'name=' + e.p.repo, '-F', 'num=' + e.p.number]),
  ]).then(([out, gql]) => {
    const data = toView(e.p, JSON.parse(out), JSON.parse(gql));
    e.view = data; e.at = now(); e.busy = null;
    writeCache(e.p, data, e.at);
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

module.exports = { init, view, mapChecks, mapThreads };
