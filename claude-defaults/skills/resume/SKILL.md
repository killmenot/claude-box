---
name: resume
description: Compact status table of the current session ("резюме"/"resume"/"сводка"/"итог"/"где мы"). Use whenever the user types «резюме», «resume», «сводка», «итог» or asks where things stand, what is done, what is left and what the next steps are. Scans this session's history and answers with one short markdown table (3-4 columns, fits a phone screen) — no long reasoning.
argument-hint: "[что-то уточнить, обычно пусто]"
---

# Session resume (резюме)

The user wants the gist of this session at a glance: task, what was done, current state, what is
needed from them next — a compact table, not prose. They type «резюме» / «resume» / «сводка» / «итог»
in ANY session and expect the same shape every time.

## How to answer

1. Scan THIS session's history above: the user's requests, your actions, tool results, commits,
   test runs, deployments. Facts only — do not invent status, do not run new commands unless a
   key fact is genuinely missing from the history.
2. Answer in the user's language (this is usually Russian). Shape — always the same:

   - **One line**: `Задача: <what this session is about, in a few words>`.
   - **One line**: `Где мы: <the current state in one sentence>`.
   - **One markdown table, 3 columns, up to ~10 rows**:

     ```
     | Статус | Направление | Что требуется / следующий шаг |
     |---|---|---|
     | ✅ | … | — |
     | 🔄 | … | … |
     | ⚠️ | … | что нужно от пользователя |
     ```

   Status icons: ✅ done · 🔄 in progress · ⚠️ needs the user / blocked · ❌ failed or dropped ·
   ➡️ planned next. At most 2-3 rows may use ➡️ for next steps — the table ENDS with them.
   Columns stay narrow (short phrases, no sentences), so the table fits a phone screen.
3. **Nothing else.** No summary prose after or before beyond the two lines and the table, no
   "let me know if…" boilerplate. If the user then asks to expand a row — answer normally.

## Notes

- For an ops/monitoring session (periodic probes), summarize: what is watched, alarms since the
  last resume, current readings.
- If the session has almost no content, say so in one line and still render the tiny table.
- If the user passes an argument (e.g. «резюме по артефактам»), narrow the table to that topic.
