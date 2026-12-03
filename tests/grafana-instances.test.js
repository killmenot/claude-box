'use strict';
// scripts/grafana-instances.js: several Grafanas (GRAFANA_INSTANCES), each its own MCP server with a label.
// Run: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const gi = require('../scripts/grafana-instances.js');

const ENV = {
  GRAFANA_INSTANCES: 'prod, Staging-EU  prod bad_id nourl',
  GRAFANA_PROD_URL: 'https://grafana-prod.example.com',
  GRAFANA_PROD_SERVICE_ACCOUNT_TOKEN: 'tok-prod',
  GRAFANA_PROD_LABEL: '  Production\n EU  ',
  GRAFANA_STAGING_EU_URL: 'https://grafana-staging.example.com/',
  GRAFANA_STAGING_EU_SERVICE_ACCOUNT_TOKEN: 'tok-stg',
  GRAFANA_NOURL_SERVICE_ACCOUNT_TOKEN: 'x',
};

test('instances: ids from the list, deduplicated, lower-cased; a bad or incomplete one is skipped', () => {
  const { list, skipped } = gi.instances(ENV);
  assert.deepStrictEqual(list.map((i) => [i.server, i.label, i.urlVar, i.tokenVar]), [
    ['grafana-prod', 'Production EU', 'GRAFANA_PROD_URL', 'GRAFANA_PROD_SERVICE_ACCOUNT_TOKEN'],
    ['grafana-staging-eu', 'grafana-staging.example.com', 'GRAFANA_STAGING_EU_URL', 'GRAFANA_STAGING_EU_SERVICE_ACCOUNT_TOKEN'],
  ]);
  assert.deepStrictEqual(skipped.map((s) => s.id), ['bad_id', 'nourl']);
  assert.match(skipped[1].why, /GRAFANA_NOURL_URL/);
  assert.deepStrictEqual(gi.instances({}), { list: [], skipped: [] });
});

test('a seeded server keeps the secrets out of its config and hands them to mcp-grafana', () => {
  const inst = gi.instances(ENV).list[0];
  const cfg = gi.serverConfig({ type: 'stdio', command: 'mcp-grafana', args: ['--debug'],
    env: { GRAFANA_URL: '${GRAFANA_URL:-}', GRAFANA_SERVICE_ACCOUNT_TOKEN: '${GRAFANA_SERVICE_ACCOUNT_TOKEN:-}', KEEP: '1' } }, inst);
  assert.strictEqual(cfg.command, 'sh');
  assert.deepStrictEqual(cfg.args.slice(2), ['mcp-grafana', '--debug']);
  assert.deepStrictEqual(cfg.env, { KEEP: '1' });
  assert.ok(!JSON.stringify(cfg).includes('tok-prod'));
  assert.ok(!JSON.stringify(cfg).includes('example.com'));
  assert.ok(gi.isSeeded(cfg));
  // run the script with `env` in place of mcp-grafana: it sees the instance's URL and token
  const r = spawnSync('sh', ['-c', cfg.args[1], 'env'],
    { env: Object.assign({ PATH: process.env.PATH, GRAFANA_URL: 'https://other.example.com' }, ENV), encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  const seen = Object.fromEntries(r.stdout.split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  assert.strictEqual(seen.GRAFANA_URL, 'https://grafana-prod.example.com');
  assert.strictEqual(seen.GRAFANA_SERVICE_ACCOUNT_TOKEN, 'tok-prod');
});

test('sync: adds the listed ones, removes a dropped one, leaves the user\'s own grafana-* alone', () => {
  const servers = { grafana: { command: 'mcp-grafana' }, 'grafana-mine': { command: 'mcp-grafana' } };
  gi.sync(servers, servers.grafana, ENV);
  assert.deepStrictEqual(Object.keys(servers).sort(), ['grafana', 'grafana-mine', 'grafana-prod', 'grafana-staging-eu']);
  const skipped = gi.sync(servers, servers.grafana, Object.assign({}, ENV, { GRAFANA_INSTANCES: 'staging-eu' }));
  assert.deepStrictEqual(skipped, []);
  assert.deepStrictEqual(Object.keys(servers).sort(), ['grafana', 'grafana-mine', 'grafana-staging-eu']);
  gi.sync(servers, servers.grafana, {});
  assert.deepStrictEqual(Object.keys(servers).sort(), ['grafana', 'grafana-mine']);
});

test('instructions: every Grafana with its label, the single GRAFANA_URL one included; none without', () => {
  assert.strictEqual(gi.instructions({}), '');
  const t = gi.instructions(Object.assign({ GRAFANA_URL: 'https://grafana.example.com', GRAFANA_LABEL: 'Legacy' }, ENV));
  assert.match(t, /^Grafana instances in this box/);
  assert.match(t, /- grafana: Legacy \(https:\/\/grafana\.example\.com\)/);
  assert.match(t, /- grafana-prod: Production EU \(https:\/\/grafana-prod\.example\.com\)/);
  assert.match(t, /- grafana-staging-eu: grafana-staging\.example\.com /);
  assert.match(t, /if it is unclear which one is meant, ask/);
  assert.ok(!t.includes('tok-'));
  assert.match(gi.instructions({ GRAFANA_URL: 'https://g.example.com' }), /- grafana: g\.example\.com[\s\S]*mcp__grafana__\*/);
});

test('cb-mcp sends the instructions on initialize, and none when the box has no Grafana', async () => {
  const init = (env) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'cb-mcp.js')], { env: Object.assign({ PATH: process.env.PATH }, env) });
    let buf = '';
    const t = setTimeout(() => { p.kill(); reject(new Error('no answer')); }, 5000);
    p.stdout.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i >= 0) { clearTimeout(t); p.stdin.end(); resolve(JSON.parse(buf.slice(0, i)).result); }
    });
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } }) + '\n');
  });
  const on = await init(ENV);
  assert.strictEqual(on.serverInfo.name, 'claude-box');
  assert.match(on.instructions, /grafana-prod: Production EU/);
  const off = await init({});
  assert.strictEqual(off.instructions, undefined);
});

test('status (Settings > Grafana): each one checked with its token; the answer holds no token', async () => {
  gi._checks.clear();
  const calls = [];
  const fake = async (url, o) => {
    calls.push([url, o.headers.Authorization]);
    if (url.includes('grafana-prod')) return { status: 200 };
    if (url.includes('grafana-staging')) return { status: 401 };
    throw Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } });
  };
  const env = Object.assign({ GRAFANA_URL: 'https://old.example.com', GRAFANA_SERVICE_ACCOUNT_TOKEN: 'tok-old' }, ENV);
  const o = await gi.status(env, fake);
  assert.deepStrictEqual(o.instances.map((i) => [i.server, i.state, i.detail]), [
    ['grafana', 'down', 'ENOTFOUND'],
    ['grafana-prod', 'ok', ''],
    ['grafana-staging-eu', 'auth', 'HTTP 401'],
  ]);
  assert.deepStrictEqual(o.instances[1], { server: 'grafana-prod', label: 'Production EU', url: 'https://grafana-prod.example.com', state: 'ok', detail: '' });
  assert.ok(!JSON.stringify(o).includes('tok-'));
  assert.deepStrictEqual(o.skipped.map((s) => s.id), ['bad_id', 'nourl']);
  assert.deepStrictEqual(calls.find((c) => c[0].includes('grafana-staging')),
    ['https://grafana-staging.example.com/api/user', 'Bearer tok-stg']);
  // a minute's cache: no second round of requests
  await gi.status(env, fake);
  assert.strictEqual(calls.length, 3);
  // the single GRAFANA_URL without a token is listed, not checked
  const n = await gi.status({ GRAFANA_URL: 'https://g.example.com' }, fake);
  assert.deepStrictEqual(n.instances.map((i) => i.state), ['notoken']);
  assert.strictEqual(calls.length, 3);
});
