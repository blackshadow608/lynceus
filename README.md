# Lynceus

**Installing from a link?** Users and agents should follow [INSTALL.md](INSTALL.md) first. It covers the background board, built-in skills, MCP connection and project setup for Codex and Claude Code.

A local board for agent work. For each feature it shows the stage, the plan, the tickets, what is done and what is left, the decisions and the agent sessions. It writes small edits to your Markdown notes (tick a task, answer a question) and starts Claude Code and Codex sessions individually or in a queue in the feature worktree.

It runs on your machine, reads your notes and your session logs, and has no dependencies beyond Node.

![Board with filters, failed checks and task progress](docs/images/board.png)

Press `/` to search features. Open a card to see the next action, pending checks and work history. **More** holds secondary actions. Select a provider in the sidebar for usage details. On small screens the navigation moves above the workspace and shows the five-hour limits. Open either meter for the weekly view.

[Feature page preview](docs/images/feature-page.png) · [Interface guide](docs/design.md) · [Browser checks](docs/board-qa.md)

## What you need

- **Node 24** or newer.
- **Codex or Claude Code** for agent work. Sign into the client you use. Claude-specific features need Claude Code.
- **git**.
- Optional:
  - `gh`, for the pull request steps.
  - Python 3.11 or newer, to read repo profiles (without it the tool uses its defaults and says so).
  - [Obsidian](https://obsidian.md) with the community plugin **Tasks**, to use the task views of the starter notes (`Tasks/Dashboard.md`, `Backlog.md`, `Done.md`). The tool itself needs only the Markdown files.
  - Herdr (a terminal workspace manager), for the "Open in Herdr" button (without it the button says "herdr is not installed.").

## Install

```bash
git clone https://github.com/blackshadow608/lynceus && cd lynceus
npm run setup     # five questions, then the files it made and the steps left to do by hand
npm run doctor    # one line per check, each with its fix
npm run board:start  # use npm start for foreground development
npm run board:check  # verify the running checkout and projects
```

`npm run setup` asks for the notes folder (the "vault"), your projects folder, a branch prefix, an editor command and a port. Enter keeps the value shown. It writes `config.local.json` (ignored by git) and copies the starter notes (`vault-template/`) into the notes folder: it never overwrites a file that exists, and it lists what it skipped. After a yes it also installs the skills the flow calls into `~/.claude/skills` (see "Skills"). It shows, and does not run, the MCP registration, the allow rules and the pointer text for your global Claude instructions. You can run it again to change an answer.

With the board running, click a usage meter and choose **Check dependencies**. You can also run `npm run health` in another terminal. It checks the board, MCP, vault, tools, provider accounts, usage windows, model settings and recent log samples. See [on-demand checks](docs/testing.md#on-demand-dependency-checks).

For a new board without third-party downloads use `npm run setup -- --vault ~/notes --projects ~/projects --skills no --yes` (flags in `docs/settings.md`).

A setup made before the tool was called Lynceus: the steps to move it are in `docs/moving.md`.

## Updating a stable copy

Keep your everyday checkout separate from development. Stop the server after active sessions finish, then run `npm run update:stable` in the stable checkout and restart with `npm start`. This selects the newest stable version tag on the origin's main history. Use `npm run update:stable -- v0.2.0` for a specific version. Use `npm run rollback` to return to the preceding checkout without a network connection. These commands switch code only. Local settings, data and the external notes folder stay in place. They do not migrate notes or undo database changes. See [release checks and first upgrade](docs/releases.md).

## Work with your agent

[Connect Codex or Claude Code](docs/agent-skills.md) and try the four built-in skills for board status, feature work from plan to closed, project setup and queue retrospectives. To use the guides directly, expand a repository on **Rules → Repo profiles**. Choose a provider before starting a separate session.

## Your first feature

1. Open the board and press **New feature**. Pick the repo (a folder under your projects folder) and give a name. The tool writes one note, `Plans/<repo>/<name>.md`, and makes a git worktree for the feature beside the repo.
2. **Plan.** On the feature page press **New planning session**. Discuss the plan with Claude. The decisions go into the feature note.
3. **Spec.** In the planning session run `/to-spec`. It writes `spec.md` next to the feature note.
4. **Tickets.** Run `/to-tickets`. It writes one file per ticket under `issues/`. Press **Review tickets** to have two reviewers check them before the build.
5. **Build.** Open the queue of the feature and start it. Each ticket runs in its own session in the worktree (`/implement`); after each one the tool runs the repo's checks.
6. **Review.** Add a review round and press **Fix all**, or let the review session write the round. Repeat until a round has no open comment.
7. **Deliver.** **Open PR** (with `gh`) or merge the feature branch yourself. The tool never merges into your main branch.
8. **Done.** Run the cleanup list and press **Close feature**.

The notes it reads and writes follow the rules in `Workflow/` of the starter notes. The Rules page of the tool shows them.

## What the tool writes, and where

- **Notes:** one exact-line edit per click or per MCP call of the same button. The line is found by its full text; if it changed or is twice in the note, nothing is written. The other writes (a new feature note, a review round, close feature) and their refusals are listed in `docs/writes.md`.
- **Refused notes:** `Workflow/`, `Tasks/Dashboard.md`, `Tasks/Backlog.md`, `Tasks/Done.md`, `Tasks/Activity log.md` and `Tasks/generated/` are never written.
- **`data/`:** a SQLite file, the queue (`data/queue.json`), locks and caches. The notes stay the truth.
- **Git:** a worktree is made or removed only from a click. The tool itself never pushes and never merges into your main branch; the sessions you start commit (and push, when the repo's rules say so).
- **Outside the repo and the notes folder:** optional third-party skills in `~/.claude/skills` after confirmation. The separate `skills:link` command links the built-in skills for your chosen client.

## What costs money

- **Claude Code sessions** you start: planning, ticket review, each build item, review, fix, deliver. A session starts only from a click on a form that shows the folder and the full prompt (or from the MCP call of the same button).
- **Small `claude -p` calls** (haiku, no tools): the summary of a feature, the model pick for a ticket, "What is it doing?" for a session, "Check with AI" for a task line. Two run by themselves: the feature summary and the model pick (`docs/sessions.md`).
- **Turn the summaries off:** set `"summaryModel": null` in `config.local.json`. A `model:` and `effort:` line in a ticket skips the model pick for it; `run.picker` in `workflow.json` set to `null` turns the pick off.

Reading a page never starts a session.

## Skills

The flow calls skills from [mattpocock/skills](https://github.com/mattpocock/skills) (MIT): `to-spec`, `to-tickets`, `implement`, `code-review`, `tdd`, `grilling`, `handoff` and the skills they call. The repo holds no copy. Setup downloads them at the commit named in `skills.json` into `~/.claude/skills`, only after a yes, and asks before it replaces a skill you already have.

## MCP

The tool has an MCP endpoint (`POST /mcp`) so a Claude Code or Codex session can read the board and drive a feature. Setup shows the registration command; `docs/mcp.md` lists the tools.

## Plugins and external agents

Open **Plugins → Manage** to install a local package. Put a copy in `plugin-staging/<name>/`, then review the note, schedule and permissions. Installation leaves it disabled. Enable it when you are ready for a scheduled run. Disabling or removing a managed plugin keeps its note. Files placed directly under `plugins/` can run immediately.

- [Isolated WebAssembly example](examples/plugins/wasm-shout) uses a built-in page. It can replace its own note and requests permission to read it first.
- [Trusted task example](examples/plugins/example-tasks) runs a local command with your privileges. Choose `builtin:tasks` for checkboxes or `builtin:view` for plain text. A custom JavaScript page has access to the board.
- [External executors](docs/executors.md) are trusted local commands registered in `config.local.json`. Restart after editing the list. Choose the agent in the launch form or set the ticket's **Provider** for MCP. Sessions shows the saved launch. Use the executor itself for live controls.

See [Extending Lynceus](docs/extensions.md) for the developer guide and [Plugins](docs/plugins.md) for permissions and limits.

## Repo profiles

A repo can tell the tool its base branch, its worktree setup, its checks, how it opens PRs and how it merges. Set shared keys in `docs/agents/delivery.toml`. For a third-party checkout, keep your settings in `profiles/<repo>.toml` inside Lynceus. Each explicit repository key wins, then local keys fill gaps, then defaults apply. Open **Rules → Repo profiles** to inspect values and sources. This repo's own `docs/agents/delivery.toml` is the example; the keys are in `docs/profiles.md`.

## Codex (experimental)

Choose Claude Code or Codex on a ticket’s start form. The choice applies to that session only. The queue reads each ticket’s `**Provider:**` field. Set it to `codex` for Codex through `codex app-server`, or leave it out for Claude Code. Check the provider, model and effort on the Queue page before starting a batch. Claude Code is the main path; Codex support is experimental (`docs/codex.md`).

## Platforms

macOS and Linux. Windows is not supported. Checked by hand: Linux (Debian 12 in a container, Node 24, Python 3.11, 2026-12-12): setup with flags, the doctor, the server on the starter vault with a stub Claude, a session started through the start form's route, the Board, Tasks, Queue, Rules, Plugins, Sessions and feature pages in Chrome with an empty console; not checked on Linux: a real `claude` or Codex session, the key presses of "Answer the agent" (a pty, tested against the stub only) and the file manager button (`xdg-open`, tested against a stub). macOS (macOS 27, Node 26, 2026-12-12): a copy of the tracked files with an empty home folder and no `claude` on the PATH (the stub Claude by `LYNCEUS_CLAUDE`): setup with typed answers (a new notes folder, a projects folder with one git repo), the doctor, setup again with the skills from a local copy of the pinned upstream, the server, and in Chrome the board with the example feature, "New feature" with its worktree, the start form and one stub session through it, the Tasks, Queue, Rules, Plugins and Sessions pages, the example plugin run once, an empty console (Python 3.14 for the profile loader; Python 3.9 only: the doctor's warning); not checked on macOS in this walk: a real `claude` or Codex session, the key presses of "Answer the agent" and the "Show in folder" button.

## Develop

`CLAUDE.md` holds the rules of the repo and a table of the docs file to read before you change an area. Decisions and their reasons are in `docs/decisions.md`. Tests run with `npm test` (Node's built-in runner, no network, no real `~/.claude`); `sh test/linux.sh` runs them in a Linux container, and CI runs them on macOS and Ubuntu. Test on a scratch copy, never on your own notes: the recipe is in `CLAUDE.md` under "Testing".

## Licence

MIT, see `LICENSE`.
