# Codex

What Lynceus does with OpenAI Codex sessions today. Describes `src/codex-runtime.mjs`, `src/codex-history.mjs`, `src/session-id.mjs`, `src/session-files.mjs`, `public/provider.js`, `test/stub-codex.mjs`. Facts are from the code; "not clear from the code" marks a gap.

## Estimate a feature

Open a feature and choose **Estimate with Codex**. Inspect the items, then choose **Run batch estimate**. This explicitly sends task and ticket text and stage objectives to Codex and consumes account usage. Reading the board does not start a Codex estimate. The evaluator is GPT-6.2 Sol with low reasoning effort. It runs in an empty temporary folder with a read-only sandbox. Its structured response must contain one supported model and effort pair for every requested item.

The app caches recommendations under its local data directory, keyed by feature, item and source text. A saved manual Codex choice takes priority, followed by explicit note settings, then a recommendation, then the existing defaults. **Reset choice** clears the vault override and cached record for the current text. Estimate again to get a new recommendation. Changing the dropdown alone affects one launch. Estimates cover manual tasks, tickets, planning, ticket review, code review, opening a PR, delivery, monitoring and cleanup. The queue routes a ticket to Claude or Codex by its own `**Provider:**` line (`docs/data-and-queue-runs.md`, "Mixed queue"); review the selected provider before running the queue.

## Usage

Header percentages show remaining capacity. Click a provider to inspect window reset times, data age and local session and token counts. Lynceus requests Codex account windows from `account/rateLimits/read` when the server starts and every five minutes. Open the usage panel or choose **Refresh** to request an update, subject to a 30-second cooldown. After a successful read, failures retain the previous observation until reset, including on legacy clients. Only unidentified clients without a prior account reading may fall back to rollout logs. See [usage providers](usage-providers.md). An available weekly window does not imply a five-hour allowance. Some accounts only report a weekly window. Missing data is distinct from zero remaining. Counts are limited to indexed sessions. A percentage does not establish a fixed token budget, so a remaining token count may be unavailable.

## What it does

- **Repository guides.** On [Rules](rules-page.md#workflow-guides), explicitly select Codex to start a guide with the normal app-server adapter. The MCP guide tools require `provider: "codex"` for the same choice. A guide has no ticket or automatic provider.

- **Start:** a ticket with a `**Provider:** codex` line (read in `src/vault.mjs`, `note.provider`) is started with Codex. `launch()` in `src/model.mjs` accepts the provider `claude` (default) or `codex`; any other value is refused.
- **Mixed queues.** Set `**Provider:** codex` on a ticket, then check its model and effort on Queue. Choose **Answer the agent** on the running item for a pending request. Only the original connection can accept an answer. After a restart, the queue checks the original turn’s result before moving on. See [queue recovery](data-and-queue-runs.md). External executors remain manual and unknown providers are blocked.
- **Start form:** `startForm` in `public/app.js` shows "Start a Codex session". The ticket form lets you choose Claude Code or Codex for one manual launch. Switching keeps separate prompt, extra instructions, model and effort drafts until the form closes. It leaves the ticket and queue unchanged. Empty model and effort use Codex settings; no skills list, no usage warning. The command preview is `codex --model <m> -c model_reasoning_effort="<e>" -- <prompt>`.
- **Prompt:** `promptFor(provider, text)` in `public/provider.js` (used by the form, `launch()` and the page): for Codex it replaces a first line `/implement …` with a plain instruction (implement the acceptance criteria, work branch, do not push, update the ticket file, set Status to done, or record why blocked). Claude text is not changed.
- **Model and effort in the start form:** `startRun(kind, run, runDefault)` in `public/provider.js`, one rule for the page's form and the step list (`src/steps.mjs`): a Codex item keeps its own model and effort (empty = Codex settings), a planning session keeps the user's own, every other start takes the item's pick, else the run default.
- **Model check** — With a model or effort, an actual launch asks `codexModels(executable)` for the CLI selected by readiness. The server caches the catalog for 60 seconds by absolute command name and resolved file identity. Probes, catalog and launch preserve the CLI symlink name. After model lookup, a changed executable or newly declined folder stops the launch before a session opens. The form’s general catalog cannot validate a different checkout’s CLI.
- **One session per item:** the same rule as for Claude. A saved Codex run whose outcome is `unknown` (no turn id, or the last turn of its log is not completed / failed / interrupted) blocks a new start: "A previous Codex launch for this item has an unknown outcome. Inspect its session before retrying."
- **Run and claim:** `startCodexTurn()` in `src/executors.mjs` saves the run (`addRun`) when the thread starts and its turn id (`updateRunTurn`) when the turn starts. A task line given as `claim` is set to doing after the start.
- **Dry run** — `launch()` with `dryRun` returns `{ cwd, command: 'codex', args }` without probing the CLI, reading the catalog or starting a turn. Model and effort arguments are included as supplied. The preview does not certify that the CLI supports them.

## How it talks to Codex

- `startCodex` in `src/codex-runtime.mjs` runs `<codexBin> app-server --listen stdio://` in the project folder, one process per started turn, JSON lines on stdio (`connect`). Calls: `initialize`, `account/read`, `thread/start`, `turn/start`; each call has a 30 s time limit.
- After `account/read` the server checks trust before `thread/start`. After thread setup it reads trust again. For a queued turn it then refreshes the writer list, excluding the new thread, before the final launch checks and `turn/start`. A refusal closes the connection without sending the prompt. After restoring trust you can retry the same item.
- No login (`requiresOpenaiAuth` and no account): "Sign in with codex login before starting a Codex session."
- The project folder must be an absolute path and the prompt not empty.
- **Only the process that started the turn is listened to.** Another app-server may read the same rollout and report an active turn as interrupted; its events do not count. When the connection closes before the turn ended, the session is `lost` (agent state `unknown`).
- `codexLive(id)` gives `agent`: `working`, `waiting` (a pending request or a waiting flag), `stopped` (an outcome: completed, failed, interrupted) or `unknown`. `canStop` and `canReply` are true only while this tool owns the open turn. A Codex session this tool did not start has `kind: 'external'` and no actions.
- `src/live.mjs` (`liveOf`, `agentOf`) sends ids that start with `codex:` to this module directly. Screen, reply and stop (`src/server.mjs` `/api/screen`, `/api/reply`, `/api/stop`, and the MCP tools) go through the session-control dispatcher of `src/executors.mjs` (`screenFor`, `replyFor`, `stopFor`), which reads the provider from the id (`sessionIdentity` of `src/session-id.mjs`) and calls Codex's own capability (`codexRequest`, `codexRespond`, `codexStop`) for a `codex:` id.

## Stop and answer

- **Stop:** `codexStop` sends `turn/interrupt` for the turn id the page showed; refused when the turn is not the open one.
- **Answer:** `codexRequest` returns the first pending request (`GET /api/screen`); `codexRespond` answers it (`POST /api/reply`). The page shows a dialog with buttons and answer boxes (`public/app.js`, `data-codex-decision`, `data-codex-question`).
- Request kinds handled: command approval and file change approval (decisions `accept`, `decline`, `cancel`, cut to what Codex offers; `accept` is dropped when the request names nothing to accept), permissions approval (only `accept` and `decline`) and `item/tool/requestUserInput` (questions, with options, "other", secret). Any other request is rejected with "This client cannot handle this request."
- A reply is refused when the request changed or was answered (`token` is new for each view, also when a file patch changes), when the turn id differs, or when an answer is empty, over 8000 characters or not one of the listed options.

## Session ids and history

- Id of a Codex session in Lynceus: `codex:<thread id>` (`src/session-id.mjs`: `sessionKey`, `sessionIdentity`). Claude ids stay bare, so saved links, runs and queue state keep working. A short id prefix match works for Claude ids only.
- Logs: `src/session-files.mjs` reads rollout files (`*.jsonl`, a UUID in the name) under `config.codexSessions` (dated folders) and `config.codexArchivedSessions`. `src/events.mjs` watches both folders (also when created later).
- `parseSession` in `src/sessions.mjs` calls `parseCodexSession` (`src/codex-history.mjs`). It builds the same summary as for Claude: actions (edit, command, MCP tool, web search), files written and read (at most 500), vault notes mentioned, PR links, `::signal` lines from replies (the last 40), the reply text (at most 20000 characters) and `codexTurn` (`{ id, status }`: completed, failed, interrupted, unknown).
- `src/store.mjs` keeps a gzip copy of a quiet session in `data/raw-codex/<thread id>.jsonl.gz`, so history outlives Codex's own cleanup.
- Herdr: "Open in Herdr" is not offered for Codex (`src/herdr.mjs` refuses: "Open this Codex session in Lynceus."). The page shows no `claude attach` hint for it.
- Links of a Codex session to features: it is linked by the notes it read or wrote; a file it only read counts as a reason (`src/model.mjs`, `STRONG` list).

## Settings

| What | Env var | `config.local.json` key | Default |
| --- | --- | --- | --- |
| Codex CLI | `LYNCEUS_CODEX` | `codexBin` | `codex` |
| Codex home | `CODEX_HOME` | none | `~/.codex` |
| Sessions folder | `LYNCEUS_CODEX_SESSIONS` | `codexSessions` | `<codex home>/sessions` |
| Archive folder | `LYNCEUS_CODEX_ARCHIVED_SESSIONS` | `codexArchivedSessions` | `archived_sessions` beside the sessions folder |

`src/config.mjs` reads them. The env var wins over the `config.local.json` key. `workflow.json` has no Codex setting.

## Testing

- `test/stub-codex.mjs` is a local stand-in for `codex app-server` (set `LYNCEUS_CODEX=<path to it>`). Words in the prompt choose a mode: `[stub:input]`, `[stub:approval]`, `[stub:patch]`, `[stub:slow]`, `[stub:disconnect]`, `[stub:lost-start]`, `[stub:fail-start]`; `STUB_CODEX_MODE` sets the mode too. Other env vars: `STUB_CODEX_MS` (time to finish, default 500 ms), `STUB_CODEX_MODEL_FAIL`, `STUB_CODEX_NO_LOGIN`. With `LYNCEUS_CODEX_SESSIONS` set to a scratch folder under a temp dir it writes a rollout file. A normal prompt that names a `Ticket file:` in the scratch vault completes that ticket and commits one file in the scratch projects folder (`LYNCEUS_PROJECTS`, `LYNCEUS_VAULT` must be set).
- Fixtures: `test/fixtures/codex/` (`rollout-terminal.jsonl`, `rollout-failed.jsonl`, `protocol.json`).
- `test/preflight.test.mjs` checks launch readiness and folder-specific executable paths. `test/queue-mixed-provider.test.mjs` and `test/board-integrity.test.mjs` cover writer checks, pending input, interruption and restart with the stub.
- A real Codex start costs money and acts in a repo: use the stub, and set `LYNCEUS_PROJECTS` to a scratch folder.

Authentication failures from both ChatGPT and Codex accounts suppress rollout fallback through failed retries. An account reply containing only model buckets shows no account allowance.
