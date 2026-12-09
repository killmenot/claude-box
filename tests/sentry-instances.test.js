'use strict';
// scripts/sentry-instances.js: several Sentry orgs/accounts (SENTRY_INSTANCES), each its own MCP
// server with a label. Run: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const si = require('../scripts/sentry-instances.js');

const ENV = {
  SENTRY_INSTANCES: 'ru-services, FR-Mobile  fr-proj bad_id notoken badorg purl selfhost inhttp',
  SENTRY_RU_SERVICES_AUTH_TOKEN: 'tok-ru',
  SENTRY_RU_SERVICES_ORG: 'services',
  SENTRY_RU_SERVICES_LABEL: '  RU services\n prod+stage  ',
  SENTRY_FR_MOBILE_AUTH_TOKEN: 'tok-frm',
  SENTRY_FR_MOBILE_ORG: 'mobile',
  SENTRY_FR_PROJ_AUTH_TOKEN: 'tok-frp',
  SENTRY_FR_PROJ_ORG: 'acme/services',
  SENTRY_SELFHOST_AUTH_TOKEN: 'tok-self',
  SENTRY_SELFHOST_ORG: 'ops',
  SENTRY_SELFHOST_URL: 'https://sentry.example.com/',
  SENTRY_INHTTP_AUTH_TOKEN: 'tok-in',
  SENTRY_INHTTP_URL: 'http://sentry.internal:9000/',
  SENTRY_BADORG_AUTH_TOKEN: 'x',
  SENTRY_BADORG_ORG: 'no space/org',
  SENTRY_PURL_AUTH_TOKEN: 'x',
  SENTRY_PURL_URL: 'https://sentry.example.com/path',
};

test('instances: ids from the list, deduplicated, lower-cased; a bad or incomplete one is skipped', () => {
  const { list, skipped } = si.instances(ENV);
  assert.deepStrictEqual(list.map((i) => [i.server, i.label, i.url, i.org, i.project, i.urlForm]), [
    ['sentry-ru-services', 'RU services prod+stage', 'https://sentry.io', 'services', '', ''],
    ['sentry-fr-mobile', 'mobile', 'https://sentry.io', 'mobile', '', ''],
    ['sentry-fr-proj', 'acme', 'https://sentry.io', 'acme', 'services', ''],
    ['sentry-selfhost', 'ops', 'https://sentry.example.com', 'ops', '', 'host'],
    ['sentry-inhttp', 'inhttp', 'http://sentry.internal:9000', '', '', 'http'],
  ]);
  assert.deepStrictEqual(skipped.map((s) => s.id), ['bad_id', 'notoken', 'badorg', 'purl']);
  assert.match(skipped[1].why, /SENTRY_NOTOKEN_AUTH_TOKEN/);
  assert.match(skipped[2].why, /ORG/);
  assert.match(skipped[3].why, /URL/);
  assert.deepStrictEqual(si.instances({}), { list: [], skipped: [] });
});

test('a seeded server keeps the token out of its config and hands it to sentry-mcp at start', () => {
  const list = si.instances(ENV).list;
  const by = (s) => list.filter((i) => i.server === s)[0];
  // SaaS with an org: only the token is exported, the server runs scoped to the org
  const cfg = si.serverConfig(by('sentry-ru-services'));
  assert.strictEqual(cfg.command, 'sh');
  assert.deepStrictEqual(cfg.args.slice(2), ['sentry-mcp', '--org', 'services']);
  assert.ok(!JSON.stringify(cfg).includes('tok-ru'));
  assert.ok(si.isSeeded(cfg));
  assert.ok(!si.isSeeded({ type: 'stdio', command: 'sentry-mcp', args: [] }));
  // org/project splits into two flags
  assert.deepStrictEqual(si.serverConfig(by('sentry-fr-proj')).args.slice(2), ['sentry-mcp', '--org', 'acme', '--project', 'services']);
  // run the script with `env` in place of sentry-mcp: it sees the token, and a self-hosted URL
  // arrives as SENTRY_HOST (scheme and slash gone) or SENTRY_URL, never in ~/.claude.json
  const seenOf = (inst) => {
    const c = si.serverConfig(inst);
    const r = spawnSync('sh', ['-c', c.args[1], 'env'],
      { env: Object.assign({ PATH: process.env.PATH, SENTRY_AUTH_TOKEN: 'outside' }, ENV), encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    return Object.fromEntries(r.stdout.split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  };
  const seen = seenOf(by('sentry-ru-services'));
  assert.strictEqual(seen.SENTRY_AUTH_TOKEN, 'tok-ru');
  assert.strictEqual(seen.SENTRY_HOST, undefined);
  assert.strictEqual(seenOf(by('sentry-selfhost')).SENTRY_HOST, 'sentry.example.com');
  assert.strictEqual(seenOf(by('sentry-inhttp')).SENTRY_URL, 'http://sentry.internal:9000');
});

test('sync: adds the listed ones, removes a dropped one, leaves the user\'s own sentry-* alone', () => {
  const servers = { sentry: { type: 'http', url: 'https://mcp.sentry.dev/mcp' }, 'sentry-mine': { command: 'sentry-mcp' } };
  si.sync(servers, ENV);
  assert.deepStrictEqual(Object.keys(servers).sort(),
    ['sentry', 'sentry-fr-mobile', 'sentry-fr-proj', 'sentry-inhttp', 'sentry-mine', 'sentry-ru-services', 'sentry-selfhost']);
  const skipped = si.sync(servers, Object.assign({}, ENV, { SENTRY_INSTANCES: 'ru-services' }));
  assert.deepStrictEqual(skipped, []);
  assert.deepStrictEqual(Object.keys(servers).sort(), ['sentry', 'sentry-mine', 'sentry-ru-services']);
  si.sync(servers, {});
  assert.deepStrictEqual(Object.keys(servers).sort(), ['sentry', 'sentry-mine']);
});

test('instructions: every instance with its label and org; none without', () => {
  assert.strictEqual(si.instructions({}), '');
  const t = si.instructions(ENV);
  assert.match(t, /^Sentry instances in this box/);
  assert.match(t, /- sentry-ru-services: RU services prod\+stage \(sentry\.io, org services\)/);
  assert.match(t, /- sentry-selfhost: ops \(sentry\.example\.com, org ops\)/);
  assert.match(t, /- sentry-inhttp: inhttp \(sentry\.internal:9000\)$/m);
  assert.match(t, /if it is unclear which one is meant, ask/);
  assert.ok(!t.includes('tok-'));
  assert.match(si.instructions({ SENTRY_INSTANCES: 'one', SENTRY_ONE_AUTH_TOKEN: 't' }), /Its tools are mcp__sentry-one__\*/);
});

test('cb-mcp sends the instructions on initialize: sentry alone, with grafana, and none without', async () => {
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
  assert.match(on.instructions, /sentry-ru-services: RU services/);
  const both = await init(Object.assign({ GRAFANA_INSTANCES: 'g', GRAFANA_G_URL: 'https://g.example.com', GRAFANA_G_SERVICE_ACCOUNT_TOKEN: 't' }, ENV));
  assert.match(both.instructions, /Grafana instances/);
  assert.match(both.instructions, /Sentry instances/);
  const off = await init({});
  assert.strictEqual(off.instructions, undefined);
});

test('status (Settings > Sentry): each one checked with its token against its org; the answer holds no token', async () => {
  si._checks.clear();
  const calls = [];
  const fake = async (url, o) => {
    calls.push([url, o.headers.Authorization]);
    if (url.includes('sentry.example.com')) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    if (url.endsWith('/organizations/mobile/')) return { status: 401 };
    return { status: 200 };
  };
  const o = await si.status(ENV, fake);
  assert.deepStrictEqual(o.instances.map((i) => [i.server, i.state, i.detail]), [
    ['sentry-ru-services', 'ok', ''],
    ['sentry-fr-mobile', 'auth', 'HTTP 401'],
    ['sentry-fr-proj', 'ok', ''],
    ['sentry-selfhost', 'down', 'ENOTFOUND'],
    ['sentry-inhttp', 'ok', ''],
  ]);
  assert.deepStrictEqual(o.instances[0],
    { server: 'sentry-ru-services', label: 'RU services prod+stage', url: 'https://sentry.io', org: 'services', state: 'ok', detail: '' });
  assert.ok(!JSON.stringify(o).includes('tok-'));
  assert.deepStrictEqual(o.skipped.map((s) => s.id), ['bad_id', 'notoken', 'badorg', 'purl']);
  assert.deepStrictEqual(calls.find((c) => c[0].includes('/organizations/mobile/')),
    ['https://sentry.io/api/0/organizations/mobile/', 'Bearer tok-frm']);
  assert.deepStrictEqual(calls.find((c) => c[0].startsWith('http://sentry.internal')),
    ['http://sentry.internal:9000/api/0/organizations/', 'Bearer tok-in']);
  // a minute's cache: no second round of requests
  await si.status(ENV, fake);
  assert.strictEqual(calls.length, 5);
});
