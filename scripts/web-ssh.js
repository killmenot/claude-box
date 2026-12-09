'use strict';
// One ssh-agent for the whole box, so a passphrase-protected key (commit signing with
// gpg.format=ssh, or git over ssh) is unlocked once per box start, not once per session.
//   start()            at server start, before anything is spawned: runs ssh-agent on a socket in
//                      /tmp (inside the container: a socket on the host-shared home goes stale on
//                      restart) and puts it in SSH_AUTH_SOCK, which every shell, tmux pane and
//                      Claude session inherits
//   GET  /ssh/status   {agent, key, loaded, needed}: needed = git signs with an ssh key that is not
//                      in the agent yet (the launcher then offers "Unlock signing key")
//   POST /ssh/unlock   {passphrase}: ssh-add the key; the passphrase goes to ssh-add through an
//                      askpass helper through a one-shot FIFO, never to disk, an environment or the log
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');

const HOME = process.env.HOME || '/home/node';
const DIR = process.env.WEB_SSH_DIR || '/tmp/claude-box-ssh';
const SOCK = path.join(DIR, 'agent.sock');
const ASKPASS = path.join(DIR, 'askpass.sh');

function run(cmd, args, opts) {
  return new Promise((res) => execFile(cmd, args, Object.assign({ timeout: 15000 }, opts || {}),
    (e, out, err) => res({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: String(out || ''), err: String(err || '') })));
}

// ssh-add -l: 0 = keys listed, 1 = agent up but empty, 2 = no agent on the socket
function agentAlive() {
  try { execFileSync('ssh-add', ['-l'], { env: Object.assign({}, process.env, { SSH_AUTH_SOCK: SOCK }), stdio: 'ignore', timeout: 5000 }); return true; }
  catch (e) { return e.status === 1; }
}

function start(env) {
  env = env || process.env;
  try {
    fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
    fs.chmodSync(DIR, 0o700);
    if (!agentAlive()) {
      try { fs.unlinkSync(SOCK); } catch (_) {}
      execFileSync('ssh-agent', ['-a', SOCK], { stdio: 'ignore', timeout: 5000 });
    }
    // The helper reads the passphrase from a one-shot FIFO (CB_SSH_FIFO holds only its path), so it
    // is never in an environment that /proc/<pid>/environ shows. ssh-add asks again after a wrong
    // passphrase ("Bad passphrase, try again"): an empty answer makes it give up instead of looping.
    fs.writeFileSync(ASKPASS, '#!/bin/sh\ncase "$1" in *[Bb]ad*) echo; exit 0;; esac\n[ -p "$CB_SSH_FIFO" ] && exec cat -- "$CB_SSH_FIFO"\necho\n', { mode: 0o700 });
    env.SSH_AUTH_SOCK = SOCK;
    return SOCK;
  } catch (e) {
    console.error('ssh-agent:', e.message);
    return '';
  }
}

// the private key git signs with: user.signingkey (a .pub path or the key itself) when
// gpg.format is ssh, else the usual ~/.ssh/id_ed25519
async function signingKey() {
  const fmt = (await run('git', ['config', '--global', 'gpg.format'])).out.trim();
  const sign = (await run('git', ['config', '--global', 'commit.gpgsign'])).out.trim() === 'true';
  let key = '';
  if (fmt === 'ssh') {
    const k = (await run('git', ['config', '--global', 'user.signingkey'])).out.trim().replace(/^~(?=\/)/, HOME);
    if (k && !/^key::|^ssh-/.test(k)) key = k.replace(/\.pub$/, '');
  }
  if (!key) for (const n of ['id_ed25519', 'id_ecdsa', 'id_rsa']) { const p = path.join(HOME, '.ssh', n); if (fs.existsSync(p)) { key = p; break; } }
  return { key: key && fs.existsSync(key) ? key : '', signs: fmt === 'ssh' && sign };
}

const fingerprint = (out) => (/(SHA256:\S+)/.exec(out) || [])[1] || '';

async function status() {
  const env = Object.assign({}, process.env, { SSH_AUTH_SOCK: SOCK });
  const l = await run('ssh-add', ['-l'], { env });
  const loaded = l.code === 0 ? l.out.split('\n').map(fingerprint).filter(Boolean) : [];
  const { key, signs } = await signingKey();
  let fp = '';
  if (key) fp = fingerprint((await run('ssh-keygen', ['-lf', fs.existsSync(key + '.pub') ? key + '.pub' : key])).out);
  const inAgent = !!fp && loaded.includes(fp);
  return { agent: l.code !== 2, key: key ? path.basename(key) : '', loaded: loaded.length, inAgent, needed: !!(signs && key && !inAgent) };
}

async function unlock(o) {
  const pass = String((o && o.passphrase) || '');
  if (pass.length > 1024) throw new Error('passphrase too long');
  if (!agentAlive()) start();
  const { key } = await signingKey();
  if (!key) throw new Error('no ssh key in ~/.ssh');
  // the passphrase goes through a FIFO in the 0700 folder, read once by the askpass helper
  const fifo = path.join(DIR, 'pass-' + crypto.randomBytes(12).toString('hex'));
  execFileSync('mkfifo', ['-m', '600', fifo], { timeout: 5000 });
  const writing = fs.promises.open(fifo, 'w')
    .then((fh) => fh.write(pass + '\n').finally(() => fh.close()))
    .catch(() => {});
  const env = Object.assign({}, process.env, { SSH_AUTH_SOCK: SOCK, SSH_ASKPASS: ASKPASS, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: ':0', CB_SSH_FIFO: fifo });
  let r;
  try { r = await run('ssh-add', [key], { env, timeout: 10000 }); }
  finally {
    // ssh-add gave up before reading: a reader of our own lets the pending open finish, then the
    // FIFO goes away
    try { fs.closeSync(fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)); } catch (_) {}
    await Promise.race([writing, new Promise((res) => setTimeout(res, 1000))]);
    try { fs.unlinkSync(fifo); } catch (_) {}
  }
  if (r.code !== 0) throw new Error(/passphrase/i.test(r.err) || !r.err.trim() ? 'wrong passphrase' : r.err.trim().split('\n').pop());
  return status();
}

module.exports = { start, status, unlock, SOCK };
