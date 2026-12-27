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

`startSession` in `src/model.mjs` owns shared checks and task claims. `src/executors.mjs` selects the launch adapter and applies the same queue restrictions to readiness and dispatch. Only Claude supports queued starts. See [Extending Lynceus](extensions.md) for the adapter contract and lifecycle checklist.

The sidebar uses the same safe-mode Claude probe and response validation as diagnostics. See [usage providers](usage-providers.md) for intervals, optional collectors, error states and adding another adapter.
