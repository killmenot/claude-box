'use strict';
// web-brief.js: the session brief for the right panel — the deterministic parts only. gh / git /
// the model are injected, so nothing here needs the network; the gh-shaped data comes from the
// injected context collector (web-context.js does the real calls and has its own tests).
// Run: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cb-brf-')));
const BRIEF_FILE = path.join(tmp, 'home', '.claude', 'web-briefs');
process.env.WEB_BRIEF_DIR = BRIEF_FILE;
process.env.WEB_BRIEF_MODEL = '0';                     // narrative: the template, no SDK at all

const ITEMS = [
  { kind: 'pr', key: 'acme/backend#42', url: 'https://github.com/acme/backend/pull/42', number: 42,
    title: 'Move orders write path', state: 'open', ci: 'ok', review: 'changes', comments: 2, own: true },
  { kind: 'pr', key: 'acme/infra#7', url: 'https://github.com/acme/infra/pull/7', number: 7,
    title: 'Deploy config', state: 'open', ci: 'ok', review: 'approved', comments: 0 },
  { kind: 'slack', key: 'acme/C0123/17000000000000', url: 'https://acme.slack.com/archives/C0123/p17000000000000',
    channel: 'C0123', channelName: 'security', from: 'anna' },
  { kind: 'jira', key: 'PROJ-42', url: 'https://acme.atlassian.net/browse/PROJ-42', status: 'In Progress' },
];

let gitCalls = [];
const brief = require('../scripts/web-brief.js');
brief.init({
  registry: { get: (t) => ({ token: t, title: 'PROJ-42 orders move', cwd: '/w/tasks/orders', claudeSessionId: 'c1' }) },
  context: { forSession: () => ITEMS },
  chat: {
    transcriptPath: (cid, cwd) => path.join(tmp, cid + '.jsonl'),
    pendingPerms: async () => [],
    sendTo: async (token, text) => { gitCalls.push(['sendTo', token, text]); return { ok: true }; },
    getSdk: async () => null,                          // no SDK: the narrative template is used
  },
  inbox: { tail: () => ({ uuid: 'u1', text: 'USER: move the orders write path\n\nAGENT: the deploy config is approved.\n\n'
      + 'AGENT: Should we also keep the legacy endpoint for one release?\n\nAGENT: ```\nquestion in code?\n```' }) },
  exec: async (cmd, args) => {
    gitCalls.push([cmd, args]);
    const a = args.join(' ');
    if (a.includes('abbrev-ref')) return 'feat/orders\n';
    if (a.includes('rev-list')) return '2\n';
    if (a.includes('porcelain')) return ' M x\n';
    return '';
  },
});

test('get: first call builds in the background and reports building; the manifest arrives after', async () => {
  const first = brief.get('t1');
  assert.strictEqual(first.building, true);
  await brief._pending();
  const m = brief.get('t1');
  assert.strictEqual(m.building, undefined);
  assert.strictEqual(m.task, 'PROJ-42 orders move');
  assert.strictEqual(m.kind, 'pr');
  assert.strictEqual(m.prs.length, 2);
  assert.strictEqual(m.prs[0].review, 'changes');
  assert.strictEqual(m.prs[1].review, 'approved');
  assert.strictEqual(m.git.branch, 'feat/orders');
  assert.strictEqual(m.git.unpushed, 2);
  assert.ok(m.actions.some((a) => a.label.startsWith('Fix review comments')));
  assert.ok(m.actions.some((a) => a.label === 'Merge #7'));
  assert.ok(m.where.includes('changes requested'), 'template narrative: ' + m.where);
  assert.ok(!/^where we are/i.test(m.where), 'the UI adds the label, not the text');
});

test('signals: the Slack thread and the Jira issue from the session, capped', async () => {
  await brief._pending();
  const m = brief.get('t1');
  assert.strictEqual(m.signals.slack.length, 1);
  assert.strictEqual(m.signals.slack[0].channel, 'security');
  assert.strictEqual(m.signals.jira[0].key, 'PROJ-42');
});

test('questions: the tail heuristic takes the last open AGENT questions, skips code fences', () => {
  const q = brief.questionsFromTail({ text: 'USER: go\n\nAGENT: done.\n\n'
    + 'AGENT: Should we also keep the legacy endpoint for one release?\n\n'
    + 'AGENT: ```\nis this a question?\n```\n\nAGENT: And do we need a migration plan for it?' }, 2);
  assert.deepStrictEqual(q.map((x) => x.text.replace(/\s+/g, ' ')),
    ['And do we need a migration plan for it?', 'Should we also keep the legacy endpoint for one release?']);
  assert.ok(q.every((x) => x.answers.length >= 3));
  assert.strictEqual(brief.questionsFromTail({ text: 'AGENT: no questions here.' }).length, 0);
});

test('cache: the second get within the TTL serves the manifest and does not re-run git', async () => {
  await brief._pending();
  gitCalls.length = 0;
  brief.get('t1');
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(gitCalls.filter((c) => c[0] === 'git').length, 0, 'no git calls on a fresh cache');
});

test('act send: goes through chat.sendTo with the exact text', async () => {
  gitCalls.length = 0;
  await brief.act({ token: 't1', op: 'send', text: 'Fix the review comments.' });
  assert.deepStrictEqual(gitCalls[0], ['sendTo', 't1', 'Fix the review comments.']);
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
  for (const text of ['resume', '/resume', 'резюме', 'Резюме по PR']) {
    const f = path.join(tmp, 'res-' + Buffer.from(text).toString('hex') + '.jsonl');
    fs.writeFileSync(f, ask(text));
    assert.match(brief.resumeFromTranscript(f), /\| ok \| x \| y \|/, JSON.stringify(text));
  }
  const f = path.join(tmp, 'res-other.jsonl');
  fs.writeFileSync(f, ask('resumes are nice'));
  assert.strictEqual(brief.resumeFromTranscript(f), '', 'another word is not a resume request');
});

test('labels, prompts and the fallback line are English whatever language the session speaks', () => {
  const m = { prs: [{ key: 'acme/api#1', number: 1, state: 'open', review: 'changes', comments: 2, ci: 'fail' }],
    git: { unpushed: 2 }, kind: 'pr', questions: [] };
  const all = JSON.stringify(brief.actionsFor(m)) + JSON.stringify(brief.templateNarrative(m));
  assert.doesNotMatch(all, /[Ѐ-ӿ]/);
  assert.match(all, /Fix review comments/);
  assert.match(brief.templateNarrative(m).where, /acme\/api#1: changes requested, CI failing · 2 unpushed commits/);
});
