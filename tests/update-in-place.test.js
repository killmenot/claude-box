'use strict';
// scripts/update-in-place.sh refuses before it touches anything: off unless UPDATE_IN_PLACE=1,
// no Docker access, no container id of its own, or an id that is not a claude-box web container.
// A docker stub records the calls; every case stops before the script's git fetch.
// Run: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-uip-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const bin = path.join(tmp, 'bin'), calls = path.join(tmp, 'docker.log');
fs.mkdirSync(bin);
const ID = 'ab'.repeat(32), OTHER = 'cd'.repeat(32);
fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
echo "$*" >> "${calls}"
case "$1" in
  info) exit 0 ;;
  inspect) case "$*" in *${ID}*) echo web ;; *) echo "" ;; esac; exit 0 ;;
esac
exit 0
`, { mode: 0o755 });
const mountinfo = (id) => { const f = path.join(tmp, 'mi-' + (id || 'none')); fs.writeFileSync(f,
  `1 2 0:1 / / rw - overlay overlay rw\n` + (id ? `3 2 254:1 /docker/containers/${id}/hostname /etc/hostname rw - ext4 /dev/vda1 rw\n` : '')); return f; };
const run = (env) => {
  try { fs.unlinkSync(calls); } catch (_) {}
  const r = spawnSync('bash', [path.join(__dirname, '..', 'scripts', 'update-in-place.sh'), 'html'],
    { env: Object.assign({ PATH: bin + ':' + process.env.PATH, HOME: tmp }, env), encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr, calls: fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '' };
};

test('off unless UPDATE_IN_PLACE=1: nothing is asked of docker', () => {
  for (const v of [undefined, '', '0', 'yes']) {
    const r = run(v === undefined ? { CB_MOUNTINFO: mountinfo(ID) } : { UPDATE_IN_PLACE: v, CB_MOUNTINFO: mountinfo(ID) });
    assert.strictEqual(r.code, 1, String(v));
    assert.match(r.out, /update-in-place is off for this box/);
    assert.strictEqual(r.calls, '');
  }
});

test('its own container only: found by the id in mountinfo, and it must be a claude-box web one', () => {
  let r = run({ UPDATE_IN_PLACE: '1', CB_MOUNTINFO: mountinfo(null) });
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /cannot find this container's id/);
  r = run({ UPDATE_IN_PLACE: '1', CB_MOUNTINFO: mountinfo(OTHER) });
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /is not a claude-box web container/);
  assert.doesNotMatch(r.calls, /\bps\b/, 'no search among the running containers');
  assert.doesNotMatch(r.calls, /exec|kill/);
});
