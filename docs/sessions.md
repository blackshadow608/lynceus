# Sessions and `claude -p`

How `claude -p` is used, with the two exceptions that run by themselves. Describes `src/claude.mjs`, `src/doing.mjs`, `src/wording.mjs`, `src/summary.mjs`, `src/pick.mjs`. The rules for start, stop and key presses are in CLAUDE.md; the code is in `src/live.mjs`, `src/reply.mjs`, `src/screen.mjs`. Screen, reply and stop reach a session's own provider through the dispatcher in `src/executors.mjs` (`screenFor`, `replyFor`, `stopFor`): it reads the provider from the session id (`sessionIdentity` of `src/session-id.mjs`) and calls that provider's own capability, never Claude's by default, so an id whose provider is unknown or missing a capability is refused instead of guessed.

- **Model prompts using `claude -p` run only through `askJson`** in `src/claude.mjs` (no tools, `--safe-mode`, no saved session, JSON out), one call at a time (one shared queue inside `askJson`). Its uses:
- **"What is it doing?"** (`src/doing.mjs`), only from a click on a session: 2 to 3 plain lines about the session from its log, kept in the `summaries` table by the size of the log.
- **"Check with AI"** (`src/wording.mjs`, `POST /api/check`), only from a click in the new-task form or the task panel's text edit; haiku (`wording.model` in `workflow.json`, `null` turns it off), budget $0.10, 90 s, nothing cached. Form: it sends the task words and owner, the picker's notes (path, title, `**Problem:**` / `**Goal:**` line), the folders of `repoFolders`, and a numbered list of open tasks, open tickets and tasks done in the last 30 days; it returns `{ line, doneWhen, note, repo, why, similar }`. The server checks `note`, `repo` and each `similar` number against the lists it sent: an unknown one is shown as an error and not used. Panel: words only (no lists). "Try again" sends every earlier answer with my note. Each part has its own Accept, which only fills the form; nothing is written until Save. The page shows "waiting for N calls" from `GET /api/ai-queue` (`pendingCalls` in `src/claude.mjs`).
- **Two exceptions run `claude -p` by themselves**, kept in `data/` by a hash of their input:
- the feature summary (`src/summary.mjs`): reads the plan file when a feature page is opened and the file changed;
- the model pick (`src/pick.mjs`): haiku reads a ready task or ticket and picks the model and effort of its session, when a feature or queue page shows it, when the start form of a Tasks page row opens, when the MCP call `do start_item` starts it, or just before the queue starts it. A `model:` / `effort:` sub-line under the task (`**Model:**` / `**Effort:**` in a ticket) wins and skips the call; this holds for the research session of an item too (`staged` in `src/model.mjs` keeps the whole note of the item, source `note`, and the Queue page and the start form show it). With no such line the research session is picked by haiku, never opus (`SYSTEM` in `src/pick.mjs`). Settings: `run` in `workflow.json`.
- **Through MCP** (`docs/mcp.md`): `job summary_rebuild` runs "Build again" of a feature summary (one call); `do start_item` waits for the model pick as above. No read or note tool of the MCP starts a call.

A session of another provider (an external executor, `docs/executors.md`) runs no `claude -p` call at all: it has no model pick, no feature summary of its own and no usage meter here. `src/live.mjs` routes every state lookup (`liveOf`, `agentOf`, `agentByPrefix`) by the session id's own provider, so only a bare id is looked up in Claude's list.

## Repository guide sessions

[Rules](rules-page.md#workflow-guides) submits the preview and an explicit provider to the existing same-origin `POST /api/start`. The MCP guide tools call the same `startSession`. Before provider inference or duplicate checks, `guideLaunch` checks the guide, the selected provider (`claude` or `codex`), membership in the main checkout list and the Git root. It rebuilds the preview and refuses a changed folder, prompt, item or key. No ticket, saved estimate, model pick or provider fallback applies. The selected adapter uses its own model and effort settings. Codex follows the [app-server turn path](codex.md).

Both adapters record `runs.feature_key` as `repo:<repo>`, with a distinct item for each guide. This keeps the session out of unrelated feature worktrees and prevents a second start of the same open guide even across providers. A read of Rules or MCP discovery only prepares data.

When both profile files supply settings, the prompt names the repository file and limits the local file to the inherited keys. See [Repo profiles](profiles.md).

## Read-only Claude Code probes

These named exceptions use CLI protocols that the model prompt queue cannot represent. They must never send a user prompt or start a model turn.

- `src/usage.mjs` reads the built-in `/usage` command for the header on startup, periodically and on refresh.
- `src/provider-health.mjs` checks `/usage` in safe mode without tools or persistence. It rejects a response that reports a turn or a cost.
- `src/claude-catalog.mjs` sends only the stream initialization control request. It reads supported aliases and effort settings without submitting a conversation.

The last two probes may run concurrently inside the time-limited diagnostics child so a stalled catalog does not hide usage. Board and MCP requests share a single pending diagnostic run. Model prompts still use the serialized queue.

## Launch adapters

`startSession` in `src/model.mjs` owns shared checks and task claims. `src/executors.mjs` selects the launch adapter and applies the same queue restrictions to readiness and dispatch. Claude and Codex support queued starts. External executors remain manual. See [Extending Lynceus](extensions.md) for the adapter contract and lifecycle checklist.

## Provider readiness before a session starts

`preflightFor({ provider, dir })` in `src/preflight.mjs` is a separate, fast, per-folder check, not the deep on-demand diagnostics above: no `claude -p`, no `/usage`, no model or effort catalog, no network, no `fork`. It answers rows shaped like `src/provider-health.mjs` (`{ name, status, message, fix }`, `status` one of `pass`, `fail`, `warn`, `skip`), plus `{ ok, blocked, checks }`. Claude and Codex only; any other provider (an external executor, which this tool cannot observe at all, `docs/executors.md`) gets `{ ok: true, blocked: false, checks: [] }`.

Three rows per provider, in order:

1. **CLI** — Run `--version` with the configured provider. A recognizable version passes. A missing or non-executable command or a nonzero exit blocks launch. An unfamiliar successful response or a timeout warns.
2. **Sign-in** — After a CLI pass, check `claude auth status --json` for a boolean `loggedIn` or `codex login status` for “Logged in” or “Not logged in”. Only an explicit negative blocks launch. A timeout or an unreadable answer warns, including a missing JSON field or a Codex error with no sign-in result. Skip sign-in if the CLI check did not pass.
3. **Folder trust** — Claude reads `projects[<folder>].hasTrustDialogAccepted` in `~/.claude.json`. True passes and false blocks. Codex reads `projects[<folder>].trust_level` from `config.toml` in `CODEX_HOME` or `~/.codex`. The string `trusted` passes and any other string blocks. Missing records, invalid input and an unavailable parser warn. Neither check writes to the file or grants trust.

For Codex, `src/codex-trust.py` reads the whole document with Python’s standard `tomllib`. This handles quoted and escaped keys, dotted keys, inline tables, multiline strings and Unicode escapes. Text inside instructions cannot set trust. The helper returns only the decision for the requested folder and its aliases. All eligible interpreters share one second. The last available interpreter gets the remaining time. The helper uses `-I -S` to isolate imports. See [Python selection](settings.md#python-for-profiles).

Both the readiness route and launch reject a missing or blank folder before resolving a path. They check the requested directory and its real path under the home or projects folder. A feature with worktrees must also stay inside its listed worktree. A declined trust record for the requested path or the resolved folder takes precedence over an acceptance. Launch rereads the feature’s worktrees after readiness and again after asynchronous preparation. It refuses a changed link or a folder outside the current assignment.

The two commands share a five-second budget, with at most four seconds each. Overlapping checks for the same provider and executable share the commands and cache their results for 60 seconds. Each request reads trust afresh for its own folder.

The server resolves the executable from the real launch folder before checking it. Relative paths, relative PATH entries and empty PATH entries can select a checkout’s own code. An absolute path or a link into that folder also counts as local. A recorded refusal skips local probes and blocks launch. If Codex cannot read or parse an existing trust file, the server skips local probes and warns. A missing record still allows the probes and warns. Use an absolute path to a trusted CLI outside unfamiliar checkouts.

Readiness, model validation and dispatch invoke the selected absolute command name. This preserves the name a symlink passes to a CLI dispatcher. A missing command fails without searching again from the temporary probe folder. Cache entries include the command name and the resolved target’s path, device, inode and change time. A replacement or a redirected link during preparation requires a new start.

Launch reads folder trust again after preparation. Codex also checks after model lookup, after the account reply and before sending the turn. A new refusal stops the next step, even when the form showed a pass. For a queued turn the server refreshes writers after reading trust. It checks the folder, executable and task last. They send no extra version or login commands.

**Where it is called.** `POST /api/preflight` in `posts` of `src/server.mjs` (it runs commands, so a POST, like `POST /api/health`): body `{ provider, dir }`, answer `{ ok, blocked, checks }`; it refuses a provider this install does not offer and a folder that is not one `launch()` would accept (home folder or `projectsDir`, existing, a directory — it has no `key`, so it cannot repeat the worktree-ownership check). `launch()` in `src/model.mjs` calls the same module itself, after the worktree check and before the session starts, and throws on any `fail` row with that row's name, message and fix in one sentence (`<Provider> is not ready in this folder: …`); a `warn` never throws, and `dryRun` runs no check at all. Because the refusal lives in `launch()`, not behind a server gate, the page button, MCP `do` (through `asButton`, which turns the same error into the tool's refusal text) and the queue (`startNext`'s catch in `src/queue.mjs`, which pauses the run with that reason) all share it.

**Where it shows.** Without a folder the form shows **Blocked**, skips readiness and disables Start and the terminal command. You can still copy the prompt. With a folder the start form checks Claude or Codex when it opens and whenever the agent or folder changes. External executors skip the request and show no box. Above the prompt, “Checking…” gives way to one green line if all three checks pass. Otherwise the box lists the checks and fixes. An amber “Unverified” warning allows a start, including when the request fails. A red “Blocked” result disables **Start in the background**. Both copy actions remain available.

`watchPreflight` in `public/app.js` checks the restored draft’s folder and accepts only the latest reply for the current form. Loading or saving Codex model choices cannot clear a readiness block. The server still checks every launch.

The sidebar uses the same safe-mode Claude probe and response validation as diagnostics. See [usage providers](usage-providers.md) for intervals, optional collectors, error states and adding another adapter.

Delivery, monitoring and cleanup forms recheck the current feature offer before dispatch. A stale form receives a conflict if a workflow edit or lost evidence has withdrawn the step. The check reads without recording a visit or building a summary.
