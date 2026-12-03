'use strict';
// Several Grafanas in one box, each with a label. In the env file:
//
//   GRAFANA_INSTANCES=prod,staging
//   GRAFANA_PROD_URL=https://grafana-prod.example.com
//   GRAFANA_PROD_SERVICE_ACCOUNT_TOKEN=...
//   GRAFANA_PROD_LABEL=Production EU, Loki + Prometheus      (optional: the URL's host otherwise)
//
// web-serve.js seeds one MCP server "grafana-<id>" per instance (the "grafana" entry of
// claude-defaults/mcp.json is the template); cb-mcp.js tells Claude which server is which (its
// MCP instructions carry the labels). The single GRAFANA_URL + GRAFANA_SERVICE_ACCOUNT_TOKEN pair
// still means the plain "grafana" server; GRAFANA_LABEL labels it.
//
// Settings > Grafana (GET /grafana in web-sidecar.js) lists them all with a live check: the box asks
// each Grafana with its token; the page gets the label, server, URL and the outcome, never the token.
//
// The URL and the token stay in the environment: a seeded server is a shell that copies them into
// GRAFANA_URL / GRAFANA_SERVICE_ACCOUNT_TOKEN when it starts, so ~/.claude.json holds only the
// variable names (Claude Code does not expand ${VAR} in a user-scope server for us).

const ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// first line of a seeded server's script: marks the servers this module owns, so one whose id left
// GRAFANA_INSTANCES is removed and a "grafana-*" server the user added by hand is left alone
const MARK = '# claude-box: GRAFANA_INSTANCES';

const prefix = (id) => 'GRAFANA_' + id.toUpperCase().replace(/-/g, '_') + '_';
const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 200);
function hostOf(u) { try { return new URL(u).host || u; } catch (_) { return u; } }

// { list: [{ id, server, url, label, urlVar, tokenVar }], skipped: [{ id, why }] }
function instances(env = process.env) {
  const list = [], skipped = [], seen = new Set();
  for (const raw of String(env.GRAFANA_INSTANCES || '').split(/[\s,]+/)) {
    const id = raw.trim().toLowerCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (!ID_RE.test(id)) { skipped.push({ id: raw, why: 'an id takes only a-z, 0-9 and "-"' }); continue; }
    const p = prefix(id), url = oneLine(env[p + 'URL']);
    if (!url || !env[p + 'SERVICE_ACCOUNT_TOKEN']) {
      skipped.push({ id, why: `${p}URL and ${p}SERVICE_ACCOUNT_TOKEN must both be set` });
      continue;
    }
    list.push({ id, server: 'grafana-' + id, url, label: oneLine(env[p + 'LABEL']) || hostOf(url),
      urlVar: p + 'URL', tokenVar: p + 'SERVICE_ACCOUNT_TOKEN' });
  }
  return { list, skipped };
}

// the plain "grafana" server of GRAFANA_URL, or null
function single(env = process.env) {
  const url = oneLine(env.GRAFANA_URL);
  return url ? { id: '', server: 'grafana', url, label: oneLine(env.GRAFANA_LABEL) || hostOf(url),
    urlVar: 'GRAFANA_URL', tokenVar: 'GRAFANA_SERVICE_ACCOUNT_TOKEN' } : null;
}

// the MCP server config of one instance, built from the "grafana" template of mcp.json
function serverConfig(template, inst) {
  const t = template && typeof template === 'object' ? template : {};
  const tEnv = Object.assign({}, t.env);
  delete tEnv.GRAFANA_URL; delete tEnv.GRAFANA_SERVICE_ACCOUNT_TOKEN;
  const script = `${MARK}\nexport GRAFANA_URL="$${inst.urlVar}" GRAFANA_SERVICE_ACCOUNT_TOKEN="$${inst.tokenVar}"\nexec "$0" "$@"`;
  return { type: 'stdio', command: 'sh',
    args: ['-c', script, t.command || 'mcp-grafana'].concat(Array.isArray(t.args) ? t.args : []), env: tEnv };
}

function isSeeded(cfg) {
  return !!(cfg && cfg.command === 'sh' && Array.isArray(cfg.args) &&
    typeof cfg.args[1] === 'string' && cfg.args[1].startsWith(MARK));
}

// Bring the "grafana-<id>" servers of mcpServers in line with the env; returns the skipped ids.
function sync(mcpServers, template, env = process.env) {
  const { list, skipped } = instances(env);
  const want = new Set(list.map((i) => i.server));
  for (const [name, cfg] of Object.entries(mcpServers)) {
    if (isSeeded(cfg) && !want.has(name)) delete mcpServers[name];
  }
  for (const inst of list) mcpServers[inst.server] = serverConfig(template, inst);
  return skipped;
}

// What Claude is told about them (cb-mcp.js sends it as MCP instructions); '' when there is no Grafana.
function instructions(env = process.env) {
  const all = [single(env)].filter(Boolean).concat(instances(env).list);
  if (!all.length) return '';
  return ['Grafana instances in this box (MCP server: what it is):']
    .concat(all.map((i) => `- ${i.server}: ${i.label} (${i.url})`))
    .concat([all.length > 1
      ? 'Each one is its own MCP server with the same tools (mcp__<server>__...). When the user names an ' +
        'environment or an instance, use that server; if it is unclear which one is meant, ask.'
      : 'Its tools are mcp__' + all[0].server + '__*.'])
    .join('\n');
}

// ---------- Settings > Grafana: is each one reachable with its token? ----------
// The call is /api/user: it needs a real identity (the token's user or service account). A Grafana
// with anonymous access answers most other APIs (/api/search, ...) for a wrong token too, as the
// anonymous viewer, so they cannot tell a good token from a bad one.
// ok: the token was accepted · auth: refused (401/403) · down: no answer or another error · notoken: the single GRAFANA_URL has no token. Checked results live CHECK_TTL.
const CHECK_TTL = 60e3;
const CHECKS = new Map();          // server -> {at, url, state, detail}
async function check(inst, env = process.env, fetchFn = globalThis.fetch) {
  const token = env[inst.tokenVar];
  if (!token) return { state: 'notoken', detail: inst.tokenVar + ' is not set' };
  const hit = CHECKS.get(inst.server);
  if (hit && hit.url === inst.url && Date.now() - hit.at < CHECK_TTL) return { state: hit.state, detail: hit.detail };
  let state, detail = '';
  try {
    const r = await fetchFn(inst.url.replace(/\/+$/, '') + '/api/user',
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
// GET /grafana: {instances: [{server, label, url, state, detail}], skipped: [{id, why}]} — no tokens
async function status(env = process.env, fetchFn) {
  const { list, skipped } = instances(env);
  const all = [single(env)].filter(Boolean).concat(list);
  const out = await Promise.all(all.map(async (i) => Object.assign(
    { server: i.server, label: i.label, url: i.url }, await check(i, env, fetchFn))));
  return { instances: out, skipped };
}

module.exports = { instances, single, serverConfig, isSeeded, sync, instructions, check, status, MARK,
  _checks: CHECKS };
