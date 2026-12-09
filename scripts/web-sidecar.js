#!/usr/bin/env node
'use strict';
// Lightweight HTTP sidecar in front of ttyd. Single origin:
//   /            -> launcher (html/launcher.html)
//   /sessions    -> session registry list (web-registry.js)
//   /metrics     -> host + session metrics (web-metrics.js)
//   /say         -> voice alerts for the browser to speak (Monitoring/notify.sh queue)
//   /preview     -> tmux screenshot of a session (web-preview.js)
//   /search      -> search through session history (web-search.js)
//   /chat/ws     -> web chat over the Claude Agent SDK (web-chat.js), /chat/info, /dirs
//   /categories  -> GET/POST the sidebar categories (~/.claude/web-categories.json)
//   /workspace   -> file manager: GET ls|file|text|image (image: any absolute path, raster only), POST /workspace/{mkdir,rename,copy,move,trash,clone,upload,save} (web-workspace.js)
//   /inbox       -> the coordinator's cards: GET list, POST /inbox/act {token, op: send|seen|later|allow|deny} (web-inbox.js)
//   /tasks       -> task workspaces: GET list, POST /tasks/{open,archive,reopen,refresh,forget,add-repos,repo-add}
//   /auth        -> web login: GET /auth/state, POST /auth/password {user, password, current} (web-auth.js)
//   /ssh         -> the box's ssh-agent: GET /ssh/status, POST /ssh/unlock {passphrase} (web-ssh.js)
//   /git         -> GitHub via gh: GET /git/status, GET /git/repos, POST /git/{login,login/cancel,logout,identity} (web-git.js)
//   /models      -> model providers: GET list, POST {act: key|remove|default} (web-models.js); /model: the wizard's step
//   /claude-auth -> Claude sign-in from the UI (claude auth login): POST {act: start|paste|cancel}, GET status
//   /term,/token,/ws -> proxy to the internal ttyd (127.0.0.1:TTYD_PORT)
//   /sessions/{storage,archive,restore,remove} -> archive or delete a session with its folder (web-archive.js)
//   /context     -> a session's PRs, Slack threads and Jira issues for the context strip (web-context.js)
//   /browser     -> the built-in browser (web-browser.js, only with ./claude-box --browser): viewer page, noVNC, WS /browser/websockify
//   /artifact    -> the artifact panel's files (web-artifact.js): GET /artifact/f/<abs path>, /artifact/stat?p=
//   /code        -> VS Code (code-server) for the Code tab, only with ./claude-box --vscode (web-code.js); POST /codetheme {theme}
// Started by web-serve.js (the container entrypoint); `node web-sidecar.js` runs it standalone.
const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');
const registry = require('./web-registry.js');
const { metrics } = require('./web-metrics.js');
const { preview } = require('./web-preview.js');
const { search } = require('./web-search.js');
// CSRF / cross-site WebSocket / DNS-rebinding guard + the login check (see web-guard.js)
const webGuard = require('./web-guard.js');
const code = require('./web-code.js');
const artifact = require('./web-artifact.js');
const browser = require('./web-browser.js');
// Claude's playwright tools name their session by token, or (a new chat, a console) by the chat's or
// tmux session's name; the Browser tab uses the token
browser.setKeyResolver((k) => { try { const r = registry.list().find((x) => x.token === k || x.name === k || x.tmuxSession === k); return r ? r.token : k; } catch (_) { return k; } });
const context = require('./web-context.js');
const sshAgent = require('./web-ssh.js');
const guard = webGuard.makeGuard();

// The address the listeners bind to inside the container. WEB_LISTEN_ADDR is set only by the
// bridge overlay (docker-compose.ports.yml): there Docker forwards published ports to the
// container's own interface, never to its loopback, so it must be 0.0.0.0. WEB_TERMINAL_INTERFACE
// stays the address exposed on the host.
const IFACE = process.env.WEB_LISTEN_ADDR || process.env.WEB_TERMINAL_INTERFACE || '127.0.0.1';
const PORT  = parseInt(process.env.WEB_TERMINAL_PORT || '7681', 10);
const TLS_PORT = parseInt(process.env.WEB_TLS_PORT || '8443', 10);   // https listener (if a cert is present)
const TTYD  = parseInt(process.env.TTYD_PORT || '7682', 10);
const LAUNCHER = process.env.WEB_LAUNCHER || '/usr/local/share/claude-web/launcher.html';
const PW = process.env.WEB_TERMINAL_PASSWORD || '';
const USER = process.env.WEB_TERMINAL_USER || 'claude';
// the login (set in the UI; the .env password still works) and the browser sessions
const webAuth = require('./web-auth.js');
const authStore = webAuth.makeStore({ dir: process.env.WEB_AUTH_DIR, envUser: USER, envPassword: PW });
const COOKIE = webAuth.cookieName(PORT);
const webGit = require('./web-git.js');

// Web chat module (HTML UI over the Agent SDK). Optional: if it fails to load, the launcher
// falls back to console-only and everything else keeps working.
let chat = null;
try { chat = require(process.env.WEB_CHAT_MODULE || './web-chat.js'); }
catch (e) { console.error('web chat disabled:', e.message); }
// Sidebar categories: user-made groups + session -> category assignments. Stored server-side
// so every device (desktop, phone) sees the same layout. Shape: {cats:[{id,name}], map:{token:id}}.
const CATS_FILE = process.env.WEB_CATEGORIES || require('path').join(process.env.HOME || '/home/node', '.claude', 'web-categories.json');
function readCats() {
  try { const o = JSON.parse(fs.readFileSync(CATS_FILE, 'utf8')); return { cats: o.cats || [], map: o.map || {}, quiet: o.quiet || {} }; }
  catch (_) { return { cats: [], map: {}, quiet: {} }; }
}
function cleanCats(o) {
  const str = (v, n) => String(v == null ? '' : v).slice(0, n);
  const cats = (Array.isArray(o && o.cats) ? o.cats : []).slice(0, 100)
    .map((c) => ({ id: str(c && c.id, 40), name: str(c && c.name, 80) })).filter((c) => c.id && c.name);
  const ids = new Set(cats.map((c) => c.id)), map = {};
  Object.entries((o && typeof o.map === 'object' && o.map) || {}).slice(0, 5000)
    .forEach(([k, v]) => { if (ids.has(String(v))) map[str(k, 64)] = String(v); });
  // sessions kept out of the "Active" system category (loops, monitors)
  const quiet = {};
  Object.keys((o && typeof o.quiet === 'object' && o.quiet) || {}).slice(0, 5000).forEach((k) => { quiet[str(k, 64)] = 1; });
  return { cats, map, quiet };
}
function writeCats(o) {
  const tmp = CATS_FILE + '.' + process.pid + '.tmp';
  fs.mkdirSync(require('path').dirname(CATS_FILE), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(o)); fs.renameSync(tmp, CATS_FILE);
}
let workspace = null;
try { workspace = require(process.env.WEB_WORKSPACE_MODULE || './web-workspace.js'); }
catch (e) { console.error('workspace manager disabled:', e.message); }
const archive = require('./web-archive.js');
let tasks = null;
try { tasks = require(process.env.WEB_TASKS_MODULE || './web-tasks.js'); }
catch (e) { console.error('tasks disabled:', e.message); }
let wire = null;      // records what the background agents send to the model and get back (web-wire.js)
try { wire = require(process.env.WEB_WIRE_MODULE || './web-wire.js'); } catch (e) { console.error('wire log disabled:', e.message); }
let models = null;              // model providers (web-models.js)
try { models = require(process.env.WEB_MODELS_MODULE || './web-models.js'); } catch (e) { console.error('models disabled:', e.message); }
// the background runs' model (Today, Inbox, the brief): WEB_BG_MODEL, see web-models.js bgSelect;
// null keeps them on the Claude account.
// Declared BEFORE the panel/inbox/brief init blocks below: they take it as a dependency.
const bgModel = () => {
  if (!models || !models.bgSelect) return null;
  const sel = models.bgSelect(process.env.WEB_BG_MODEL);
  if (!sel) return null;
  const base = Object.assign({}, process.env, { CLAUDE_WEB_CHAT: '1' });
  delete base.WEB_TERMINAL_PASSWORD; delete base.NGROK_AUTHTOKEN;
  return { model: sel.model, env: models.envFor(sel, base) };
};
let panel = null;     // the right-hand "Today" panel (GitHub + an MCP snapshot collected by a cheap agent)
try { panel = require(process.env.WEB_PANEL_MODULE || './web-panel.js'); if (chat && chat.getSdk) panel.init({ getSdk: chat.getSdk, wire, bgModel }); }
catch (e) { console.error('panel disabled:', e.message); }
let inbox = null;     // the Inbox coordinator: one card per session that needs a look (web-inbox.js)
try {
  inbox = require(process.env.WEB_INBOX_MODULE || './web-inbox.js');
  if (chat && chat.getSdk) {
    inbox.init({ getSdk: chat.getSdk, wire, listSessions: () => chat.decorate(registry.list()), pendingPerms: chat.pendingPerms,
      answerPerm: chat.answerPerm, sendTo: chat.sendTo, transcriptPath: chat.transcriptPath, bgModel });
  }
} catch (e) { console.error('inbox disabled:', e.message); }
let brief = null;     // the session brief for the right panel: task, PRs, signals, actions (web-brief.js)
try {
  brief = require(process.env.WEB_BRIEF_MODULE || './web-brief.js');
  if (chat && chat.getSdk) brief.init({ chat, registry, context, inbox, bgModel, wire });
} catch (e) { console.error('brief disabled:', e.message); }
let prs = null;       // the session's PR tab: cached gh-backed PR views (web-prs.js)
try { prs = require(process.env.WEB_PRS_MODULE || './web-prs.js'); prs.init(); }
catch (e) { console.error('prs disabled:', e.message); }
// small JSON request bodies only
function readJson(req, limit, cb) {
  let body = '', big = false;
  req.on('data', (d) => { body += d; if (body.length > limit) { big = true; req.destroy(); } });
  req.on('end', () => { if (big) return; let o = null; try { o = JSON.parse(body || '{}'); } catch (_) {} cb(o); });
}
// shown instead of the UI until this browser is signed in, while no login exists yet
const SIGNIN_PAGE = (bad) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>claude-box: sign in</title>
<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.55 system-ui,-apple-system,sans-serif;background:#f7f8fa;color:#1f2430}
@media (prefers-color-scheme:dark){body{background:#0f1218;color:#d6dbe4}code{background:#1c212b!important}}
main{max-width:460px;padding:24px}h1{font-size:20px;margin:0 0 10px}code{background:#eceef2;padding:2px 6px;border-radius:5px;font-size:13.5px}p{margin:8px 0}.err{color:#c62828}</style></head>
<body><main><h1>Open the sign-in link</h1>
${bad ? '<p class="err">This sign-in link has expired or was already used.</p>' : ''}
<p>When you run <code>./claude-box</code>, it prints a one-time link to this page. Open it in this browser to sign in, then pick a login and password.</p>
<p>Need a fresh link? Run <code>./claude-box --login</code> on the computer where the box runs.</p></main></body></html>`;
function json(res, code, obj) {
  try { res.writeHead(code, { 'content-type': 'application/json' }); res.end(typeof obj === 'string' ? obj : JSON.stringify(obj)); } catch (_) {}
}

// Voice alerts spoken by the browser (speechSynthesis), instead of a helper on the host.
// A session drops phrases into SAY_DIR (Monitoring/notify.sh: "<unix-ns>-<pid>.txt").
// GET /say?on=1 hands out the queued phrases oldest first and deletes them, so only one
// open tab speaks each, and refreshes SAY_DIR/.heartbeat ("a browser is listening"),
// which notify.sh checks. Without on=1 (voice off in that tab) nothing is consumed.
const SAY_DIR = process.env.WEB_SAY_DIR || '/workspace/Monitoring/alerts';
const SAY_MAX_AGE = 15 * 60;   // older phrases (laptop asleep, no tab open) are dropped unspoken
function takeSay() {
  const p = require('path');
  let names;
  try { names = fs.readdirSync(SAY_DIR).filter((n) => /^\d+-\d+\.txt$/.test(n)).sort(); }
  catch (_) { return []; }
  try { fs.writeFileSync(p.join(SAY_DIR, '.heartbeat'), String(Math.floor(Date.now() / 1000))); } catch (_) {}
  const now = Date.now() / 1000, out = [];
  for (const n of names.slice(0, 20)) {
    const f = p.join(SAY_DIR, n);
    let text = '';
    try { text = fs.readFileSync(f, 'utf8'); fs.unlinkSync(f); } catch (_) { continue; }
    const at = Number(n.split('-')[0]) / 1e9;
    text = text.replace(/\s+/g, ' ').trim().slice(0, 300);
    if (text && now - at <= SAY_MAX_AGE) out.push(text);
  }
  return out;
}

// The sidecar is a long-lived proxy: NO single bad request must crash the process,
// otherwise ALL WS sessions break at once. Swallow uncaught errors, don't exit.
process.on('uncaughtException', (e) => console.error('uncaught:', (e && e.stack) || e));
process.on('unhandledRejection', (e) => console.error('unhandledRejection:', (e && e.stack) || e));

// decodeURIComponent throws URIError on malformed %-encoding — don't crash because of it.
function safeDecode(s) { try { return decodeURIComponent(s); } catch (_) { return s; } }

// basic-auth: the sidecar serves /sessions (session names/paths) and the launcher — when a
// password is set they MUST sit behind the same barrier as the terminal. Login: WEB_TERMINAL_USER.
// Failed logins are rate-limited; cb-session may use the per-start API token (start(opts)).
let auth = webGuard.makeAuth({ user: USER, password: PW, store: authStore, cookie: COOKIE });

// ttyd always runs with its own random login (web-serve.js), so a page that reaches its loopback
// port directly gets nowhere; the sidecar, which has already checked the user, swaps that login in.
let TTYD_AUTH = '';
let claudeLogin = null;         // the in-flight 'claude auth login' process (onboarding model step)
let jiraLogin = null;           // the in-flight 'claude mcp login atlassian' process (onboarding Jira step)
function ttydHeaders(h) {
  const o = Object.assign({}, h);
  if (TTYD_AUTH) o.authorization = 'Basic ' + Buffer.from(TTYD_AUTH).toString('base64');
  return o;
}

function proxy(req, res) {
  const opts = { host: '127.0.0.1', port: TTYD, method: req.method, path: req.url, headers: ttydHeaders(req.headers) };
  const up = http.request(opts, r => {
    if (!res.headersSent) res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  // An upstream error can arrive AFTER headers have already been sent -> a second writeHead
  // would throw ERR_HTTP_HEADERS_SENT. Guard + try so this doesn't crash the process.
  up.on('error', () => { try { if (!res.headersSent) res.writeHead(502); res.end('ttyd down'); } catch (_) {} });
  res.on('error', () => up.destroy());
  req.on('error', () => up.destroy());
  req.pipe(up);
}

// the archive module's helpers, wired on first use (chat and tasks load optionally)
let archiveWired = false;
function archiveReady() {
  if (archiveWired) return;
  archiveWired = true;
  archive.init({ registry, tasks, transcriptPath: (cid, cwd) => (chat && chat.transcriptPath ? chat.transcriptPath(cid, cwd) : null),
    // the chat process, and the console's tmux session if this session runs there
    stop: (tok) => Promise.resolve(chat && chat.stopByToken(tok)).catch(() => {}).then(() => browser.closeWindows(tok)).catch(() => {}).then(() => {
      let name = null; try { name = registry.owns(tok); } catch (_) {}
      if (name) return new Promise((r) => require('child_process').execFile('tmux', ['kill-session', '-t', '=' + name], () => r()));
    }) });
}

const handler = (req, res) => {
  try {
    const denied = guard(req);
    if (denied) { res.writeHead(403, { 'content-type': 'text/plain' }); res.end('forbidden: ' + denied); return; }
    // nothing served here may be framed by another site (the proxied terminal included)
    res.setHeader('x-frame-options', 'SAMEORIGIN');
    res.setHeader('content-security-policy', "frame-ancestors 'self'");
    // the instances switcher's Check (another box's page) probes this endpoint cross-origin with
    // Basic credentials; a preflight never carries credentials, so it must pass before the auth check
    if (req.method === 'OPTIONS' && String(req.url || '').split('?')[0] === '/auth/state') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS',
        'access-control-allow-headers': 'authorization', 'access-control-max-age': '86400' });
      res.end(); return;
    }
    const a = auth(req);
    if (!a.ok) {
      // the instances switcher's Check reads the verdict (200 vs 401) from another box's page:
      // without ACAO the browser turns the 401 into an opaque CORS failure ("unreachable")
      if (String(req.url || '').split('?')[0] === '/auth/state') res.setHeader('access-control-allow-origin', '*');
      if (a.status === 429) {
        res.writeHead(429, { 'retry-after': String(a.retry), 'content-type': 'text/plain' });
        res.end('too many failed logins, try again in ' + Math.ceil(a.retry / 60) + ' min'); return;
      }
      if (a.setup) {          // no login set up yet: only the link from ./claude-box gets in
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(SIGNIN_PAGE(a.badKey)); return;
      }
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="claude-box"' });
      res.end('auth required'); return;
    }
    if (a.login) {            // the one-time key: this browser gets a session, the key leaves the URL
      const secure = !!(req.socket && req.socket.encrypted);
      res.writeHead(302, { 'set-cookie': webAuth.sessionCookie(COOKIE, authStore.newSession(), secure), location: '/', 'cache-control': 'no-store' });
      res.end(); return;
    }
    const path = req.url.split('?')[0];
    if (path === '/browser/status') { browser.status().then((st) => json(res, 200, st)); return; }
    if (path === '/browser/open' && req.method === 'POST') {             // a link from the context strip or the chat
      if (!browser.enabled()) { json(res, 404, { error: 'The browser is off' }); return; }
      readJson(req, 8192, (o) => { browser.openUrl(o && o.url, o && o.id).then((r) => json(res, 200, r), (e) => json(res, 400, { error: e.message })); });
      return;
    }
    if (path === '/context') {                                             // the session's PRs, Slack threads, Jira issues
      const id = new URL(req.url, 'http://x').searchParams.get('id') || '';
      const r = registry.get(id);
      const file = r && r.claudeSessionId && chat && chat.transcriptPath ? chat.transcriptPath(r.claudeSessionId, r.cwd) : null;
      let items = [];
      // a new chat has no token yet, only its folder: that is enough for a task folder's issue and PRs
      let cwd = (r && r.cwd) || require('path').resolve('/', new URL(req.url, 'http://x').searchParams.get('cwd') || '/');
      if (!/^\/workspace(\/|$)/.test(cwd)) cwd = '';
      try { items = context.forSession(file, cwd); } catch (e) { console.error('context:', e.message); }
      json(res, 200, { items });
      return;
    }
    if (path === '/pr/view' || path === '/pr/view/files') {   // the PR tab (web-prs.js)
      if (!prs) { json(res, 503, { enabled: false, error: 'prs module not loaded' }); return; }
      prs.route(path, req, res); return;
    }
    if (path === '/brief' || path === '/brief/act' || path === '/brief/refresh' || path === '/brief/runs' || path.startsWith('/brief/runs/')) {   // the session brief (web-brief.js)
      if (!brief) { json(res, 503, { enabled: false, error: 'brief module not loaded' }); return; }
      if (path === '/brief/runs') { json(res, 200, brief.runs(new URL(req.url, 'http://x').searchParams.get('id') || '')); return; }
      if (path.startsWith('/brief/runs/')) {                         // /brief/runs/<token>/<run id>
        const [tok, id] = path.slice('/brief/runs/'.length).split('/').map((x) => decodeURIComponent(x || ''));
        const r = brief.run(tok, id); if (!r) { json(res, 404, { ok: false }); return; }
        json(res, 200, r); return;
      }
      if (path === '/brief') {
        const q = new URL(req.url, 'http://x').searchParams;
        const id = q.get('id') || '';
        const r = id ? registry.get(id) : null;
        const cwd = q.get('cwd') || '';
        json(res, 200, brief.get(id, { refresh: q.get('refresh') === '1', row: r || null, cwd: (r && r.cwd) || cwd }));
        return;
      }
      if (req.method !== 'POST') { json(res, 405, { ok: false }); return; }
      if (path === '/brief/refresh') {
        readJson(req, 4096, (o) => { Promise.resolve().then(() => brief.refresh(o || {}))
          .then((r) => json(res, 200, Object.assign({ ok: true }, r)), (e) => json(res, 400, { ok: false, error: String(e.message || e) })); });
        return;
      }
      readJson(req, 64 << 10, (o) => {
        Promise.resolve().then(() => brief.act(o || {}))
          .then((r) => json(res, 200, Object.assign({ ok: true }, r)), (e) => json(res, 400, { ok: false, error: String(e.message || e) }));
      });
      return;
    }
    if (path === '/browser/actions') {                                // "Start task in claude-box" clicks in Slack (long poll)
      if (!browser.enabled()) { json(res, 404, { error: 'The browser is off' }); return; }
      const wait = Math.max(0, Math.min(30, parseInt(new URL(req.url, 'http://x').searchParams.get('wait') || '0', 10) || 0));
      browser.takeActions(wait).then((a) => json(res, 200, { actions: a }));
      return;
    }
    if (path === '/browser/focus' && req.method === 'POST') {           // the Browser tab shows this session's window, or the shared one
      if (!browser.enabled()) { json(res, 404, { error: 'The browser is off' }); return; }
      readJson(req, 1024, (o) => { browser.focus(o && o.id).then((r) => json(res, 200, r), (e) => json(res, 400, { error: e.message })); });
      return;
    }
    if (path === '/browser/clipboard') {                                // Cmd+C / Cmd+V in the Browser tab
      if (!browser.enabled()) { json(res, 404, { error: 'The browser is off' }); return; }
      if (req.method !== 'POST') { browser.clipboardGet().then((r) => json(res, 200, r), (e) => json(res, 409, { error: e.message })); return; }
      readJson(req, 2 << 20, (o) => { browser.clipboardPaste(o && o.text).then((r) => json(res, 200, r), (e) => json(res, 409, { error: e.message })); });
      return;
    }
    if (path === '/browser/size' && req.method === 'POST') {          // the Browser tab's size: the screen follows it
      if (!browser.enabled()) { json(res, 404, { error: 'The browser is off' }); return; }
      readJson(req, 1024, (o) => { browser.resize(o && o.w, o && o.h).then((v) => json(res, 200, v), (e) => json(res, 500, { error: e.message })); });
      return;
    }
    if (path === '/browser' || path.startsWith('/browser/')) {
      if (!browser.enabled()) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('The browser is off: start claude-box with --browser'); return; }
      if (path === '/browser') { res.writeHead(302, { location: '/browser/' }); res.end(); return; }
      browser.serve(req, res, path.slice('/browser'.length)); return;
    }
    if (path.startsWith('/artifact/f/')) { artifact.serve(req, res, req.url.split('?')[0].slice('/artifact/f'.length)); return; }
    if (path === '/artifact/stat') {
      const q = new URL(req.url, 'http://x').searchParams.get('p') || '';
      const r = artifact.stat(q); json(res, r.error || 200, r); return;
    }
    if (path === '/codetheme' && req.method === 'POST') {       // VS Code follows the launcher's theme
      if (!code.enabled()) { json(res, 404, { error: 'VS Code is off' }); return; }
      readJson(req, 1024, (o) => { try { json(res, 200, { ok: code.setTheme(o && o.theme) }); } catch (e) { json(res, 400, { error: e.message }); } });
      return;
    }
    if (path === '/code' || path.startsWith('/code/')) {
      if (!code.enabled()) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('VS Code is off: start claude-box with --vscode'); return; }
      code.proxy(req, res); return;
    }
    // model provider + integrations: written into ~/.claude/settings.json / ~/.claude.json, which
    // every fresh claude process reads — so changes apply to new messages without a restart.
    const homeDir = process.env.HOME || '/home/node';
    const claudeJsonFile = require('path').join(homeDir, '.claude.json');
    const defMcpFile = require('path').join(process.env.CLAUDE_DEFAULTS || '/opt/claude-defaults', 'mcp.json');
    const readJ = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return d; } };
    const writeJ = (f, o) => { const t = f + '.' + process.pid + '.tmp'; fs.writeFileSync(t, JSON.stringify(o, null, 2)); fs.renameSync(t, f); };
    // model providers (web-models.js): several can be connected; each chat picks its own model
    const claudeAuth = () => !!process.env.CLAUDE_CODE_OAUTH_TOKEN || fs.existsSync(require('path').join(homeDir, '.claude', '.credentials.json'));
    if (path === '/models') {
      if (!models) { json(res, 503, { error: 'models module not loaded' }); return; }
      if (req.method !== 'POST') { json(res, 200, models.list(claudeAuth())); return; }
      readJson(req, 8192, (o) => {
        try {
          o = o || {};
          if (o.act === 'key') models.setKey(String(o.provider || ''), o.key, { base: o.base, model: o.model });
          else if (o.act === 'remove') models.removeKey(String(o.provider || ''));
          else if (o.act === 'default') models.setDefault(String(o.ref || ''));
          else throw new Error('bad act');
          json(res, 200, Object.assign({ ok: true }, models.list(claudeAuth())));
        } catch (e) { json(res, 400, { error: String(e.message || e) }); }
      });
      return;
    }
    // the setup wizard's model step: which provider is the default, and set one (key + default)
    if (path === '/model' && req.method === 'GET') {
      if (!models) { json(res, 503, { error: 'models module not loaded' }); return; }
      const l = models.list(claudeAuth()), prov = l.default.split('/')[0];
      const p = l.providers.find((x) => x.id === prov) || {};
      json(res, 200, { provider: prov, hasKey: !!p.keyHint, claudeAuth: claudeAuth(), default: l.default });
      return;
    }
    if (path === '/model' && req.method === 'POST') {
      readJson(req, 8192, (o) => {
        try {
          if (!models) throw new Error('models module not loaded');
          const prov = String((o && o.provider) || '');
          if (!models.PROVIDERS[prov]) throw new Error('provider required');
          if (prov !== 'claude' && o.key) models.setKey(prov, o.key, { base: o.baseUrl, model: o.model });
          const first = models.list(claudeAuth()).providers.find((x) => x.id === prov);
          if (!first || !first.models.length) throw new Error('API key required');
          models.setDefault(prov + '/' + first.models[0].id);
          json(res, 200, { ok: true, note: 'applies to new sessions' });
        } catch (e) { json(res, 400, { error: String(e.message || e) }); }
      });
      return;
    }
    if (path === '/integrations') {
      if (req.method !== 'POST') { json(res, 200, (readJ(claudeJsonFile, {}).mcpServers) || {}); return; }
      readJson(req, 8192, (o) => {
        try {
          if (!o || typeof o.atlassian !== 'boolean') throw new Error('atlassian boolean required');
          const cfg = readJ(claudeJsonFile, {});
          cfg.mcpServers = cfg.mcpServers || {};
          if (o.atlassian) {
            const def = readJ(defMcpFile, {});
            if (def.mcpServers && def.mcpServers.atlassian) cfg.mcpServers.atlassian = def.mcpServers.atlassian;
          } else delete cfg.mcpServers.atlassian;
          writeJ(claudeJsonFile, cfg);
          writeJ(require('path').join(homeDir, '.claude', 'web-integrations.json'), { atlassian: o.atlassian });
          if (panel && panel.jiraCheck) panel.jiraCheck(true);     // Jira on/off in the launcher follows
          json(res, 200, { ok: true, atlassian: o.atlassian });
        } catch (e) { json(res, 400, { error: String(e.message || e) }); }
      });
      return;
    }
    if (path === '/grafana' && req.method === 'GET') {
      // Settings > Grafana: the box's Grafanas (GRAFANA_URL, GRAFANA_INSTANCES) with a live check;
      // labels, servers and URLs only, never a token
      require('./grafana-instances.js').status(process.env)
        .then((o) => json(res, 200, o), (e) => json(res, 500, { error: String(e.message || e) }));
      return;
    }
    if (path === '/sentry' && req.method === 'GET') {
      // Settings > Sentry: the box's Sentry orgs/accounts (SENTRY_INSTANCES) with a live check;
      // labels, servers and URLs only, never a token
      require('./sentry-instances.js').status(process.env)
        .then((o) => json(res, 200, o), (e) => json(res, 500, { error: String(e.message || e) }));
      return;
    }
    if (path === '/jira-auth') {
      // Drive `claude mcp login atlassian` for the onboarding step: start → {url}; paste the
      // redirected URL back in → the login completes; status → is the server connected now.
      // The login command requires a TTY, so we use the `script` command to provide a pseudo-terminal.
      const { spawn } = require('child_process');
      const { execFile } = require('child_process');
      readJson(req, 16384, (o) => {
        const act = o && o.act;
        if (req.method === 'POST' && act === 'start') {
          if (jiraLogin && jiraLogin.child) { json(res, 200, { url: jiraLogin.url || '' }); return; }
          // the login needs a TTY and `script` gives it one; the output still comes on script's stdout. The typescript file goes to
          // /dev/null: util-linux takes "-" as a file NAME, which wrote the whole sign-in (with the
          // pasted redirect URL) into a file "-" in the server's folder, /workspace.
          const child = spawn('script', ['-q', '-c', 'claude mcp login atlassian', '/dev/null'], {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: Object.assign({}, process.env, { TERM: 'xterm-256color' })
          });
          jiraLogin = { child, url: '', buf: '' };
          const collect = (d) => {
            jiraLogin.buf += String(d);
            if (!jiraLogin.url) {
              const m = /https?:\/\/\S+/.exec(jiraLogin.buf);
              if (m) jiraLogin.url = m[0];
            }
          };
          child.stdout.on('data', collect);
          child.stderr.on('data', collect);
          child.on('exit', () => { if (jiraLogin) jiraLogin.child = null; });
          const give = () => { if (jiraLogin) json(res, 200, { url: jiraLogin.url }); };
          setTimeout(give, 1500);           // give the URL a moment to appear in the output
          setTimeout(() => { if (jiraLogin && jiraLogin.child) { try { jiraLogin.child.kill(); } catch (_) {} } }, 10 * 60000);
          return;
        }
        if (req.method === 'POST' && act === 'paste') {
          const u = String(o.url || '').trim();
          if (jiraLogin && jiraLogin.child && u) { jiraLogin.child.stdin.write(u + '\n'); json(res, 200, { ok: true }); }
          else json(res, 400, { error: 'no login in progress' });
          return;
        }
        if (req.method === 'GET') {
          // a fresh check (Settings and the wizard ask right after a sign-in); it also updates the
          // cached answer the launcher uses to show or hide Jira (web-panel.js jiraOn)
          if (panel && panel.jiraCheck) panel.jiraCheck(true).then((on) => json(res, 200, { connected: !!on }));
          else execFile('claude', ['mcp', 'list'], { encoding: 'utf8', timeout: 60000, maxBuffer: 1 << 20 }, (e, out) => {
            json(res, 200, { connected: /atlassian: \S+ .*Connected/.test(String(out)) });
          });
          return;
        }
        json(res, 400, { error: 'bad act' });
      });
      return;
    }
    if (path === '/claude-auth') {
      // Sign Claude in from the UI with `claude auth login` (claude.ai subscription): start -> {url};
      // the user signs in at claude.ai, which shows a code; paste -> the code goes to the process'
      // stdin; GET -> `claude auth status`. Credentials land in ~/.claude, like a /login in a terminal.
      const { spawn, execFile } = require('child_process');
      readJson(req, 16384, (o) => {
        const act = o && o.act;
        if (req.method === 'POST' && act === 'start') {
          if (claudeLogin && claudeLogin.child && claudeLogin.url) { json(res, 200, { url: claudeLogin.url }); return; }
          let child;
          try {
            child = spawn('claude', ['auth', 'login', '--claudeai'], { stdio: ['pipe', 'pipe', 'pipe'],
              env: Object.assign({}, process.env, { BROWSER: 'true', NO_COLOR: '1' }) });
          } catch (e) { json(res, 500, { error: 'claude could not start: ' + e.message }); return; }
          const L = claudeLogin = { child, url: '', buf: '', exit: null };
          const collect = (d) => {
            L.buf = (L.buf + String(d)).slice(-8192);
            if (!L.url) { const m = /https:\/\/\S+/.exec(L.buf); if (m) L.url = m[0]; }
          };
          child.stdout.on('data', collect); child.stderr.on('data', collect);
          child.on('error', (e) => { L.child = null; L.exit = -1; L.buf += '\n' + e.message; });
          child.on('exit', (code) => { L.child = null; L.exit = code; });
          setTimeout(() => { if (L.child) { try { L.child.kill(); } catch (_) {} } }, 10 * 60000);
          const t0 = Date.now();
          (function wait() {
            if (L.url || L.exit !== null || Date.now() - t0 > 8000) json(res, 200, L.url ? { url: L.url } : { error: 'No sign-in link from claude. Try again.' });
            else setTimeout(wait, 200);
          })();
          return;
        }
        if (req.method === 'POST' && act === 'paste') {
          const code = String(o.code || '').trim();
          if (!code || /[\r\n]/.test(code) || code.length > 4096) { json(res, 400, { error: 'Paste the code from claude.ai.' }); return; }
          if (!claudeLogin || !claudeLogin.child) { json(res, 400, { error: 'The sign-in expired. Start again.' }); return; }
          claudeLogin.child.stdin.write(code + '\n');
          json(res, 200, { ok: true });
          return;
        }
        if (req.method === 'POST' && act === 'cancel') {
          if (claudeLogin && claudeLogin.child) { try { claudeLogin.child.kill(); } catch (_) {} }
          claudeLogin = null; json(res, 200, { ok: true });
          return;
        }
        if (req.method === 'GET') {
          execFile('claude', ['auth', 'status', '--json'], { encoding: 'utf8', timeout: 20000, maxBuffer: 1 << 20 }, (e, out) => {
            let st = {}; try { st = JSON.parse(String(out || '{}')); } catch (_) {}
            const L = claudeLogin;
            const failed = L && L.exit !== null && L.exit !== 0;
            json(res, 200, {
              loggedIn: !!st.loggedIn, method: st.authMethod || '', email: st.email || '', org: st.orgName || '',
              envToken: !!process.env.CLAUDE_CODE_OAUTH_TOKEN,
              pending: !!(L && L.child),
              error: failed ? (L.buf.split('\n').map((l) => l.replace(/^.*Paste code here[^>]*>\s*/, '').trim()).filter(Boolean).pop() || 'Sign-in failed.').slice(0, 300) : '',
            });
          });
          return;
        }
        json(res, 400, { error: 'bad act' });
      });
      return;
    }
    if (path === '/cert') {          // the self-signed cert, for importing into client devices
      try {
        const buf = fs.readFileSync(process.env.WEB_TLS_CERT || '/nonexistent');
        res.writeHead(200, { 'content-type': 'application/x-x509-ca-cert', 'content-disposition': 'attachment; filename="claude-box.crt"' });
        res.end(buf);
      } catch (_) { res.writeHead(404); res.end('no certificate'); }
      return;
    }
    if (path === '/auth/state') {
      res.setHeader('access-control-allow-origin', '*');
      json(res, 200, { configured: authStore.configured(), fromEnv: authStore.fromEnv(), user: authStore.configured() ? authStore.user() : '' });
      return;
    }
    if (path === '/auth/password' && req.method === 'POST') {
      readJson(req, 4096, (o) => {
        o = o || {};
        // changing an existing login needs the current password; the first one is set by whoever
        // got in with the key link
        if (authStore.configured() && !authStore.checkPassword(authStore.user(), String(o.current || ''))) {
          json(res, 403, { ok: false, error: 'The current password is wrong.' }); return;
        }
        const err = authStore.setPassword(String(o.user || '').trim(), String(o.password || ''));
        if (err) { json(res, 400, { ok: false, error: err }); return; }
        // this browser stays signed in (it may have come in with the password, not a cookie)
        const keep = a.session || authStore.newSession();
        if (o.signOutOthers) authStore.dropSessions(keep);
        const h = { 'content-type': 'application/json' };
        if (!a.session) h['set-cookie'] = webAuth.sessionCookie(COOKIE, keep, !!(req.socket && req.socket.encrypted));
        res.writeHead(200, h); res.end(JSON.stringify({ ok: true, user: authStore.user() }));
      });
      return;
    }
    if (path === '/git/repos') {
      const force = /(?:^|&)fresh=1/.test(req.url.split('?')[1] || '');
      webGit.repos(force).then((r) => json(res, 200, r), (e) => json(res, 502, { error: String(e.message || e) })); return;
    }
    if (path === '/git/status') { webGit.status().then((s) => json(res, 200, s), (e) => json(res, 500, { error: String(e.message || e) })); return; }
    if (path === '/ssh/status') { sshAgent.status().then((s) => json(res, 200, s), (e) => json(res, 500, { error: e.message })); return; }
    if (path === '/ssh/unlock' && req.method === 'POST') {
      readJson(req, 4096, (o) => { sshAgent.unlock(o).then((s) => json(res, 200, s), (e) => json(res, 400, { error: e.message })); });
      return;
    }
    if (path.startsWith('/git/') && req.method === 'POST') {
      if (path === '/git/login') { json(res, 200, webGit.start()); return; }
      if (path === '/git/login/cancel') { json(res, 200, webGit.cancel()); return; }
      if (path === '/git/logout') { webGit.logout().then((r) => json(res, r.ok ? 200 : 400, r)); return; }
      if (path === '/git/identity') {
        readJson(req, 4096, (o) => { webGit.setIdentity(o).then((r) => json(res, 200, r), (e) => json(res, 400, { error: e.message })); });
        return;
      }
    }
    if (path === '/sessions') {
      const t0 = Date.now();
      let rows; try { rows = registry.list(); } catch (_) { json(res, 500, '[]'); return; }
      const t1 = Date.now();
      rows = chat ? chat.decorate(rows) : rows;
      const t2 = Date.now();
      if (t2 - t0 > 500) console.error(`[sessions] slow: registry ${t1 - t0}ms, decorate ${t2 - t1}ms, ${rows.length} rows at ${new Date().toISOString()}`);
      json(res, 200, rows);
      return;
    }
    if (path === '/chat/info') {
      if (!chat) { json(res, 200, { enabled: false, error: 'chat module not loaded' }); return; }
      chat.info().then((i) => json(res, 200, Object.assign({}, i, { code: code.enabled(), browser: browser.enabled() })), () => json(res, 200, { enabled: false, code: code.enabled(), browser: browser.enabled() }));
      return;
    }
    if (path === '/dirs') { json(res, 200, chat ? chat.dirs() : []); return; }
    if (path === '/rename' && req.method === 'POST') {
      // rename a session (custom-title in its transcript, same as Claude Code's /rename)
      const m = /(?:^|&)id=([^&]*)/.exec(req.url.split('?')[1] || '');
      let body = '';
      req.on('data', (d) => { body += d; if (body.length > 4096) req.destroy(); });
      req.on('end', () => {
        let title = ''; try { title = JSON.parse(body).title; } catch (_) {}
        if (!chat || !m) { json(res, 400, { ok: false }); return; }
        chat.rename(safeDecode(m[1]), title).then((t) => json(res, 200, { ok: true, title: t }),
          (e) => json(res, 400, { ok: false, error: String(e.message || e) }));
      });
      return;
    }
    if (path === '/workspace' || path.startsWith('/workspace/')) {
      if (!workspace) { json(res, 503, { error: 'workspace manager not loaded' }); return; }
      const qs = new URLSearchParams(req.url.split('?')[1] || '');
      const op = path.slice('/workspace/'.length);
      const fail = (e) => json(res, e && e.code === 409 ? 409 : 400, { ok: false, error: String((e && e.message) || e) });
      try {
        if (req.method !== 'POST') {
          if (op === 'ls') { json(res, 200, workspace.ls(qs.get('p') || '', qs.get('hidden') === '1')); return; }
          if (op === 'sizes') { workspace.sizes(qs.get('p') || '').then((s) => json(res, 200, s), fail); return; }
          if (op === 'file') { workspace.serveFile(res, qs.get('p') || '', qs.get('dl') === '1'); return; }
          if (op === 'image') { workspace.serveImage(res, qs.get('p') || ''); return; }
          if (op === 'text') { json(res, 200, workspace.readText(qs.get('p') || '')); return; }
          json(res, 200, workspace.list()); return;
        }
        if (op === 'save') {        // raw body = the whole text; ?p=<rel>&mtime=<as loaded>&force=1
          workspace.saveText(req, qs.get('p') || '', qs.get('mtime'), qs.get('force') === '1')
            .then((r) => json(res, 200, Object.assign({ ok: true }, r)), fail);
          return;
        }
        if (op === 'upload') {      // raw body = the file; ?dir=<rel>&name=<name or sub/path>&overwrite=1
          workspace.upload(req, qs.get('dir') || '', qs.get('name') || '', qs.get('overwrite') === '1')
            .then((r) => json(res, 200, Object.assign({ ok: true }, r)), fail);
          return;
        }
      } catch (e) { fail(e); return; }
      readJson(req, 256 << 10, (o) => {
        try {
          if (!o) throw new Error('bad request');
          const r = op === 'mkdir' ? workspace.mkdir(o.name, o.dir)
            : op === 'rename' ? workspace.rename(o.path || o.from, o.to)
            : op === 'clone' ? workspace.clone(o.url, o.name, o.dir)
            : op === 'copy' ? workspace.copy(o.items, o.dest)
            : op === 'move' ? workspace.move(o.items, o.dest)
            : op === 'trash' ? workspace.trash(o.items)
            : null;
          if (!r) { json(res, 404, { error: 'unknown op' }); return; }
          json(res, 200, Object.assign({ ok: true }, r));
        } catch (e) { fail(e); }
      });
      return;
    }
    if (path === '/tasks' || path.startsWith('/tasks/')) {
      if (!tasks) { json(res, 503, { error: 'tasks module not loaded' }); return; }
      const ok = (p) => p.then((r) => json(res, 200, Object.assign({ ok: true }, r)),
        (e) => json(res, 400, { ok: false, error: String(e.message || e) }));
      if (req.method !== 'POST') { ok(tasks.list()); return; }
      readJson(req, 64 << 10, (o) => {
        if (!o) { json(res, 400, { ok: false, error: 'bad request' }); return; }
        const op = path.slice('/tasks/'.length);
        const run = {
          open: () => tasks.open(o),
          archive: () => tasks.archive(o.slug, !!o.force),
          reopen: () => tasks.reopen(o.slug),
          refresh: () => tasks.refresh(o.slug),
          forget: () => tasks.forget(o.slug),
          'add-repos': () => tasks.addRepos(o.slug, o.repos),
          'repo-add': () => tasks.addRepo(o),
        }[op];
        if (!run) { json(res, 404, { ok: false, error: 'unknown op' }); return; }
        ok(Promise.resolve().then(run));
      });
      return;
    }
    if (path === '/chat/api/new' || path === '/chat/api/status') {
      // headless sessions for agents (scripts/cb-session.js); see web-chat.js apiNew/apiStatus
      if (!chat) { json(res, 503, { ok: false, error: 'chat module not loaded' }); return; }
      const ok = (p) => p.then((r) => json(res, 200, Object.assign({ ok: true }, r)),
        (e) => json(res, 400, { ok: false, error: String(e.message || e) }));
      if (path === '/chat/api/status') {
        const m = /(?:^|&)token=([^&]*)/.exec(req.url.split('?')[1] || '');
        ok(m ? chat.apiStatus(safeDecode(m[1])) : Promise.reject(new Error('token is required'))); return;
      }
      if (req.method !== 'POST') { json(res, 405, { ok: false }); return; }
      readJson(req, 256 << 10, (o) => {
        if (!o) { json(res, 400, { ok: false, error: 'bad request' }); return; }
        ok(chat.apiNew(o).then((r) => {
          if (o.category) {        // file the session under a sidebar category (created if missing)
            const c = readCats(), name = String(o.category).slice(0, 80);
            let cat = c.cats.find((x) => x.name === name);
            if (!cat) { cat = { id: 'c' + Date.now().toString(36), name }; c.cats.push(cat); }
            c.map[r.token] = cat.id; writeCats(cleanCats(c));
          }
          return r;
        }));
      });
      return;
    }
    if (path === '/wire' || path.startsWith('/wire/')) {      // recorded model traffic (web-wire.js), off by default
      if (!wire) { json(res, 503, { ok: false }); return; }
      const q = new URL(req.url, 'http://x').searchParams;
      if (path === '/wire/settings' && req.method === 'POST') {
        readJson(req, 1024, (o) => { try { json(res, 200, Object.assign({ ok: true }, wire.setSettings(o || {}))); } catch (e) { json(res, 400, { ok: false, error: e.message }); } });
        return;
      }
      if (path === '/wire') { json(res, 200, { settings: wire.getSettings(), runs: wire.list({ token: q.get('token') || '', cid: q.get('cid') || '' }) }); return; }
      const m = /^\/wire\/([\w-]+)(?:\/(actions|raw))?$/.exec(path);
      if (!m) { json(res, 404, { ok: false }); return; }
      if (m[2] === 'raw') {
        const f = wire.rawPath(m[1]); if (!f) { json(res, 404, { ok: false }); return; }
        res.writeHead(200, { 'content-type': 'application/x-ndjson', 'content-disposition': 'attachment; filename="' + m[1] + '.jsonl"' });
        require('fs').createReadStream(f).pipe(res); return;
      }
      const r = m[2] === 'actions' ? wire.actions(m[1]) : wire.get(m[1], q.get('from'), q.get('n'));
      if (!r) { json(res, 404, { ok: false }); return; }
      json(res, 200, r); return;
    }
    if (path === '/inbox' || path === '/inbox/act' || path === '/inbox/refresh') {
      if (!inbox) { json(res, 503, { enabled: false, error: 'inbox module not loaded' }); return; }
      if (path === '/inbox') { json(res, 200, inbox.get()); return; }
      if (req.method !== 'POST') { json(res, 405, { ok: false }); return; }
      if (path === '/inbox/refresh') { inbox.tick(); json(res, 200, { ok: true }); return; }
      readJson(req, 64 << 10, (o) => {
        Promise.resolve().then(() => inbox.act(o || {}))
          .then((r) => json(res, 200, Object.assign({ ok: true }, r)), (e) => json(res, 400, { ok: false, error: String(e.message || e) }));
      });
      return;
    }
    if (path === '/panel/settings' && req.method === 'POST') {   // {every: minutes, 0 = only on demand}
      if (!panel) { json(res, 503, { ok: false }); return; }
      readJson(req, 1024, (o) => {
        try { json(res, 200, Object.assign({ ok: true }, panel.setEvery(o && o.every))); }
        catch (e) { json(res, 400, { ok: false, error: String(e.message || e) }); }
      });
      return;
    }
    if (path === '/panel/hide' && req.method === 'POST') {     // {key, sig, title} | {key, unhide:true} | {all:true}
      if (!panel) { json(res, 503, { ok: false }); return; }
      readJson(req, 16 << 10, (o) => {
        try { json(res, 200, Object.assign({ ok: true }, o && o.all ? panel.unhideAll() : panel.hide(o || {}))); }
        catch (e) { json(res, 400, { ok: false, error: String(e.message || e) }); }
      });
      return;
    }
    if (path === '/panel/jira/recent') {      // the New task dialog's instant list (refreshed in the background)
      if (!panel) { json(res, 503, { error: 'panel disabled' }); return; }
      json(res, 200, panel.jiraRecent()); return;
    }
    if (path === '/panel/jira') {             // the New task dialog: find any Jira issue (read-only run)
      if (!panel) { json(res, 503, { error: 'panel disabled' }); return; }
      const q = new URLSearchParams(req.url.split('?')[1] || '').get('q') || '';
      panel.jiraSearch(q).then((r) => json(res, 200, r), (e) => json(res, 502, { error: String(e.message || e) })); return;
    }
    if (path === '/panel/runs' || path.startsWith('/panel/runs/')) {  // the Today agent's run log
      if (!panel) { json(res, 503, { error: 'panel module not loaded' }); return; }
      if (path === '/panel/runs') { json(res, 200, panel.runs()); return; }
      const r = panel.run(decodeURIComponent(path.slice('/panel/runs/'.length)));
      if (r) json(res, 200, r); else json(res, 404, { error: 'no such run' });
      return;
    }
    if (path === '/panel' || path === '/panel/refresh') {
      if (!panel) { json(res, 503, { enabled: false, error: 'panel module not loaded' }); return; }
      const w = /(?:^|&)what=(github|agent)(?:&|$)/.exec(req.url.split('?')[1] || '');
      if (path === '/panel/refresh' && req.method !== 'POST') { json(res, 405, { error: 'POST only' }); return; }
      const p = path === '/panel' ? panel.get() : panel.refresh(w ? w[1] : 'all');
      p.then((o) => json(res, 200, o), (e) => json(res, 500, { error: String(e.message || e) }));
      return;
    }
    if (path === '/categories') {
      if (req.method !== 'POST') { json(res, 200, readCats()); return; }
      let body = '', big = false;
      req.on('data', (d) => { body += d; if (body.length > 512 << 10) { big = true; req.destroy(); } });
      req.on('end', () => {
        if (big) return;
        try { const o = cleanCats(JSON.parse(body)); writeCats(o); json(res, 200, o); }
        catch (e) { json(res, 400, { error: String(e.message || e) }); }
      });
      return;
    }
    if (path === '/') {
      fs.readFile(LAUNCHER, (e, buf) => {
        try {
          if (e) { res.writeHead(500); res.end('no launcher'); return; }
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'referrer-policy': 'no-referrer' });
          // no login yet: mark the page so the setup wizard is up from the first paint, instead of
          // the app showing for a moment and then being covered by it
          res.end(authStore.configured() ? buf : Buffer.from(String(buf).replace('<html lang="en">', '<html lang="en" data-setup="1">')));
        } catch (_) {}
      });
      return;
    }
    if (path === '/say') {
      if (!/[?&]on=1(?:&|$)/.test(req.url)) { json(res, 200, { say: [] }); return; }
      // during a calendar meeting the phrases are dropped (they would go into the call's mic),
      // but the queue is still drained and the heartbeat refreshed, so notify.sh sees a listener
      let meeting = null; try { meeting = panel && panel.inMeeting ? panel.inMeeting() : null; } catch (_) {}
      const say = takeSay();
      json(res, 200, meeting ? { say: [], muted: 'meeting', until: meeting.end, dropped: say.length } : { say });
      return;
    }
    if (path === '/metrics') {
      const m = /[?&]id=([^&]*)/.exec(req.url);
      metrics(m ? safeDecode(m[1]) : '').then((o) => json(res, 200, o), () => json(res, 500, '{}'));
      return;
    }
    if (path === '/preview') {
      const q = req.url.split('?')[1] || '';
      const m = /(?:^|&)id=([^&]*)/.exec(q);
      if (!m) { try { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{}'); } catch (_) {} return; }
      preview(safeDecode(m[1]), /(?:^|&)full=1(?:&|$)/.test(q))
        .then((o) => json(res, 200, o), () => json(res, 500, '{}'));
      return;
    }
    // archive / restore / remove a session with its folder; the Storage list (web-archive.js)
    if (path === '/sessions/inspect') {                                    // what archive / delete would remove
      archiveReady();
      const id = new URL(req.url, 'http://x').searchParams.get('id') || '';
      archive.inspect(id).then((o) => json(res, 200, { folder: o.folder ? o.folder.dir : '', kind: o.folder ? o.folder.kind : '', size: o.size,
        issues: o.issues, sharedWith: o.sharedWith, archived: !!o.rec.archived }), (e) => json(res, 400, { error: e.message }));
      return;
    }
    if (path === '/sessions/storage') { archiveReady(); archive.storage().then((r) => json(res, 200, r), (e) => json(res, 500, { error: e.message })); return; }
    if (/^\/sessions\/(archive|restore|remove)$/.test(path) && req.method === 'POST') {
      archiveReady();
      readJson(req, 4096, (o) => {
        const op = path.split('/')[2], id = String((o && o.id) || '');
        const p = op === 'restore' ? archive.restore(id) : archive[op](id, !!(o && o.force));
        p.then((r) => json(res, 200, r), (e) => json(res, 400, { error: e.message }));
      });
      return;
    }
    if (path === '/delete' && req.method === 'POST') {
      // remove a session from the dashboard: stop it (kill its tmux / chat process) and move its
      // record to the trash, with its category so a restore puts it back there. POST only,
      // so a stray GET/prefetch can't wipe a session. Behind the authed() barrier.
      const q = req.url.split('?')[1] || '';
      const m = /(?:^|&)id=([^&]*)/.exec(q);
      if (!m) { try { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"ok":false}'); } catch (_) {} return; }
      const tok = safeDecode(m[1]);
      Promise.resolve(chat && chat.stopByToken(tok)).catch(() => {}).then(() => {
        try { registry.remove(tok, { category: readCats().map[tok] || '' }); json(res, 200, '{"ok":true}'); }
        catch (_) { json(res, 500, '{"ok":false}'); }
      });
      return;
    }
    if (path === '/trash') {                     // deleted sessions, most recently deleted first
      let rows; try { rows = registry.trash(); } catch (_) { json(res, 500, '[]'); return; }
      json(res, 200, chat ? chat.decorate(rows) : rows);
      return;
    }
    if ((path === '/trash/restore' || path === '/trash/purge') && req.method === 'POST') {
      const m = /(?:^|&)id=([^&]*)/.exec(req.url.split('?')[1] || '');
      if (!m) { json(res, 400, { ok: false }); return; }
      const tok = safeDecode(m[1]);
      try {
        if (path === '/trash/purge') {          // for good: the folder and the conversation go too (web-archive.js)
          archiveReady();
          archive.remove(tok, true).then((r) => json(res, 200, r), (e) => json(res, 404, { ok: false, error: e.message }));
          return;
        }
        const rec = registry.untrash(tok);
        if (!rec) { json(res, 404, { ok: false, error: 'not in the trash' }); return; }
        const cats = readCats();                 // back into its category, if that still exists
        if (rec.category && cats.cats.some((c) => c.id === rec.category)) {
          cats.map[rec.token] = rec.category; writeCats(cats);
        }
        json(res, 200, { ok: true, token: rec.token });
      } catch (e) { json(res, 500, { ok: false, error: String(e.message || e) }); }
      return;
    }
    if (path === '/search') {
      const q = req.url.split('?')[1] || '';
      const mq = /(?:^|&)q=([^&]*)/.exec(q);
      // a query string encodes a space as '+', which decodeURIComponent leaves untouched
      const query = mq ? safeDecode(mq[1].replace(/\+/g, ' ')) : '';
      if (query.trim().length < 2) {                    // empty/too short -> don't invoke the helper
        try { res.writeHead(200, { 'content-type': 'application/json' }); res.end('[]'); } catch (_) {}
        return;
      }
      const capped = query.slice(0, 200);               // cap on query length
      const ms = /(?:^|&)scope=([^&]*)/.exec(q);
      const scope = (ms && safeDecode(ms[1]) === 'all') ? 'all' : 'prompts';
      search(capped, scope).then((o) => json(res, 200, o), () => json(res, 500, '[]'));
      return;
    }
    // everything else (/term, /token, ttyd static assets) -> ttyd
    proxy(req, res);
  } catch (e) {
    console.error('handler error:', (e && e.stack) || e);
    try { if (!res.headersSent) res.writeHead(500); res.end(); } catch (_) {}
  }
};

// TLS: if web-serve passed a cert+key and they are readable -> https, otherwise http (as before).
// Read at start(), not at load: web-serve.js loads this module before it has made the cert.
function loadTls() {
  if (!process.env.WEB_TLS_CERT || !process.env.WEB_TLS_KEY) return null;
  try { return { cert: fs.readFileSync(process.env.WEB_TLS_CERT), key: fs.readFileSync(process.env.WEB_TLS_KEY) }; }
  catch (e) { console.error('tls read failed, fallback http:', e.message); return null; }
}
// WebSocket upgrade (/ws) -> ttyd. Shared by the http and https servers.
function onUpgrade(req, socket, head) {
  try {
    const denied = guard(req);
    if (denied) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    const a = auth(req);
    if (!a.ok) { socket.end(a.status === 429 ? 'HTTP/1.1 429 Too Many Requests\r\n\r\n' : 'HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }
    if (req.url.split('?')[0] === '/browser/websockify') {
      if (!browser.enabled()) { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return; }
      browser.upgrade(req, socket, head); return;
    }
    if (/^\/code(\/|$)/.test(req.url.split('?')[0])) {
      if (!code.enabled()) { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return; }
      code.upgrade(req, socket, head); return;
    }
    if (req.url.split('?')[0] === '/chat/ws') {
      if (!chat) { socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n'); return; }
      chat.handleUpgrade(req, socket, head); return;
    }
    const up = net.connect(TTYD, '127.0.0.1', () => {
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n` +
        Object.entries(ttydHeaders(req.headers)).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n');
      if (head && head.length) up.write(head);
      socket.pipe(up); up.pipe(socket);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  } catch (_) { try { socket.destroy(); } catch (__) {} }
}

// Two independent listeners on DIFFERENT ports (network_mode: host, no mapping needed):
//   http  on WEB_TERMINAL_PORT — always works; over a LAN IP this is an insecure context,
//          so the browser has NO clipboard or notifications, but the terminal works.
//   https on WEB_TLS_PORT      — secure context: clipboard + notifications (needs a cert).
// No redirect: each port serves the terminal on its own scheme, the user chooses.
// opts.ttydAuth: "user:pass" ttyd was started with; opts.apiToken: the token cb-session sends
function start(opts) {
  opts = opts || {};
  TTYD_AUTH = opts.ttydAuth || '';
  if (opts.apiToken) auth = webGuard.makeAuth({ user: USER, password: PW, store: authStore, cookie: COOKIE, apiToken: opts.apiToken });
  const tls = loadTls();
  if (tasks && tasks.startSync && !opts.noRepoSync) tasks.startSync();     // keep /workspace/repos fresh
  // the built-in browser is up from the start, so Claude's playwright tools find it before anyone opens the tab
  if (browser.enabled()) browser.ensure().then(() => console.error('browser: up'), (e) => console.error('browser:', e.message));
  const servers = [];
  // requestTimeout 0: large uploads to the Workspace file manager may take longer than Node's 5 min default
  const httpServer = http.createServer({ requestTimeout: 0 }, handler);
  httpServer.on('upgrade', onUpgrade);
  httpServer.listen(PORT, IFACE, () => console.error(`sidecar http://${IFACE}:${PORT} -> ttyd ${TTYD}`));
  servers.push(httpServer);
  if (tls) {
    const httpsServer = https.createServer(Object.assign({ requestTimeout: 0 }, tls), handler);
    httpsServer.on('upgrade', onUpgrade);
    httpsServer.listen(TLS_PORT, IFACE, () => console.error(`sidecar https://${IFACE}:${TLS_PORT} -> ttyd ${TTYD}`));
    servers.push(httpsServer);
  }
  return servers;
}

module.exports = { start, handler, onUpgrade };
// Event-loop lag probe: when the loop stalls (a sync scan, GC, a wedged child), every endpoint
// freezes for that long — the "sessions slow for a few seconds" symptom. This makes such stalls
// visible in docker logs with their exact duration instead of being invisible from outside.
let lastBeat = Date.now();
setInterval(() => {
  const now = Date.now(), drift = now - lastBeat - 2000;
  lastBeat = now;
  if (drift > 800) console.error(`[loop] stalled ${drift}ms at ${new Date().toISOString()}`);
}, 2000).unref();
// standalone (tests, debugging): the same options from the environment
if (require.main === module) start({ ttydAuth: process.env.CB_TTYD_AUTH, apiToken: process.env.CB_API_TOKEN });
