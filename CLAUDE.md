# Lynceus

A local tool that shows agent work per feature (stage, plan, done / left, decisions, sessions), writes small edits to the notes, and starts Claude Code sessions, one or a queue. A feature can work in its own git worktree beside the repo; then its sessions, their "agent working" marks and its queue belong to that feature only.

**Decisions:** `docs/decisions.md` holds every decision of the tool with its reason. Read it before design work. When you decide something, add a line at the end: `- YYYY-MM-DD what — why: reason`.

## Rules of this repo

Read the docs file of the area before you change it (table below). When a behaviour changes, update that docs file in the same commit.

- **Notes are the truth.** Markdown in the vault holds everything a person reads or edits. `data/` holds machine data: SQLite and the log archive can be rebuilt; `data/queue.json` cannot, but it holds no notes; every other file in `data/` is a lock or a cache and can be deleted. Detail and queue run outcomes: `docs/data-and-queue-runs.md`.
- **Derive, do not ask agents to report.** A fact shown in the UI comes from a session log or a note file. A new fact gets a parser, not a new duty for the agent.
- **Zero dependencies.** Node built-ins only (`node:sqlite`, `node:http`). The page is plain JS and CSS with no build step.
- **A write to a note is one exact-line edit** in `src/write.mjs`. The line is found by the full raw line the page sent (`line`, state character included), outside fenced code blocks. A line that changed since the page loaded, or a line that is twice in the note, raises `Conflict` with the line in the message, and nothing is written. The words alone are never enough.
  - Every write is one of the functions in `src/write.mjs`; the marker list is `src/markers.mjs`. A new write gets a test in `test/notes.test.mjs`. Every exception is in `docs/writes.md`.
  - **Refused notes** (`NO_WRITE`, case-insensitive): `Tasks/generated/`, `Workflow/`, `Tasks/Dashboard.md`, `Tasks/Backlog.md`, `Tasks/Done.md`, `Tasks/Activity log.md`. The queue skips these notes (`SKIP_QUEUE` in `src/vault.mjs`). A plugin's note takes only the `task` write, and no write while its run goes (`docs/plugins.md`, `docs/writes.md`); `Tasks/plugins/` is in `SKIP_QUEUE` too.
- **A note is written only from a click, or from the MCP call of the same button** (the write tools: same function, same refusals; `docs/mcp.md`). The only writes with neither are `writeMovedStages` (a stage that moved on by itself) and the rename of a plugin's new note over its note after a good run (`src/plugins.mjs`). Details: `docs/writes.md`, `docs/plugins.md`.
- **A page load starts no paid call, except two.** `claude -p` runs only from a click (or the MCP call of the same button), except the feature summary and the model pick (`docs/sessions.md`). A route that costs money is a POST in `posts`, never a GET.
- **A route that changes something** goes into `posts` in `src/server.mjs`, which checks the request comes from the tool's own page (else 403; a POST from the page to a route not in `posts` is 404), or is `POST /mcp`, which refuses a request with an `Origin` header (a page always sends one).
  - **`POST /mcp` is the exception**: its tools read, write a note, or run a page button (`do`, `feature_new`, `job`, `guide_setup`, `guide_retrospective`, `queue_op`, `agent_reply`, `agent_stop`), checked in `src/mcp.mjs`, not in `posts`. `docs/mcp.md`.
  - A button may run the script of a plugin (`src/plugins.mjs`; it also runs by itself on its schedule, `docs/plugins.md`) or a helper (`src/pty-keys.py`): `docs/external-scripts.md`. Never run the real ones in a test.
- **MCP** (`docs/mcp.md`). An MCP tool is the page button of the same name and keeps its refusals; no second rule set, no new way to start a session, stop one, press a key or touch a worktree.
  - A new tool goes into `TOOLS` in `src/mcp-tools.mjs` with a description that says when to use it and what comes back, an input schema, and a test in `test/mcp*.test.mjs`. The server `instructions` (`INSTRUCTIONS`, at most 4,096 characters, a test checks it) name every tool: change them with the tool.
  - **No gate in the server:** a build session sees the tools that act too. Every prompt of `workflow.json` but `plan` and the parts says they are not for it; `src/rules.mjs` and `test/prompts.test.mjs` check the line. The driver asks the user before `do close` and before any merge unless already authorized. For Lynceus releases the owner has authorized the named cleanup batch in `docs/releases.md`. Pass every shipped pair with `--cleanup` and verify the result. A new prompt gets the line.
  - The tool never merges into the main branch (the queue's merge of an item branch into the work branch is the page button). No read tool starts a paid call. The registration (`~/.claude.json`, `~/.codex/config.toml`) and the allow list (`~/.claude/settings.json`) are set by hand after the merge (`docs/mcp.md`); a test never edits them.
- **A feature works in its own git worktree** (`src/worktree.mjs`).
  - Make and remove a worktree only from a click, or from the MCP call of the same button (`do worktree_make`, `do worktree_remove`, `feature_new`). Detail: `docs/worktrees.md`.
  - Place: the repo profile gives folder and branch. Without one: `<projects>/<repo>-<slug>` on the branch `<branchPrefix>-<slug>` (`<slug>` with no prefix), made from the branch the main checkout is on.
  - **The tool never merges.** The user merges the feature branch into the main checkout's branch.
- **A session starts only from a click** on a form that shows the folder and the full prompt, or from the MCP call of the same button (`do` for feature steps, `guide_setup` or `guide_retrospective` for a repository with an explicit provider; `docs/mcp.md`). The form also has "Copy as a terminal command" (`cd … && claude -- '…'`) and "Copy prompt" (the prompt box plus the "Add to the prompt" text, as the start sends it, nothing else).
- **A session is stopped only from a click** on a Stop button (second click "Really stop?") in the agents list behind the "N agents working / wait for you" labels, or from the MCP call of the same button (`agent_stop`; no second click: the driver may stop a stalled session, decision in `docs/decisions.md`). `stopFor` in `src/executors.mjs` dispatches by the session's provider to its own stop capability; Claude's own (`stopClaudeSession` in `src/live.mjs`) runs `claude stop <id>`: background sessions only, the log is kept. Claude lists a session whose last reply asked something as `blocked`; when its item (`run.item`) is done in the notes, `load()` in `src/model.mjs` counts it as stopped, not as waiting.
- **A key press goes to a session only from a click** in the "Answer the agent" dialog (`src/reply.mjs`), or from the MCP call of the same button (`agent_reply` with the `fingerprint` that `agents` showed; a `codex:` session only on the page). The screen is `claude logs <id>` replayed by `src/screen.mjs`; the keys go through `claude attach <id>` in a pty. Only a background session that Claude's own list shows as `waiting` takes keys, and only if the question on its screen is still the one the page showed (`fingerprint`).
- **Model prompts using `claude -p` run only through `askJson`** in `src/claude.mjs` (no tools, `--safe-mode`, no saved session, JSON out), one call at a time (one shared queue inside `askJson`). Its uses:
  - Read-only usage and catalog probes are documented separately in `docs/sessions.md`. They may never send model prompts.
  - The uses of `claude -p`, and the two that run by themselves (the feature summary, the model pick): `docs/sessions.md`.
- **Codex.** A ticket with `**Provider:** codex` is started from its ticket panel only, never by the queue; Lynceus talks to `codex app-server`. Detail and tests: `docs/codex.md`.
- **External executors.** A third agent comes from the `executors` list of `config.local.json` and nothing else: reading it runs no command, the command and its arguments are a list run with `execFile` (never a shell), and a session the tool cannot observe keeps its item until the executor's own status command says it is over. No screen, no answer, no stop, no queue. Contract, protocol and the example: `docs/executors.md`.
- **Workflow rules.** Task, plan and handoff rules are in the vault, in `Workflow/README.md` (the `vault` setting names the folder; the starter copy is `vault-template/Workflow/`; repo profile: P21). A repo's own rules and profile come first for work in that repo. The Rules page (`docs/rules-page.md`) checks that this file, the skills and every prompt point to them.

## Where to read more

Plain text, not an import: a docs file loads only when you read it.

| Before you change | Read |
| --- | --- |
| `src/usage.mjs`, `src/usage-providers.mjs`, `src/usage-text.mjs`, `src/codex-usage.mjs`, `public/usage-drawer.js` | `docs/usage-providers.md` |
| `data/` files, `src/queue.mjs`, `src/outcomes.mjs`, `src/store.mjs`, `src/picks.mjs` | `docs/data-and-queue-runs.md` |
| `src/evidence.mjs` | `docs/data-and-queue-runs.md` |
| `docs/guides/` (guides, dossiers, rubric and results) | `docs/guides/evals/README.md`, `docs/guides/evals/rubric.md`, the relevant dossier in `docs/guides/research/` |
| `scripts/guide-score.mjs` | `docs/guides/evals/README.md`, `docs/guides/evals/rubric.md` |
| `src/write.mjs`, `src/markers.mjs`, note parser in `src/vault.mjs` | `docs/writes.md` |
| `src/plugins.mjs` (the run of a plugin script), `src/pty-keys.py` | `docs/external-scripts.md` |
| `public/plugin-tasks.js`, `src/plugins.mjs`, `plugins/`, `plugin.json`, the plugin routes and pages (`public/app.js`, `page.js`), `data/plugins/`, `src/plugin-manager.mjs`, `src/plugin-policy.mjs`, `src/plugin-wasm-runner.mjs`, `plugin-staging/`, `plugin-managed/` | `docs/plugins.md` |
| `examples/plugins/`, `plugins/README.md` (the example plugin, the default plugins folder) | `docs/plugins.md` |
| `src/plugin-check.mjs`, `scripts/plugin-check.mjs` (`npm run plugin:check`) | `docs/extensions.md` |
| `src/worktree.mjs`, `src/links.mjs`, `src/runs.mjs`, worktree folders, review in two repos | `docs/worktrees.md` |
| `src/profile.mjs`, `profile-loader/`, `docs/agents/delivery.toml`, `profiles/`, the profile keys | `docs/profiles.md` |
| `src/config.mjs`, `src/setup.mjs` (`npm run setup`), `src/skills.mjs`, `skills.json` (the skills of the flow and their pin), `config.default.json`, `config.local.json` | `docs/settings.md` |
| `src/executors.mjs`, launch in `src/model.mjs`, `src/claude.mjs`, `src/doing.mjs`, `src/wording.mjs`, `src/summary.mjs`, `src/pick.mjs` | `docs/sessions.md`, `docs/extensions.md`, `docs/codex.md` |
| `src/external.mjs`, the `executors` setting, `examples/executors/`, `buildArgs` in `public/provider.js` | `docs/executors.md` |
| `src/codex-runtime.mjs`, `src/codex-history.mjs`, `src/session-id.mjs`, `public/provider.js`, `test/stub-codex.mjs` | `docs/codex.md` |
| Stage rules (`stagesOf`), PR, deliver, monitor, clean up, ticket review steps, `src/stagegit.mjs` | `docs/stages.md` |
| `src/rules.mjs`, prompts in `workflow.json`, `src/brief.mjs`, `public/swapbase.js`, `vault-template/` (the starter vault) | `docs/rules-page.md` |
| `src/mcp.mjs`, `src/mcp-tools.mjs`, `src/mcp-act.mjs`, `src/mcp-supervise.mjs`, `src/steps.mjs` (the step list), the `ruleLookup` of `src/rules.mjs`, `POST /mcp` | `docs/mcp.md` |
| `src/taskboard.mjs`, the Tasks page, task panel, bulk bar, forms in `public/app.js` | `docs/tasks-page.md` |
| Any test, stub or fixture in `test/` | `docs/testing.md` |

## UI rules

Read [Interface guide](docs/design.md) and [Board QA](docs/board-qa.md) for UI changes. Each new screen follows these rules.

- **First screen:** now, next, needs you, open work. All other detail sits behind a tab or a click.
- **One line per item.** One-line text shows words only: the markers `#ai`, `[DEV]`, `✅ date`, `**`, backticks are stripped.
- **Clickable looks clickable:** a button, or a row with `›` and a hover.
- **Colour carries meaning:** violet box = next step, amber = needs you, green = done, red = stalled. A state is always a word in a box.
- **Words on screen:** short plain sentences, common words, no idioms or slang. Many users do not read English as a first language.

## Running

`npm start` runs `node --watch src/server.mjs`: the server restarts by itself when a file under `src/` changes, for example when the queue brings in an agent's commit. Without it the page (read from disk on every load) and the server (code loaded at start) drift apart. The queue runs survive a restart (`data/queue.json`). The running tool (default port 4777) runs from the main checkout. Code in a feature worktree is live only after its branch is merged there.

## Testing

Port 4777 (the default) is the user's running tool on the real vault. Test on a scratch copy:

```bash
S=<scratch dir>   # holds vault/ (copied notes), data/, projects/ (git repos for sessions), sessions/, codex/sessions/, state.json, plugins/
STUB_STATE=$S/state.json LYNCEUS_CLAUDE=$PWD/test/stub-claude.mjs LYNCEUS_POLL=1000 \
LYNCEUS_CONFIG_LOCAL=$S/none.json LYNCEUS_PORT=4778 LYNCEUS_VAULT=$S/vault LYNCEUS_DATA=$S/data LYNCEUS_PLUGINS=$S/plugins LYNCEUS_PLUGIN_STAGING=$S/staging LYNCEUS_PLUGIN_MANAGED=$S/managed \
LYNCEUS_PROJECTS=$S/projects LYNCEUS_SESSIONS=$S/sessions LYNCEUS_USAGE_DIR=$S/usage \
CODEX_HOME=$S/codex LYNCEUS_CODEX_SESSIONS=$S/codex/sessions node src/server.mjs
```

- If 4778 is busy, choose an unused loopback port and use it throughout the check. Keep the child process handle or PID from startup. Confirm that child owns the listener before testing or stopping it. If startup failed, leave the existing listener alone. Never stop a server by port or process name alone.
- Set `LYNCEUS_PROJECTS` to a scratch folder for every test start: the stub writes files and commits only there. A real `claude --bg` session costs money and acts in a repo; never start one in a test. One exception: the "Answer the agent" test, with real haiku sessions in an empty trusted scratch folder (`docs/testing.md`).
- Never run a real plugin job in a test, and never in the scratch server without the user's OK; use the fixtures and stubs.
- Set `LYNCEUS_PLUGINS` to a scratch folder for every test start (a copy of `test/fixtures/plugins`, or a missing folder). Never point it at the repo's own `plugins/`: a plugin there runs by its schedule and writes into the vault.
- Tests: `npm test`, or `node --test test/<name>.test.mjs`. How each area is tested: `docs/testing.md`.
- **POST with curl** needs `-H 'content-type: application/json' -H 'origin: http://localhost:4778'`.
- **A UI change** is checked in Chrome with real clicks on port 4778. A tab keeps the old JS until it is reloaded. Chrome opens at most 6 connections per host, and each open tab of the tool keeps one for `/api/events`: with old tabs open, requests to `localhost:4778` hang. Then use `http://127.0.0.1:4778` (its own pool) or close the old tabs.

A change is done when: `node --check` passes on every changed file, `npm test` passes, the scratch copy shows the change working in the browser, the browser console is empty, and `docs/decisions.md` has the decision if one was made.
