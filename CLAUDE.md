# CLAUDE.md

Guidance for Claude Code (and other agents) working in this repository.

## Language conventions

- **All code comments MUST be written in English.** No Russian (or other
  non-English) comments in any source file — shell, JS, Dockerfile, YAML, HTML, CSS, etc.
- **All user-facing strings in code MUST be in English** too: shell `echo`/`printf`
  output, menu items, prompts, error messages, web UI text, log lines.
- **Documentation (README, INSTALL, etc.) is in English.**
- This applies to new code and to any file you touch — if you edit a file that still
  has non-English text, translate it as part of your change.

## Project shape (quick orientation)

- `claude-box` — host entry point: first-run setup, then brings up the web UI (`--tunnel`, `--stop`, `--status`).
- `scripts/` — the in-container web server in Node (`web-serve.js` entrypoint, `web-sidecar.js`, session registry,
  metrics, search, preview) plus two shell pieces: `web-menu.sh` (ttyd console picker) and `notify.sh` (Claude hook).
  `scripts/web-chat.js` — web chat mode: Claude Agent SDK sessions streamed to the launcher over `/chat/ws`.
  `scripts/web-panel.js` — the right-hand Today panel: GitHub via `gh`, calendar/Jira/Slack via a read-only cheap-model MCP run, served at `/panel`.
  `scripts/cb-session.js` — CLI for agents: start / poll chat sessions through `/chat/api/*`.
  `scripts/web-wire.js` — records what the background agents (Inbox, Today) send to the model and get back: a per-run local HTTPS proxy, served at `/wire`.
  `scripts/web-auth.js` — the web login: one-time sign-in key from `./claude-box`, session cookies, login/password set in the UI (`/auth`).
  `scripts/web-git.js` — GitHub sign-in from the UI via `gh auth login --web` device codes (`/git`).
  `scripts/gh-scope.js` — `GITHUB_OWNERS`: the owners / repos this box shows from GitHub (Today panel PRs, repo picker).
  `scripts/web-models.js` — model providers (Claude, GLM, Abliteration, custom) and each chat's model; keys in `~/.claude/web-providers.json` (`/models`).
  `scripts/web-tasks.js` — task workspaces (`/workspace/tasks/<slug>` with a git worktree per repo of `/workspace/repos`, kept fresh by a fetch timer), served at `/tasks`.
  `scripts/cb-mcp.js` — the box's own MCP server (`claude-box`): `show_artifact` for the artifact panel; `scripts/web-artifact.js` serves those files sandboxed at `/artifact/`.
  `scripts/web-browser.js` — the session's Browser tab: one Chromium for the box (only with `./claude-box --browser`) on Xvfb, shown via x11vnc on a unix socket + noVNC at `/browser/`; Claude's playwright MCP drives it over CDP.
  `scripts/web-archive.js` — archive / restore / delete a session with its own folder (tasks/ or tmp/ only, losses confirmed first) and the Storage list (`/sessions/*`).
  `scripts/browser-slack.js` — runs in Slack's web app in the box browser (an isolated world web-browser.js injects): "Start task / Quick session in claude-box" in a message's menu.
  `scripts/web-cdp-filter.js` — one session's DevTools view of the box browser: only its own window's tabs (web-browser.js serves it at `127.0.0.1:<per-box port>/s/<box id>/<session>`).
  `scripts/web-brief.js` — the right panel's "Current task" card: a model-written title / status / `/resume` table from a digest of the whole transcript plus PR, git and Slack/Jira facts; every build is logged (`/brief/runs`).
  `scripts/web-ssh.js` — one ssh-agent for the box (socket in `/tmp`, in `SSH_AUTH_SOCK` for every session); the sidebar's "Unlock signing key" adds a passphrase-protected key once per start (`/ssh`).
  `scripts/web-context.js` — the session's context strip: PRs, Slack threads and Jira issues found in its transcript and task folder, with facts from gh and the Today snapshot (`/context`).
  `scripts/web-code.js` — the session's Code tab: code-server (only with `./claude-box --vscode`) on a private unix socket, proxied at `/code/`.
  `scripts/web-plugins.js` — the box's plugin marketplaces / plugins from `PLUGIN_MARKETPLACES` / `PLUGINS`, synced via `claude plugin` at start and hourly.
  `scripts/update-in-place.sh` — refresh a running box's page / server modules from inside it via the Docker socket (only with `UPDATE_IN_PLACE=1`).
  `scripts/claude-default.sh` — starts console `claude` with the default model and, in a task folder, its repos as `--add-dir`.
- `claude-defaults/` — seeded into `~/.claude` at startup: `settings.json` (once), `mcp.json` (merged every start),
  `skills/<name>/` (copied every start unless the user deleted the `.claude-box-managed` marker), e.g. `skills/pr-review`.
- `site/` — the static marketing landing for **claude-box.dev** (Tailwind, self-hosted
  fonts, no CDN; deploy with `./site/deploy.sh`).
- `html/` — the in-product web terminal / session launcher pages.

## Tests

- **Run the tests on macOS and on Linux separately — both must pass** before saying a change works:
  `bash tests/run.sh` (this machine) and `bash tests/run.sh --linux` (inside the test box's image).
  Report the two results separately.
- **Tests and live checks use the test box: `.env.test`** (`./claude-box --env test`, its own
  `home-test/`). `tests/run.sh --linux` takes that box's image; build or refresh it with
  `./claude-box --env test` (or `--env test --restart`). To see a change in the real UI, restart the
  test box. The other `.env.*` files are the user's working boxes: never start, restart or stop them
  for a check unless the user asks. Never read any `.env*` file (the test one included).
- The host here is often a Mac: `./claude-box` and `tests/claude-box.test.sh` run on BSD tools there
  (`stat`, `sed -i`, `script`, `uname`). Keep both portable: no GNU-only flags without a fallback.
- Server-side code (`scripts/*.js`) runs only inside the Linux image; a test that needs Linux or a
  tool the host lacks (tmux, `/proc`) skips on the host instead of failing.

## Secrets & safety

- **This repo is public: no real work data in it** — no employer or company names, real issue keys,
  Slack or Jira links and ids, colleagues' names or work e-mail addresses, in code, tests, docs or
  commit messages. Examples use placeholders (`acme`, `PROJ-123`, `example.com`).
  `tests/private-words.test.js` checks this against a local list (`~/.config/claude-box/private-words`).

- Never read, print, or commit `.env` or `certs/*.crt` (they are gitignored and
  permission-denied). `.env.example` is the public template — keep it English and secret-free.
