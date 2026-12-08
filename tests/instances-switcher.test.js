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

// ---------- Task 2: the launcher UI block ----------
const headAt = html.indexOf('<div class="side-head">');
const sideHead = headAt > 0 ? html.slice(headAt, html.indexOf('</div>', headAt)) : '';
const prAt2 = html.indexOf('===== PR tab');
const instAt = html.indexOf('===== instances switcher');
const instLineEnd = instAt > 0 ? html.indexOf('\n', instAt) : -1;
const instBlock = instAt > 0 ? html.slice(instAt, html.indexOf('=====', instLineEnd)) : '';

test('side-head: logo stays, the claude-box wordmark is gone, the instances chip is there', () => {
  assert.ok(headAt > 0, 'the sidebar header exists');
  assert.match(sideHead, /brand-mark/, 'the logo stays');
  assert.ok(!sideHead.includes('<b>box</b>'), 'the wordmark is removed from the sidebar header');
  assert.match(sideHead, /<button id="instbtn" class="ichip" type="button" title="Instances">/);
  assert.match(sideHead, /id="instname"/);
  assert.match(sideHead, /id="ipop"/, 'the floating panel lives in the header');
});

test('instances: storage, guarded URL parsing, current-tab navigation with ctrl/meta for a new tab', () => {
  assert.ok(instAt > 0, 'the instances switcher block exists');
  assert.match(instBlock, /'cb-instances'/, 'localStorage key');
  const cur = instBlock.slice(instBlock.indexOf('function instCur('), instBlock.indexOf('function instCur(') + 400);
  assert.match(cur, /try\s*{/, 'URL parsing is guarded');
  assert.match(cur, /new URL\(/, 'origin comparison via URL');
  assert.match(instBlock, /location\.href\s*=/, 'a plain click switches the current tab');
  assert.match(instBlock, /ctrlKey\|\|e\.metaKey/, 'ctrl/cmd opens a new tab');
  assert.match(instBlock, /window\.open\(/);
});

test('instances: Check talks cross-origin safely and reports unreachable boxes', () => {
  assert.match(instBlock, /\/auth\/state/, 'the Check endpoint');
  assert.match(instBlock, /Authorization/, 'Basic credentials on the probe');
  const enc = instBlock.slice(instBlock.indexOf('encodeURIComponent(') - 60, instBlock.indexOf('encodeURIComponent(') + 120);
  assert.match(enc, /btoa/, 'encodeURIComponent feeds btoa (non-Latin1 passwords)');
  assert.match(instBlock, /\.replace\(\/\\\/\+\$/, 'trailing slashes are trimmed from the URL');
  assert.match(instBlock, /unreachable/, 'a failed fetch says unreachable, not wrong password');
  assert.doesNotMatch(instBlock, /method:\s*'POST'/, 'read-only: the switcher never writes');
});

test('instances: panel and dialog plumbing', () => {
  assert.match(instBlock, /navigator\.clipboard/, 'Export/Import via the clipboard');
  assert.match(instBlock, /\.catch\(/, 'clipboard failures degrade to a status line');
  assert.match(instBlock, /closest\('#ipop'\)/, 'outside-click ignores the panel itself');
  assert.match(instBlock, /closest\('#instbtn'\)/, 'outside-click ignores the chip');
  assert.match(instBlock, /Escape/, 'Esc closes the panel');
  assert.match(instBlock, /data-ia="t"/, 'dialog: title field');
  assert.match(instBlock, /data-ia="u"/, 'dialog: url field');
  assert.match(instBlock, /data-ia="l"/, 'dialog: login field');
  assert.match(instBlock, /data-ia="p"/, 'dialog: password field');
  assert.match(instBlock, /instLoad\(\);\s*instRender\(\);/, 'the chip is painted on startup');
});

// ---------- follow-up: the current box is a managed row of its own ----------
test('instances: the current box gets a Manage button, a title, and cannot be deleted here', () => {
  assert.match(instBlock, /data-imanage="1"/, 'the Manage button in the panel');
  assert.match(instBlock, /function instManage\(/, 'Manage opens the dialog for the current box');
  assert.match(instBlock, /dataset\.cur/, 'the dialog knows it is editing the current box');
  assert.match(instBlock, /\.disabled=true/, 'the URL is not editable for the current box');
  assert.match(instBlock, /instDlgDel[\s\S]{0,200}dataset\.cur==='1'/, 'Delete refuses for the current box');
  assert.match(instBlock, /data-icur/, 'the current row is marked in the panel markup');
  assert.match(instBlock, /selfTitle/, 'the current box has its own stored title');
});
