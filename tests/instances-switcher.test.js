'use strict';
// The instances switcher (sidebar header chip): source assertions for the two pieces it needs —
// the sidecar's cross-origin allowance for /auth/state (the dialog's Check probes OTHER boxes'
// /auth/state with Basic credentials, so the browser preflights) and the launcher UI block.
// Run: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const sidecar = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'web-sidecar.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'html', 'launcher.html'), 'utf8');

const BYPASS = "if (req.method === 'OPTIONS' && String(req.url || '').split('?')[0] === '/auth/state') {";

test('sidecar: the /auth/state CORS preflight bypass sits before the auth check of the HTTP handler', () => {
  // one handler serves both the http and https listeners (createServer(handler) twice); the other
  // auth(req) is the WebSocket upgrade path, which never sees /auth/state
  assert.strictEqual(sidecar.split(BYPASS).length - 1, 1, 'the bypass block appears exactly once');
  const at = sidecar.indexOf("const a = auth(req);");
  const before = sidecar.lastIndexOf(BYPASS, at);
  assert.ok(before > 0 && at - before < 4000, 'the bypass precedes the handler auth check');
  const block = sidecar.slice(before, before + 380);
  assert.match(block, /access-control-allow-origin/, 'ACAO on the preflight answer');
  assert.match(block, /access-control-allow-headers': 'authorization'/, 'the Authorization header is allowed');
  assert.match(block, /res\.end\(\); return;/, 'the preflight ends the request');
});

test('sidecar: the /auth/state answer itself is marked cross-origin readable', () => {
  const at = sidecar.indexOf("path === '/auth/state'");
  assert.ok(at > 0, 'the /auth/state route exists');
  const block = sidecar.slice(at, at + 400);
  assert.match(block, /res\.setHeader\('access-control-allow-origin', '\*'\)/, 'ACAO before the JSON body');
});
