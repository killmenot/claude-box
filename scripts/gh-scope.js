'use strict';
// What part of GitHub this box shows, from its env file (off unless set):
//   GITHUB_OWNERS  owners and repos, space- or comma-separated: "acme" (an organization or a user:
//                  all its repos) or "acme/tools" (one repo). Empty = everything the account sees.
// It narrows the Today panel's PRs (and so the Today agent's view of them) and the repo picker of
// clone / New task. It is a view filter, not an access boundary: gh and the GitHub MCP server in a
// session still reach whatever the token can.
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})$/;
const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})\/[A-Za-z0-9_.-]{1,100}$/;

// the value without surrounding quotes; empty (or only quotes / blanks) -> ''
function val(v) { return String(v == null ? '' : v).trim().replace(/^(['"])(.*)\1$/, '$2').trim(); }

// -> {owners: [lowercase], repos: ['owner/repo' lowercase], bad: [entry], on: bool}
function config(env) {
  const e = env || process.env, owners = [], repos = [], bad = [];
  for (const s of val(e.GITHUB_OWNERS).split(/[\s,]+/).filter(Boolean)) {
    const x = s.replace(/^https?:\/\/github\.com\//i, '').replace(/\/$/, '').replace(/\.git$/i, '');
    if (OWNER.test(x)) { if (!owners.includes(x.toLowerCase())) owners.push(x.toLowerCase()); }
    else if (REPO.test(x)) { if (!repos.includes(x.toLowerCase())) repos.push(x.toLowerCase()); }
    else bad.push(s);
  }
  return { owners, repos, bad, on: owners.length + repos.length > 0 };
}

// 'owner/repo' -> shown in this box? (always true when GITHUB_OWNERS is not set)
function inScope(nameWithOwner, cfg) {
  const c = cfg || current();
  if (!c.on) return true;
  const n = String(nameWithOwner || '').toLowerCase(), owner = n.split('/')[0];
  return c.owners.includes(owner) || c.repos.includes(n);
}

// GitHub search qualifiers for the scope, e.g. "user:acme repo:other/tools" ('' when not set).
// Several user:/repo: qualifiers in one search are ORed; user: matches organizations too.
function qualifiers(cfg) {
  const c = cfg || current();
  return c.owners.map((o) => 'user:' + o).concat(c.repos.map((r) => 'repo:' + r)).join(' ');
}

// read once per process (the env does not change while the box runs); bad entries are reported once
let cur = null;
function current() {
  if (!cur) {
    cur = config();
    if (cur.bad.length) console.error('claude-box github: GITHUB_OWNERS: ignored', cur.bad.join(', '),
      '(expected "owner" or "owner/repo")');
  }
  return cur;
}
// a short label for the UI: "acme, other/tools" ('' when not set)
function label(cfg) { const c = cfg || current(); return c.owners.concat(c.repos).join(', '); }

module.exports = { config, inScope, qualifiers, label, current };
