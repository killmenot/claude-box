---
name: resume
description: Compact status table of the current session. Use whenever the user types "resume" (or the same request in Russian, "резюме", "сводка", "итог", "где мы") or asks where things stand, what is done, what is left and what the next steps are. Scans this session's history and answers with one short markdown table (3-4 columns, fits a phone screen) — no long reasoning.
argument-hint: "[a topic to narrow it to, usually empty]"
---

# Session resume

The owner runs many sessions and switches between them. They type "resume" (or its Russian forms
listed above) in ANY session to see in five seconds: what this session is about, where it stands,
what is done and what comes next — in the same shape every time. Sessions differ: a ticket with
PRs, a code review, a research question, a hunt through logs, a question from Slack, ops /
monitoring, a plain conversation. Judge by the WHOLE session (its start, the owner's requests over
time, the latest exchange), not by the last message.

## How to answer

1. Scan THIS session's history above: the owner's requests, your actions, tool results, commits,
   test runs, deployments. Facts only — do not invent status.
2. **If the session mentions a GitHub pull request** (a PR the session created, pushed to, or was
   asked to review), check its live state with gh — this is the one allowed "new command", it takes
   seconds and the status is the thing that changes outside the session:
   ```
   gh pr view <URL-or-owner/repo#number> --json state,isDraft,reviewDecision,comments,reviews,statusCheckRollup
   ```
   From it decide: **approved** · **changes requested** · **awaiting review** (open, no reviews) ·
   **merged** · **closed** · **draft**; CI from `statusCheckRollup` (green / failing / pending);
   count of unresolved comments; the topics of the comments (one short phrase each).
3. Answer in the owner's language — every label below too (they are shown in English here). Shape —
   always the same:

   - **Title line**: `**<what the session works on>**` — 3-9 words, like a good ticket title, with
     the issue key if the session is about one (`PROJ-42: …`). Not the first sentence of the first
     prompt. Then ` · <kind>`: task / review / research / logs / Slack / monitoring / chat.
   - **Status line**: `Status: <2-4 words>` — the state of the session right now: "awaiting review",
     "done, PR merged", "needs your answer", "cause found", "working: tests", "blocked".
   - **About line**: `About: <1-2 short sentences>` — what the task / question is and why, for
     someone who forgot it. For research / logs / Slack sessions: the question being answered.
   - **If there is a PR** — a **PR block** right after these lines, before the table:
     ```
     **PR <owner/repo#number>** — <approved | not approved: N comments | awaiting review | merged | draft> · CI <✓|✗|…>
     <topic of comment 1> — <action needed / answered>
     <topic of comment 2> — …
     ```
     If the PR is approved and not merged — the block says so explicitly (ready to merge).
     If there are unresolved comments — each one marked "action needed". If gh fails or there
     is no PR — no block, and nothing about it in the answer.
   - **One markdown table, 3 columns, up to ~10 rows** (the PR rows live in the block above, so the
     table stays about the work itself):
     ```
     | Status | Area | Needed / next step |
     |---|---|---|
     | ✅ | … | — |
     | 🔄 | … | … |
     | ⚠️ | … | what is needed from the user |
     ```
   - Status icons: ✅ done · 🔄 in progress · ⚠️ needs the owner / blocked · ❌ failed or dropped ·
     ➡️ planned next. At most 2-3 rows may use ➡️ for next steps — the table ENDS with them.
   - For research / logs / Slack sessions the ✅ rows are the **findings and answers** so far (one
     short phrase each), not the steps taken.
   - Columns stay narrow (short phrases, no sentences), so the table fits a phone screen.
4. **Signals, if the history mentions them** — Slack threads or Jira issues the session dealt with:
   one line each after the PR block (`Signals:`), only what was left open — "you were tagged in a
   thread, no reply yet", "a new comment in Jira". Nothing invented: only threads the session itself
   touched.
5. **Nothing else.** No summary prose after or before, no "let me know if…" boilerplate. If the
   owner then asks to expand a row — answer normally.

## Notes

- The right-hand panel shows the same information as a live card ("Current task", auto-collected
  by scripts/web-brief.js, which also reads this skill's last answer); this skill is the manual,
  on-demand version of that card — keep the shapes identical.
- For an ops/monitoring session (periodic probes), summarize: what is watched, alarms since the
  last resume, current readings.
- For a research session (no ticket, no PR): the table lists the findings instead of work items,
  and the last rows are the decision asked from the user (whether to turn it into a task, and how).
- If the session has almost no content, say so in one line and still render the tiny table.
- If the user passes an argument (e.g. "resume for the artifacts"), narrow the table to that topic.
