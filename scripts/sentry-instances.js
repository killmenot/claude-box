'use strict';
// Several Sentry orgs or accounts in one box, each its own MCP server. In the env file:
//
//   SENTRY_INSTANCES=ru-backend,ru-mobile
//   SENTRY_RU_BACKEND_AUTH_TOKEN=...                    (an auth token of that account; sentry.io
//                                                        SaaS when no URL is given)
//   SENTRY_RU_BACKEND_ORG=backend                       (optional: scopes the server to one org,
//                                                        "org" or "org/project")
//   SENTRY_RU_BACKEND_LABEL=RU backend                  (optional: the org, else the id)
//   SENTRY_RU_BACKEND_URL=https://sentry.example.com    (optional: a self-hosted Sentry; a host or
//                                                        an http:// URL, no path)
//
// web-serve.js seeds one MCP server "sentry-<id>" per instance, running the image's sentry-mcp
// (see the Dockerfile: installed like the other Node MCP servers, not through npx); cb-mcp.js tells
// Claude which server is which (its MCP instructions carry the labels). The plain "sentry" entry of
// claude-defaults/mcp.json (SaaS OAuth) is not touched; MCP_SENTRY=0 in .env takes it out of the box.
//
// Settings > Sentry (GET /sentry in web-sidecar.js) lists them all with a live check: the box asks
// each Sentry's API with its token; the page gets the label, server, URL and the outcome, never the
// token.
//
// The token stays in the environment: a seeded server is a shell that copies it into
// SENTRY_AUTH_TOKEN when it starts, so ~/.claude.json holds only the variable name (Claude Code does
// not expand ${VAR} in a user-scope server for us). A self-hosted URL goes the same way, as
// SENTRY_HOST (a host) or SENTRY_URL (an http:// URL).

const ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ORG_RE = /^[A-Za-z0-9_.-]+$/;
// first line of a seeded server's script: marks the servers this module owns, so one whose id left
// SENTRY_INSTANCES is removed and a "sentry-*" server the user added by hand is left alone
const MARK = '# claude-box: SENTRY_INSTANCES';
const SAAS = 'https://sentry.io';
// host or scheme://host[:port], with an optional trailing slash — a path would be silently dropped
const URL_RE = /^(https?:\/\/)?[A-Za-z0-9._-]+(?::[0-9]+)?\/?$/;

const prefix = (id) => 'SENTRY_' + id.toUpperCase().replace(/-/g, '_') + '_';
const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 200);
function hostOf(u) { try { return new URL(u).host || u; } catch (_) { return u; } }

// the API base the box talks to (and Settings links to): an http:// URL as given, else https://host
function baseUrl(raw) {
  if (/^http:\/\//i.test(raw)) return raw.replace(/\/+$/, '');
  return 'https://' + raw.replace(/^https:\/\//i, '').replace(/\/+$/, '');
}

// { list: [{ id, server, url, label, org, project, urlForm, urlVar, tokenVar }], skipped: [{ id, why }] }
function instances(env = process.env) {
  const list = [], skipped = [], seen = new Set();
  for (const raw of String(env.SENTRY_INSTANCES || '').split(/[\s,]+/)) {
    const id = raw.trim().toLowerCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (!ID_RE.test(id)) { skipped.push({ id: raw, why: 'an id takes only a-z, 0-9 and "-"' }); continue; }
    const p = prefix(id), tokenVar = p + 'AUTH_TOKEN';
    if (!env[tokenVar]) { skipped.push({ id, why: tokenVar + ' must be set' }); continue; }
    const m = /^([A-Za-z0-9_.-]+)(?:\/([A-Za-z0-9_.-]+))?$/.exec(oneLine(env[p + 'ORG']));
    if (env[p + 'ORG'] && !m) { skipped.push({ id, why: p + 'ORG takes "org" or "org/project" slugs' }); continue; }
    const rawUrl = oneLine(env[p + 'URL']);
    if (rawUrl && !URL_RE.test(rawUrl)) { skipped.push({ id, why: p + 'URL takes a host or a scheme://host[:port], no path' }); continue; }
    list.push({
      id, server: 'sentry-' + id,
      url: rawUrl ? baseUrl(rawUrl) : SAAS,
      label: oneLine(env[p + 'LABEL']) || (m && m[1]) || id,
      org: (m && m[1]) || '', project: (m && m[2]) || '',
      urlForm: !rawUrl ? '' : /^http:\/\//i.test(rawUrl) ? 'http' : 'host',
      urlVar: p + 'URL', tokenVar,
    });
  }
  return { list, skipped };
}

// The MCP server config of one instance: a shell that reads the token (and a self-hosted URL) from
// the environment when the server starts, then runs the image's sentry-mcp, scoped to the org.
function serverConfig(inst) {
  const lines = [MARK, 'export SENTRY_AUTH_TOKEN="$' + inst.tokenVar + '"'];
  if (inst.urlForm === 'http') lines.push('export SENTRY_URL="${' + inst.urlVar + '%/}"');
  if (inst.urlForm === 'host') lines.push('u="${' + inst.urlVar + '#https://}"; export SENTRY_HOST="${u%/}"');
  const args = [];
  if (inst.org) args.push('--org', inst.org);
  if (inst.project) args.push('--project', inst.project);
  return { type: 'stdio', command: 'sh',
    args: ['-c', lines.join('\n') + '\nexec "$0" "$@"', 'sentry-mcp'].concat(args) };
}

function isSeeded(cfg) {
  return !!(cfg && cfg.command === 'sh' && Array.isArray(cfg.args) &&
    typeof cfg.args[1] === 'string' && cfg.args[1].startsWith(MARK));
}

// Bring the "sentry-<id>" servers of mcpServers in line with the env; returns the skipped ids.
function sync(mcpServers, env = process.env) {
  const { list, skipped } = instances(env);
  const want = new Set(list.map((i) => i.server));
  for (const [name, cfg] of Object.entries(mcpServers)) {
    if (isSeeded(cfg) && !want.has(name)) delete mcpServers[name];
  }
  for (const inst of list) mcpServers[inst.server] = serverConfig(inst);
  return skipped;
}

// What Claude is told about them (cb-mcp.js sends it as MCP instructions); '' when there is none.
function instructions(env = process.env) {
  const { list } = instances(env);
  if (!list.length) return '';
  return ['Sentry instances in this box (MCP server: what it is):']
    .concat(list.map((i) => '- ' + i.server + ': ' + i.label + ' (' + hostOf(i.url) + (i.org ? ', org ' + i.org : '') + ')'))
    .concat([list.length > 1
      ? 'Each one is its own MCP server with the same tools (mcp__<server>__...). When the user names ' +
        'an account, org or environment, use that server; if it is unclear which one is meant, ask.'
      : 'Its tools are mcp__' + list[0].server + '__*.'])
    .join('\n');
}

// ---------- Settings > Sentry: is each one reachable with its token? ----------
// The call lists (or names) the orgs the token can read, so it tells a good token from a bad one and
// an org the token cannot see from one it can (403). ok: the token was accepted · auth: refused
// (401/403) · down: no answer or another error. Checked results live CHECK_TTL.
const CHECK_TTL = 60e3;
const CHECKS = new Map();          // server -> {at, url, state, detail}
async function check(inst, env = process.env, fetchFn = globalThis.fetch) {
  const token = env[inst.tokenVar];
  if (!token) return { state: 'down', detail: inst.tokenVar + ' is not set' };
  const hit = CHECKS.get(inst.server);
  if (hit && hit.url === inst.url && Date.now() - hit.at < CHECK_TTL) return { state: hit.state, detail: hit.detail };
  let state, detail = '';
  try {
    const r = await fetchFn(inst.url + '/api/0/organizations/' + (inst.org ? inst.org + '/' : ''),
      { headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' }, signal: AbortSignal.timeout(6000), redirect: 'manual' });
    state = r.status >= 200 && r.status < 300 ? 'ok' : r.status === 401 || r.status === 403 ? 'auth' : 'down';
    if (state !== 'ok') detail = 'HTTP ' + r.status;
  } catch (e) {
    state = 'down';
    detail = oneLine((e && e.cause && (e.cause.code || e.cause.message)) || (e && (e.name === 'TimeoutError' ? 'no answer in 6 s' : e.message)) || 'error');
  }
  CHECKS.set(inst.server, { at: Date.now(), url: inst.url, state, detail });
  return { state, detail };
}
// GET /sentry: {instances: [{server, label, url, org, state, detail}], skipped: [{id, why}]} — no tokens
async function status(env = process.env, fetchFn) {
  const { list, skipped } = instances(env);
  const out = await Promise.all(list.map(async (i) => Object.assign(
    { server: i.server, label: i.label, url: i.url, org: i.org }, await check(i, env, fetchFn))));
  return { instances: out, skipped };
}

module.exports = { instances, serverConfig, isSeeded, sync, instructions, check, status, MARK,
  _checks: CHECKS };
