'use strict';
// web-brief.js: the session brief for the right panel. gh / git / the model are injected, so
// nothing here needs the network: the gh-shaped data comes from the injected context collector
// (web-context.js does the real calls and has its own tests) and the model is a stand-in SDK.
// Run: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cb-brf-')));
process.env.WEB_BRIEF_DIR = path.join(tmp, 'briefs');
delete process.env.WEB_BRIEF_MODEL;

const ITEMS = [
  { kind: 'pr', key: 'acme/backend#42', url: 'https://github.com/acme/backend/pull/42', number: 42,
    title: 'Move orders write path', state: 'open', ci: 'ok', review: 'changes', comments: 2, own: true },
  { kind: 'pr', key: 'acme/infra#7', url: 'https://github.com/acme/infra/pull/7', number: 7,
    title: 'Deploy config', state: 'open', ci: 'ok', review: 'approved', comments: 0 },
  { kind: 'slack', key: 'acme/C0123/17000000000000', url: 'https://acme.slack.com/archives/C0123/p17000000000000',
    channel: 'C0123', channelName: 'security', from: 'anna' },
  { kind: 'jira', key: 'PROJ-42', url: 'https://acme.atlassian.net/browse/PROJ-42', status: 'In Progress' },
];

// a transcript: the owner's request, tool noise, a /resume answer, a voice note, the last question
const T = path.join(tmp, 'c1.jsonl');
const ln = (o) => JSON.stringify(Object.assign({ timestamp: new Date().toISOString(), uuid: Math.random().toString(36).slice(2) }, o)) + '\n';
const user = (c) => ln({ type: 'user', message: { role: 'user', content: c } });
const agent = (c) => ln({ type: 'assistant', message: { role: 'assistant', content: c } });
fs.writeFileSync(T, ''
  + ln({ type: 'ai-title', aiTitle: 'Orders write path' })
  + user('Move the orders write path to the new service. PROJ-42.')
  + agent([{ type: 'tool_use', id: 'x1', name: 'Bash', input: { command: 'ls' } }])
  + user([{ type: 'tool_result', tool_use_id: 'x1', content: 'SECRET-TOOL-OUTPUT' }])
  + agent([{ type: 'text', text: 'Moved; PR acme/backend#42 is open.' }])
  + user('<command-name>/resume</command-name>\n<command-args></command-args>')
  + agent([{ type: 'text', text: '| ✅ | moved | — |' }])
  + user('[Dictated by voice: speech recognition may have garbled some words] what about the legacy endpoint')
  + agent([{ type: 'text', text: 'Should we also keep the legacy endpoint for one release?' }]));

let calls = [], modelRuns = 0, modelAnswer = null;
const fakeSdk = { query: ({ prompt }) => {
  modelRuns++; calls.push(['model', prompt]);
  return { close() {}, async *[Symbol.asyncIterator]() {
    if (!modelAnswer) { yield { type: 'result', result: 'oops' }; return; }
    yield { type: 'result', structured_output: modelAnswer, total_cost_usd: 0.001 };
  } };
} };
const brief = require('../scripts/web-brief.js');
brief.init({
  registry: { get: (t) => ({ token: t, title: 'Move the orders write path to the new service', cwd: '/w/tasks/orders', claudeSessionId: 'c1', state: 'done' }) },
  context: { forSession: () => ITEMS },
  chat: {
    transcriptPath: () => T,
    sessionTitles: () => ({ custom: '', ai: 'Orders write path' }),
    pendingPerms: async () => [],
    sendTo: async (token, text) => { calls.push(['sendTo', token, text]); return { ok: true }; },
    getSdk: async () => fakeSdk,
  },
  exec: async (cmd, args) => {
    calls.push([cmd, args]);
    const a = args.join(' ');
    if (a.includes('abbrev-ref')) return 'feat/orders\n';
    if (a.includes('rev-list')) return '2\n';
    if (a.includes('porcelain')) return ' M x\n';
    return '';
  },
});

test('digest: the owner\'s words and the agent\'s text, no tool output; the /resume answer and the language', () => {
  const d = brief.digest(T);
  assert.strictEqual(d.prompts, 3);
  assert.strictEqual(d.resumeMd, '| ✅ | moved | — |');
  assert.strictEqual(d.lang, 'en');
  const txt = brief.digestText(d);
  assert.ok(txt.includes('USER: Move the orders write path'));
  assert.ok(txt.includes('USER: /resume'), 'a slash command shows as itself');
  assert.ok(txt.includes('USER: what about the legacy endpoint'), 'the voice note is dropped');
  assert.ok(!txt.includes('SECRET-TOOL-OUTPUT'), 'tool output is not sent');
});

test('no model answer: the template; title from the session name, PR/git facts, actions, a run record', async () => {
  modelAnswer = null;
  const first = brief.get('t1');
  assert.strictEqual(first.building, true);
  await brief._pending();
  const m = brief.get('t1');
  assert.strictEqual(m.building, undefined);
  assert.strictEqual(m.title, 'Orders write path', 'the session\'s ai-title, not the first prompt');
  assert.strictEqual(m.model, null, 'template');
  assert.strictEqual(m.prs.length, 2);
  assert.strictEqual(m.git.branch, 'feat/orders');
  assert.strictEqual(m.git.unpushed, 2);
  assert.strictEqual(m.state, 'needs_you', 'an open question in the last answer');
  assert.ok(m.status.split(/\s+/).length <= 4, m.status);
  assert.ok(m.rows.some((r) => r.what.startsWith('acme/backend#42') && /changes requested/.test(r.next)));
  assert.ok(m.actions.some((a) => a.label.startsWith('Fix review comments')));
  assert.ok(m.actions.some((a) => a.label === 'Merge #7'));
  assert.strictEqual(m.signals.slack[0].channel, 'security');
  assert.strictEqual(m.questions[0].text, 'Should we also keep the legacy endpoint for one release?');
  const rs = brief.runs('t1').runs;
  assert.ok(rs.length >= 1);
  const r = brief.run('t1', rs[0].id);
  assert.ok(r.events.some((e) => /^transcript: .*3 requests/.test(e.text)), JSON.stringify(r.events));
  assert.ok(r.events.some((e) => /no answer from the model/.test(e.text)));
  assert.ok(r.events.some((e) => e.kind === 'prompt' && e.text.includes('Orders write path')));
});

test('the model\'s card: title, status, rows, a next-step button; reused while the transcript is unchanged', async () => {
  modelAnswer = { title: 'PROJ-42: move the orders write path', kind: 'task', status: 'waiting for review', state: 'waiting',
    about: 'Orders are written by the new service.', rows: [{ s: 'done', what: 'moved', next: '' }, { s: 'next', what: 'drop legacy', next: 'after release' }],
    next_label: 'Drop legacy', next_prompt: 'Remove the legacy endpoint.' };
  modelRuns = 0;
  await brief.refresh({ token: 't1' });
  let m = brief.get('t1');
  assert.strictEqual(modelRuns, 1);
  assert.strictEqual(m.title, 'PROJ-42: move the orders write path');
  assert.strictEqual(m.status, 'waiting for review');
  assert.strictEqual(m.kind, 'task');
  assert.strictEqual(m.rows.length, 2);
  assert.deepStrictEqual(m.actions[0], { label: 'Drop legacy', text: 'Remove the legacy endpoint.' });
  const prompt = calls.filter((c) => c[0] === 'model').pop()[1];
  assert.ok(prompt.includes('SESSION LAST /resume') || prompt.includes('/resume ANSWER'), 'the last /resume answer goes in');
  // a plain session switch: same transcript -> no second model run, the card stays
  await brief._pending();
  brief._state().cache.get('t1').at = 0;               // stale
  brief.get('t1', { refresh: true });
  await brief._pending();
  m = brief.get('t1');
  assert.strictEqual(modelRuns, 1, 'unchanged transcript: the model is not asked again');
  assert.strictEqual(m.title, 'PROJ-42: move the orders write path');
  const last = brief.run('t1', brief.runs('t1').runs[0].id);
  assert.ok(last.events.some((e) => /model: skipped/.test(e.text)));
});

test('saved card is read back after a restart (a fresh module instance)', () => {
  const f = path.join(tmp, 'briefs', 't1.json');
  const m = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.strictEqual(m.title, 'PROJ-42: move the orders write path');
  assert.ok(fs.readFileSync(path.join(tmp, 'briefs', 't1.md'), 'utf8').includes('| ✅ | moved | — |'));
});

test('questions: the tail heuristic takes the last open AGENT questions, skips code fences and answered ones', () => {
  const q = brief.questionsFromTail({ text: 'USER: go\n\nAGENT: done.\n\n'
    + 'AGENT: Should we also keep the legacy endpoint for one release?\n\n'
    + 'AGENT: ```\nis this a question?\n```\n\nAGENT: And do we need a migration plan for it?' }, 2);
  assert.deepStrictEqual(q.map((x) => x.text.replace(/\s+/g, ' ')),
    ['And do we need a migration plan for it?', 'Should we also keep the legacy endpoint for one release?']);
  assert.ok(q.every((x) => x.answers.length >= 3));
  assert.strictEqual(brief.questionsFromTail({ text: 'AGENT: no questions here.' }).length, 0);
  assert.strictEqual(brief.questionsFromTail({ text: 'AGENT: Shall we go on with it?\n\nUSER: yes' }).length, 0, 'answered');
});

test('title: the session name is used only when it reads like a title', () => {
  assert.ok(brief.goodName('PROJ-42'));
  assert.ok(brief.goodName('Orders write path'));
  assert.ok(!brief.goodName('[Dictated by voice: speech recognition may have garbled some words'));
  assert.ok(!brief.goodName('what is the add repo thing, do we have it in the project?'));
});

test('model output is cleaned: unknown enums, label echoes, long fields', () => {
  const n = brief.cleanNarrative({ title: 'Task: x', kind: 'weird', status: 'Status: done.', state: '??', about: 'a',
    rows: [{ s: 'zzz', what: 'w', next: '—' }, { what: '' }], next_label: '', next_prompt: '' });
  assert.strictEqual(n.title, 'x'); assert.strictEqual(n.kind, 'chat'); assert.strictEqual(n.status, 'done');
  assert.strictEqual(n.state, 'idle'); assert.deepStrictEqual(n.rows, [{ s: 'done', what: 'w', next: '' }]);
});

test('act send: goes through chat.sendTo with the exact text', async () => {
  calls.length = 0;
  await brief.act({ token: 't1', op: 'send', text: 'Fix the review comments.' });
  assert.deepStrictEqual(calls[0], ['sendTo', 't1', 'Fix the review comments.']);
  await assert.rejects(() => brief.act({ token: 't1', op: 'send', text: '  ' }), /text is required/);
  await assert.rejects(() => brief.act({ token: 't1', op: 'nope' }), /unknown op/);
});

test('actions: a research session (no PRs) offers to turn the findings into a task', () => {
  const a = brief.actionsFor({ prs: [], git: { branch: 'main', unpushed: 0 }, kind: 'research' });
  assert.ok(a.some((x) => x.label === 'Turn into a task + PR'));
  assert.ok(a.some((x) => x.label === 'Continue'));
});

test('the last resume table: asked as "resume" or in Russian, the answer after it is the table', () => {
  const ask = (text) => [
    { type: 'user', message: { content: 'start' } },
    { type: 'user', message: { content: text } },
    { type: 'assistant', message: { content: [{ type: 'text', text: '| A | B | C |\n|---|---|---|\n| ok | x | y |' }] } },
  ].map((o) => JSON.stringify(o)).join('\n') + '\n';
  for (const text of ['resume', '/resume', '\u0440\u0435\u0437\u044e\u043c\u0435', '\u0420\u0435\u0437\u044e\u043c\u0435 PR']) {
    const f = path.join(tmp, 'res-' + Buffer.from(text).toString('hex') + '.jsonl');
    fs.writeFileSync(f, ask(text));
    assert.match(brief.digest(f).resumeMd, /\| ok \| x \| y \|/, JSON.stringify(text));
  }
  const f = path.join(tmp, 'res-other.jsonl');
  fs.writeFileSync(f, ask('resumes are nice'));
  assert.strictEqual(brief.digest(f).resumeMd, '', 'another word is not a resume request');
});

test('labels, prompts and the fallback card are English whatever language the session speaks', () => {
  const m = { lang: 'ru', prs: [{ key: 'acme/api#1', number: 1, state: 'open', review: 'changes', comments: 2, ci: 'fail' }],
    git: { unpushed: 2 }, kind: 'task', state: 'waiting', questions: [] };
  const n = brief.templateNarrative(m);
  const all = JSON.stringify(brief.actionsFor(m)) + JSON.stringify(n);
  assert.doesNotMatch(all, /[\u0400-\u04FF]/);
  assert.match(all, /Fix review comments/);
  assert.strictEqual(n.status, 'PR in review');
  assert.deepStrictEqual(n.rows.map((r) => r.next), ['changes requested, CI failing', '']);
  assert.strictEqual(n.rows[1].what, '2 unpushed commits');
});

test('run log: bad ids are refused', () => {
  assert.deepStrictEqual(brief.runs('../x'), { runs: [] });
  assert.strictEqual(brief.run('t1', '../../etc/passwd'), null);
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
