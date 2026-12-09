'use strict';
// web-ssh.js: one ssh-agent for the box. A passphrase-protected signing key shows as needed until it
// is unlocked; a wrong passphrase fails cleanly (no askpass loop); the right one loads the key.
// Run: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const has = (c) => { try { execFileSync('sh', ['-c', 'command -v ' + c], { stdio: 'ignore' }); return true; } catch (_) { return false; } };
const skip = !(has('ssh-agent') && has('ssh-add') && has('ssh-keygen') && has('git')) && 'ssh tools missing';

// a short path: a unix socket path has a ~104 byte limit on macOS
const tmp = fs.mkdtempSync('/tmp/cbssh-');
const home = path.join(tmp, 'h');
fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
process.env.HOME = home;
process.env.WEB_SSH_DIR = path.join(tmp, 'a');
delete process.env.GIT_CONFIG_GLOBAL;
const ssh = require('../scripts/web-ssh.js');
const PASS = 'correct horse';
test.after(() => {
  try { execFileSync('pkill', ['-f', 'ssh-agent -a ' + ssh.SOCK], { stdio: 'ignore' }); } catch (_) {}
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('a locked signing key is needed, a wrong passphrase fails, the right one unlocks it', { skip, timeout: 30000 }, async () => {
  const key = path.join(home, '.ssh', 'id_ed25519');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', PASS, '-C', 'test', '-f', key]);
  for (const [k, v] of [['gpg.format', 'ssh'], ['commit.gpgsign', 'true'], ['user.signingkey', key + '.pub']]) {
    execFileSync('git', ['config', '--global', k, v], { env: Object.assign({}, process.env, { HOME: home }) });
  }
  const env = {};
  assert.strictEqual(ssh.start(env), ssh.SOCK);
  assert.strictEqual(env.SSH_AUTH_SOCK, ssh.SOCK);
  let s = await ssh.status();
  assert.deepStrictEqual([s.agent, s.key, s.needed, s.inAgent], [true, 'id_ed25519', true, false]);
  await assert.rejects(() => ssh.unlock({ passphrase: 'nope' }), /wrong passphrase/);
  s = await ssh.unlock({ passphrase: PASS });
  // the one-shot FIFO is gone and the helper holds no passphrase
  assert.deepStrictEqual(fs.readdirSync(process.env.WEB_SSH_DIR).sort(), ['agent.sock', 'askpass.sh']);
  assert.ok(!fs.readFileSync(path.join(process.env.WEB_SSH_DIR, 'askpass.sh'), 'utf8').includes(PASS));
  assert.deepStrictEqual([s.needed, s.inAgent, s.loaded], [false, true, 1]);
  // a second start keeps the running agent and its key
  ssh.start({});
  assert.strictEqual((await ssh.status()).inAgent, true);
});
