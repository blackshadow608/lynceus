# Settings

`src/config.mjs` builds `config` from three layers, the last wins:

1. `config.default.json`: tracked, general values only. No vault, no editor, no loader path, no absolute path, no host name (a test checks it).
2. `config.local.json`: the user's own values, gitignored. A missing file is not an error: the server starts on the defaults. Merge is key by key; an object key (`profile`, `worktreeSetup`) merges one level deep. A key the code does not read is ignored. `LYNCEUS_CONFIG_LOCAL=<file>` names another file (tests).
3. `LYNCEUS_*` variables (a test copy, a scratch server; see `CLAUDE.md` "Testing").

`mergeSettings`, `readSettings` and `buildConfig({ dir, env })` are pure and tested on temp files (`test/config.test.mjs`).

| Key | Default | Env var |
| --- | --- | --- |
| `port` | `4777` | `LYNCEUS_PORT` |
| `vault` | none | `LYNCEUS_VAULT` |
| `claudeProjects` (Claude sessions) | `~/.claude/projects` | `LYNCEUS_SESSIONS` |
| `projectsDir` | `~/projects` | `LYNCEUS_PROJECTS` |
| `pluginsDir` | `plugins/` of the repo | `LYNCEUS_PLUGINS` |
| `editor` | none | none |
| `summaryModel` | `haiku` (`null` = off) | none |
| `archive` | `true` | `LYNCEUS_ARCHIVE` |
| `branchPrefix` | `""` | none |
| `ticketKey`, `ticketKeyExample` | `[A-Z][A-Z0-9]+-\d+`, `ABC-123` | none |
| `profile.python` | none: the first Python 3.11 or newer on the PATH | none |
| `profile.loader`, `profile.dir` | `profile-loader/delivery_config.py`, `profiles/` of the repo | `LYNCEUS_PROFILES` (dir) |
| `rulesEntries` | none | none |
| `executors` (external agents, `docs/executors.md`) | none | none |
| `worktreeSetup`, `codex*` | none | see `docs/worktrees.md`, `docs/codex.md` |
| `workflows` (a repo's own stage sequence, `docs/stages.md`) | none: `stages` of `workflow.json` | none |

`~/` is expanded in every path key and variable.

For readiness and session launch, `LYNCEUS_CLAUDE` and `LYNCEUS_CODEX` (or `codexBin`) accept absolute paths, relative paths and bare command names. The server searches PATH in order for an executable file. Relative entries start from the real launch folder and an empty entry means that folder itself. This can select code from the checkout when the start form opens. The selected absolute command keeps its name when it is a symlink. Both the selected path and its resolved target count for locality and cache identity. Global operations such as account reads and the form’s general catalog use the server directory. Use an absolute path to a trusted CLI outside the checkout for one CLI everywhere.

## Setup command (`npm run setup`, `src/setup.mjs`)

Node built-ins only. It asks five questions on the terminal, in this order: notes folder (`vault`), projects folder (`projectsDir`), branch prefix (`branchPrefix`), editor command (`editor`), port (`port`). Each shows the current value (the local file over the defaults) in brackets; Enter keeps it; `none` clears the branch prefix or the editor. A wrong answer (a path that is a file, a port that is no whole number from 1 to 65535, a prefix with other signs than letters, digits, `.`, `_`, `/`, `-`) is asked again. It can be run again.

- **Flags:** `--vault`, `--projects`, `--branch-prefix`, `--editor`, `--port` each give one answer, and that question is not asked. `--yes` asks nothing and says yes to every yes/no question: an answer with no flag keeps its value, a missing notes folder is made. Without `--yes` a missing notes folder is asked about even when every value is a flag. Every flag is checked before the first question. A wrong flag value, an unknown flag, no vault with `--yes`, or input that ends before the last answer: one sentence on stderr, exit code 1, nothing written. A value that starts with `-` goes after `=` (`--branch-prefix=-x` is then refused as a prefix). `--help` prints the flags. A relative path is read from the folder the command was typed in (`INIT_CWD` of npm).
- **Settings:** `config.local.json`, or the file `LYNCEUS_CONFIG_LOCAL` names. It holds `vault` and only the asked keys that differ from `config.default.json` (a projects folder is compared after `~/` is expanded); an asked key equal to the default is removed; every other key of the file stays. The file is written (temp file, then rename) only when its text changes. A local file that is not valid JSON stops setup with a sentence.
- **Starter vault:** every file of `vault-template/` (dot files and files in dot folders left out) that is not in the vault yet; a path that exists (a file, a folder, a link) is skipped and listed, and `COPYFILE_EXCL` makes the copy fail rather than overwrite. A missing vault folder is made only after a yes (`--yes` counts); a no asks for the folder again (with `--vault`, it stops).
- **MCP setup** prints the Claude Code registration command and the Codex block for `~/.codex/config.toml` using the chosen port on `127.0.0.1`. The doctor suggests the same endpoint. Verify the running board before registration. It suggests 16 optional [allow rules](mcp.md#register-and-allow) for `~/.claude/settings.json`. These cover eight read tools (including `evidence`) and eight note tools. The eight tools that act, including `guide_setup` and `guide_retrospective`, `wait` and the read-only `setup_preview` stay out. Setup leaves registration and permissions to the user.
- **Optional references** include the pointer text for `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` (the `Workflow/README.md` of the vault; the issue tracker of `/to-spec`, `/to-tickets`, `/implement` and `/code-review` is local markdown in the vault, so no `/setup-matt-pocock-skills`; the spec is `Plans/<repo>/<feature>/spec.md` and the tickets are `Plans/<repo>/<feature>/issues/<NN>-<slug>.md` in place of upstream's `.scratch/<feature-slug>/…`, format F13, label = the `**Status:**` line; handoffs under `Handoffs/<repo>/` (P9)); a step "Skills missing" when a skill of `skills.json` is not in `~/.claude/skills`, with the command to try again; a step to make the projects folder when it is missing.
- **End:** a summary (made, skipped, the short name of each step by hand), then the diagnostic and startup commands. See [installation](../INSTALL.md) for the client and MCP checks.
- **Skills** are the only files setup can change outside the repo, settings file and vault. Setup writes to `~/.claude/skills` only with consent. See "Skills of the flow" below for `--skills yes|no` and `--existing keep|replace`. Passing `--yes` implies `--skills yes`.
- Tested in `test/setup.test.mjs` (`docs/testing.md`).

## Background board

`npm run board:start` checks the configured loopback port before spawning a detached Node server with the current environment. It appends output to `server.log` under the data directory. A matching instance is reused. `npm run board:check` only checks the running instance. Both verify root, vault, data directory and board setup. The launcher also checks the PID returned by `/api/runtime` against its own child. Neither command installs a login service. If recursive watching fails on an existing vault, the server compares Markdown metadata every three seconds after the previous scan completes. It skips hidden entries and symlinks. Partial scans are discarded and retried. Missing vaults still require a restart after setup. See [installation](../INSTALL.md) for stopping or restarting.

## Doctor command (`npm run doctor`, `src/doctor.mjs`)

Read-only, Node built-ins only. Starts no session and no `claude -p`. One line per check: `ok`, `missing`, `warning` or `info`, the thing, and the fix after ` — `. Exit code 1 when a `missing` line is there, else 0; the last line counts them. It uses the same settings as the server (`LYNCEUS_CONFIG_LOCAL`, `LYNCEUS_CLAUDE`, `LYNCEUS_GH`, `LYNCEUS_VAULT` and the others of `buildConfig`); a `config.local.json` that is not valid JSON is a `missing` line and the checks go on with the defaults.

- **missing:** Node (`engines` of `package.json`); the Claude command `config.claudeBin` (`LYNCEUS_CLAUDE`, else `claude` on the PATH; the line says which) and, by the help text of that same command, `--bg` (start in the background), `agents --json`, `stop`, `logs`, `attach` (one line each); `git`; `config.local.json`; the notes folder with `Workflow/README.md` and `Tasks/Inbox.md`; the projects folder.
- **warning:** `gh` (PR steps); Python 3.11 or newer (repo profiles; `profile.python`, else the candidates of `src/profile.mjs`); a skill of `skills.json` not in `~/.claude/skills` (a board step that calls it still runs, without the skill's procedure); no pointer to `Workflow/` in `~/.claude/CLAUDE.md` (`pointsTo` of `src/rules.mjs`); no `lynceus` entry in `mcpServers` of `~/.claude.json` or `~/.claude/settings.json` (the fix is the `claude mcp add` command).
- **info:** `codex`.
- Tested in `test/doctor.test.mjs` (`docs/testing.md`).

## Skills of the flow (`skills.json`, `src/skills.mjs`)

[Three first-party skills](agent-skills.md) ship in `skills/`. Link them with `npm run skills:link -- codex claude` from the installed copy. This opt-in step is independent of the third-party downloads below.

The flow calls skills of Matt Pocock's repo (MIT). The repo holds no copy: `skills.json` (tracked) has the `source` (`https://github.com/mattpocock/skills`), one pinned `commit` (full hash, 40 characters) and per skill its upstream folder. The list: `to-spec`, `to-tickets`, `implement`, `code-review`, `tdd`, `grilling`, `handoff`, `setup-matt-pocock-skills` (`to-spec`, `to-tickets` and `code-review` at the pin tell the user to run it when no tracker is set; the pointer text of setup says it is not needed), and `codebase-design` (`tdd` tells the agent to call it). To change the pin: read the new commit, update the hash and the folders, run `npm test`.

- **Setup question** (after the five answers, before anything is written): "Install them into ~/.claude/skills? [y/n]". On yes: `git clone --no-checkout` of the source into a temp folder (removed at the end, also after an error), `git checkout <commit>`, a check that HEAD is the pin, then each skill folder is copied to `~/.claude/skills/<name>` (links inside a skill are left out). Upstream has one `LICENSE` at its root and none per skill: the root `LICENSE` is copied into each installed skill folder; a source with no root `LICENSE` installs nothing. A skill that is already there: one question each, "keep or replace" (Enter keeps); replace copies to a side folder first, then swaps, so a failed copy or swap leaves the old skill. A skill that is a link counts as already there; on replace the link (not its target) is removed and a copy is made. With every skill present and kept, no clone is made.
- **Flags:** `--skills yes|no` (no question), `--existing keep|replace` (for every skill already there; with `--yes` the default is keep).
- **No yes, no network, no `git`, a source that fails, a folder the source lacks:** setup goes on (exit 0). A sentence says what failed, and the summary has the step "Skills missing" with the missing names and `npm run setup -- --yes --skills yes` to try again.
- **Test hooks:** `LYNCEUS_SKILLS_SOURCE` (a local git repo or any clone address) replaces `source`; `LYNCEUS_SKILLS_COMMIT` replaces the pin (a full hash). The tests use a local repo and a scratch `HOME`, never the network.
- **Prompt skills test** (`test/skills.test.mjs`, spec story 35): every `/name` a prompt of `workflow.json` calls (after a space, a backtick, `(` or a line start; not a path part such as `/repo/`) is a skill of `skills.json` or a Claude Code built-in (every string of the file is read; a prompt that names a path such as `cd /tmp` fails the test, so write such a path with a folder after it or in braces) on the short list in the test with its reason (today `/loop`). A new prompt that calls another skill fails the test with the prompt key and the name: add the skill to `skills.json` (at the pinned commit) or to the list.

## Branch prefix and ticket key

- `branchPrefix`: a feature branch is `<branchPrefix>-<slug>`, or `<slug>` when it is empty (a prefix with a trailing dash gets no second one). The queue's work branch is `<branchPrefix>-queue-<stamp>` or `queue-<stamp>`. A repo profile's `git.branch_prefix` wins for both (`docs/worktrees.md`). To keep a personal prefix, set it in `config.local.json`.
- `ticketKey`: a regular expression for a tracker key (default: capital letters and digits, a dash, a number). It rules the key marker of a task line (`[ABC-123]`), the `taskKey` and `addTask` writes (`src/markers.mjs`), the key checks of the page and the tracker keys of the cleanup list (`trackerKeys` in `src/markers.mjs`, `docs/stages.md`). An expression that does not compile gives a warning on start and the default. `DEV` and `FIX` are always keys.
- `ticketKeyExample`: the example in messages and placeholders (default `ABC-123`), for example "A ticket key looks like ABC-123."
- `GET /api/settings` gives the page `branchPrefix`, `ticketKey` and `ticketKeyExample`: the page reads them once at load and uses them for its key checks, the new-feature text and the placeholders, so a custom `ticketKey` is not refused by the page.

- `rulesEntries`: a list of `{ "name", "file" }`. Each file is a place that must point to `Workflow/`; the Rules page checks it like the built-in entry points (`docs/rules-page.md`). An item with no name or no file is dropped.

## Repo workflows

Set `workflows` in Lynceus’s `config.local.json`. Use the repository folder name under `projectsDir` as the key. Only explicit keys count, including for names like `constructor`. Each value can be an array of [stages](stages.md#the-workflow-contract) or an object with just one key, `"stages"`, holding that array. Use unquoted booleans for `auto` and `final`. Put review before delivery and monitoring after it. An extra `next` destination still requires the preceding evidence. A change takes effect on the next scan. The server watches the local settings file and rechecks automatic stage moves after a save, including when an editor replaces the file.

`workflowFor(repo)` tries the repository entry, then `workflows.default`, then the built-in stages. The key `default` always selects the shared fallback, even for a folder named `default`. If an entry fails validation, the page and MCP show the errors and use the next valid sequence for reading. Include `reviewed` when either the main checkout or the folder selected for the feature’s PR step has `[review] pr`. With no listed worktrees, that folder can come from a prior linked session. Fix the entry before setting or advancing a pin. **Compute it ›** can still clear the pin.

During a live edit, a settings read error or incomplete JSON leaves the Board and MCP readable on the built-in stages. The error blocks advances and Close across repositories until the file is readable again. Reload after saving. Diagnostics omit the contents of the file.

Use single spaces in labels and aliases. For a planning button, set `"start": "plan", "startLabel": "Write outline"`. See the [supported prompts and destinations](stages.md#the-workflow-contract) for the other choices.

```json
{
  "workflows": {
    "default": [
      { "id": "plant", "label": "Plant", "done": "planted" },
      { "id": "plan", "label": "Plan", "done": "hasPlan" },
      { "id": "build", "label": "Build", "done": "reviewed" },
      { "id": "ship", "label": "Ship", "done": "delivered" },
      { "id": "closed", "label": "Closed", "done": "closed", "final": true }
    ],
    "app": [
      { "id": "plant", "label": "Plant", "done": "planted" },
      { "id": "build", "label": "Build", "done": "reviewed" },
      { "id": "ship", "label": "Ship", "done": "delivered" },
      { "id": "closed", "label": "Closed", "done": "closed", "final": true }
    ]
  }
}
```

## No vault

`vault` and `vaultName` are `null` when no vault is set (an empty value counts as none). The server starts and answers HTTP 200: the vault readers return nothing, the Rules page has no vault files, a plugin note is refused with "no vault is set", nothing is watched. A write with no vault raises an error and writes nothing.

## First start (`src/setup-state.mjs`)

`GET /api/board` has `setup`: `{ state, text, command }` with `state` one of `no-vault`, `vault-missing` (the folder is not there), `no-workflow` (the vault has no `Workflow/` folder) or `ok` (`{ state: 'ok' }` only). It is read from disk on every call and writes nothing. The command is `npm run setup`. The Board page shows one amber box at the top for the first three states, and with no feature at all "No features yet" beside the "New feature ›" button; the Rules page says "No rules yet" when `Workflow/` has no files. The Tasks page already shows its empty text. **Watcher:** a folder that is not there (the vault before setup, the Claude or Codex logs on a new machine) logs no "cannot watch" line and gets no watcher; the page says a restart is needed after setup (the Claude log folder falls back to polling). `test/first-start.test.mjs`.

## No editor

With no `editor`, `POST /api/open` with `how: edit` runs no command and answers "No editor is set. Set `editor` in config.local.json (for example `code`)." The button is labelled "Open in editor" (with a key set: "Open in Code"). `how: reveal` ("Show in folder") needs no editor: macOS runs `open -R <file>` (Finder selects the file), Linux runs `xdg-open <folder of the file>` (the folder only), `revealCommand` in `src/model.mjs`. A system with no such command (Windows), or with the command missing (a Linux with no `xdg-open`), answers in plain words with the path of the file; nothing fails silently.

## Python for profiles

The loader needs Python 3.11 (`tomllib`). With no `profile.python` the tool takes the first of `python3.14`, `python3.13`, `python3.12`, `python3.11`, `python3` on the PATH that is 3.11 or newer (looked at again after a minute), else `python3`. Before the first loader run the tool asks the Python for its version once (per file and file time). Older: the profile answer has the warning "needs Python 3.11 or newer", no source, no error, so the defaults hold. Never a block. A Python that is missing gives the loader error as before.

Codex folder trust uses the same `profile.python` setting or candidate names for the standard `tomllib` parser. Only absolute paths and absolute PATH entries outside the launch folder are eligible. Without a configured interpreter, each trust read gives the candidates one second in total. The helper runs with `-I -S`. It reserves half the remaining time only when another eligible executable exists. The last available interpreter gets all the time left, even if other names appear later in the list. An explicit `profile.python` is the only candidate when set. An invalid document returns an unverified result from the working parser. Use a Python 3.11 or newer installation outside the checkout. If the helper cannot read the file, readiness reports unverified trust and skips checkout-local probes.
