# Repo profiles

The profile of a repo: its own rules as settings (base branch, worktree, checks, review, deliver, monitor, done). Describes `src/profile.mjs`, `profile-loader/`, `docs/agents/delivery.toml`, `profiles/`. How the pages and the queue use it: `docs/worktrees.md`.

- **One clone is enough.** The loader is in this repo: `profile-loader/delivery_config.py` (Python standard library only, `tomllib`). Node has no TOML parser (zero dependencies), so `src/profile.mjs` runs `python <loader> --json <dir>` and reads `{ source, warnings, config }`.
- **Which value applies?** For each key in a section, use the repository’s explicit value in `docs/agents/delivery.toml`, then the value in the local Lynceus file `profiles/<repo>.toml`, then the profile default. The folder is configurable via `profile.dir`. Linked worktrees use the main checkout’s name for the local file and their own version of the repository file. Arrays, including arrays of tables, replace the whole value. Empty lists and valid empty strings count as explicit values.
- **No file:** the defaults (`worktreeSetup` in `config.local.json`, `checks` in `workflow.json`, `branchPrefix` of the settings); this answer never fails, also on a machine with no `git config user.name` (the loader's own default prefix is then empty). `profile.loader`, `profile.dir` and `profile.python` can be set in `config.local.json` (`docs/settings.md`).
- **The tool's own profile** is `docs/agents/delivery.toml` of this repo: it is read from a fresh clone with no `config.local.json`, and it is the example below.
- **Python 3.11 or newer.** The loader raises on an older Python (no `tomllib`). With no `profile.python` the tool uses the first of `python3.14`, `python3.13`, `python3.12`, `python3.11`, `python3` on the PATH that is new enough. An older Python (set by hand, or only the system `python3` 3.9 is there) gives the warning "needs Python 3.11 or newer" and the defaults; the loader is not called, nothing is blocked.
- **A stale profile warns.** A `# source: <file>:<line> "<words>"` comment names the repo rule a value was copied from; the loader warns when that file is gone or the line no longer holds the words. The page shows the warnings in an amber box, it never blocks (`docs/worktrees.md`).
- **The tool's own profile cites `CLAUDE.md` by line.** A change that moves those lines makes the own-profile tests fail (`test/profile-loader.test.mjs`, `profile-loader/tests`) with "the words are now at line N": fix the line number in `docs/agents/delivery.toml` in the same commit.
- **Unknown key:** the loader raises `ConfigError` naming it (`git.bogus`); the page shows "profile failed" and the defaults hold.
- **Stages are local-only.** A repo's own stage sequence is the `workflows` key of `config.local.json` (`workflowFor` in `src/workflow-config.mjs`, `docs/stages.md`, `docs/settings.md`), never a profile key: a profile is read from inside the repo (or a worktree of it) and travels with the checkout, while stages are a local choice of this install.

Startup warming waits for missing and stale profiles and reuses fresh answers. During a refresh, `profileOf` marks the cached fields as `reading`. For a repository or default override, validation checks the main checkout and the folder selected for PR and delivery. A listed worktree for the feature’s repository takes precedence. Without any worktree lines, Lynceus uses the first existing folder from linked sessions, falling back to the main checkout. Either profile can require `reviewed`. The requirement also holds while either answer is pending. The one-shot tickets command waits for pending reads of those profiles before printing the sequence. With no applicable override, stage selection can report an existing read without starting a loader.

## Reading a profile for setup

The Setup guide drawer and `setup_preview` use `profileSnapshot` and pass that single main-checkout result to `workflowFor`. This read bypasses the profile cache, followers and session folders. The bundled loader resolves the same TOML layers with `--snapshot` but skips source comment files. Recheck citations before applying changes. A custom loader is left unresolved. Ordinary board reads, startup warming and stage retries keep their existing behavior.

The [setup guide](guides/workflow-setup.md) calls `await profileForGuide(dir)` from `src/profile.mjs` after confirming a Git checkout. It then starts from the output of [the detector](#the-detector). `profileForGuide` waits for `profileNow` at the checkout root and returns the same `source`, `config`, `warnings` and `error` plus `localProfileNotice`. It runs no additional command and writes nothing.

- Read `origins[key]` and `files` to identify repository, local and default values. The notice lists only keys explicitly set by the repository.
- With a successful read and `source: null`, `config` contains loader defaults. For current behavior use the checkout branch and the application fallbacks in `treeSettings` and `checksOf`. Show the effects of activating profile defaults before asking to create a file. A loader error or missing Python support leaves the source unverified.

The guide previews a diff against the current local TOML and asks for explicit approval before applying any edit. It never writes to the managed repository. TOML selection has no effect on which JSON entry supplies stages. Only [versions with repository workflows](guides/workflow-setup.md#before-the-first-question) can support a separately approved `workflows[<repo>]` edit in Lynceus’s local settings. Run `node --test test/guide-setup.test.mjs` for the scratch profile reads and the consent rules in the guide text.

## The detector

`npm run -s profile:detect -- [--json] <checkout>` prints a proposed profile from what the repository itself states. The work is in `profile-loader/detect.py` (standard library); `scripts/profile-detect.mjs` only picks the same Python as the app, and `detectForGuide(dir)` in `src/profile.mjs` returns the JSON. It is read-only and offline, runs no command it finds, reads no file through a link that leaves the checkout, and gives the same bytes for the same input.

- **Lines:** above each value `# source: <file>:<line> "<words>"` (one tracked line states it, the loader checks it) or `# detected: <what>` (a git fact or an untracked file). `# not detected: <key> — <why and what the default does>` has no value; it ends in "No question needed." when an answer changes nothing. `# note:` lines say what a default will do here.
- **JSON:** `{ keys: { "<section.key>": { value, source, detected } }, not_detected: [{ key, why }], notes }`. A list also has `items`, one `{ value, source, detected }` per entry; its own `source` is that of the first entry.
- **A wrong guess is worse than a gap.** Two answers, or a line that only mentions something, give "not detected".

| Key | Rule |
| --- | --- |
| `git.base` | the target of the remote's HEAD; else the one of `main` and `master` that the remote has; no remote: the branch the main checkout is on |
| `checks.run` | static checks only, by the table `STATIC` in the file (linters, type checks, formatters in check mode, secret scans, a project module or script whose name says lint, check, secret or unused). Source: a command that `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING*`, `README*` or `docs/agents/**/*.md` presents to be run, in a section that states a requirement ("CI fails", "must", "before you push"), or a `lint`, `typecheck` or `check` script of `package.json`. One command per tool: the one marked "locally", else the one a project runner starts, else the shortest. Left out: a placeholder, one named file, a command that changes files. Only `&&` chains qualify. Review redirects, substitutions, pipelines and scripts with pre/post hooks manually. A script name alone does not establish a static check. Review the underlying tools before approving any command. A local pre-commit hook is only a note |
| `checks.run (test suite)` | never a value: a check runs after every queue item and has 10 minutes (`CHECK_MS` in `src/queue.mjs`) |
| `worktree.setup` | never a value; "not detected" when a JavaScript lock file exists, because the default installs nothing for it |
| `review.pr` | the one skill that holds `gh pr create` and whose name (`pr`) or description says that the PR is its job |
| `deliver.method` | a line that states a squash rule; a line against squash stops the guess; else 20 or more of the last 30 first-parent commits with one parent and `(#n)` at the end |
| `deliver.doc`, `monitor.doc` | the first of `docs/agents/delivery-lifecycle.md`, `CONTRIBUTING.md` with delivery instructions, `RELEASING.md`, `docs/release*.md`; `monitor.doc` when it has a line about delivering or monitoring |
| `monitor.tools` | `<Name> MCP` in the prose of the delivery document (`deliver.doc`). A server named only in another document is not proposed: it is listed as a candidate, for one question |
| `monitor.success` | one line of the form "a delivery is proven when …"; usually not detected |
| `done.steps` | the one skill named `prune`, `cleanup` or `clean-up` |

`git.branch_prefix` and `deliver.merge` are never proposed: their defaults (`initials`, `me`) are right for each user.

`npm run -s profile:agree -- [--min <0..1>] <a.toml> <b.toml> …` compares profiles key by key through the real loader and prints the share of the set keys that agree; under `--min` the exit code is 1 (`docs/guides/evals/README.md`, "Repeat runs on one repository").

Optional static checks and simple single-line GitHub Actions run steps appear as candidates with source lines. They do not enter `checks.run`. Inspect the working directory, OS, tool and arguments before considering a candidate. Detection never executes it. Existing profile keys, including empty lists, still win. The detector skips a generic CONTRIBUTING.md unless it finds instructions for delivery or merging and continues to release guides.

## Keep a third-party checkout untouched

For a project checked out as `shop`, put the following in the gitignored `profiles/shop.toml` inside Lynceus. No file in the project needs editing.

```toml
[git]
branch_prefix = "ec"

[checks]
run = ["npm test"]
```

If the repository sets only `git.base = "main"`, the new branch starts from main, uses the local prefix and runs the local check after each queue item. If the repository adds `checks.run = []`, checks stop while the prefix remains local. Removing the key brings back the local command.

Before upgrading, review local commands and delivery settings previously hidden by a repository file. These can now apply to omitted keys, including `worktree.setup`, `checks.run`, `review.pr` and `deliver.merge`. Open **Rules → Repo profiles** and expand the checkout to see the file paths, effective values and sources. Reading this page runs no configured commands.

The loader’s JSON keeps `source` as the primary file for compatibility. `files` maps layers to paths and `origins` maps dotted keys to `repo`, `local` or `default`. The standalone `DELIVERY_CONFIG` override still selects only its named file. Both files contribute citation warnings. If the secondary local file is invalid, Lynceus warns and ignores that file as a unit so valid repository checks stay active. A failed primary file follows the existing loader error path.

## Keys the tool reads

The loader knows more sections (`ticket`, `adr`, `notes`, `prune`, `pr`: inputs of other tools); a key it does not know is an error. A missing key has a default.

| Section | Keys | Used for |
| --- | --- | --- |
| `[git]` | `base` (only an explicit value selects a starting branch), `branch_prefix` (default `initials`: derived from `git config user.name`, or `WORKTREE_BRANCH_PREFIX`; any other value is the prefix itself, no trailing dash) | the branch a feature worktree is made from, its branch name `<prefix>-<slug>`, the review base |
| `[worktree]` | `parent` (`..`), `name` (`{repo}-{slug}`), `link` (list; absent = the defaults), `setup` (list of commands; absent = the defaults) | where the worktree is, which ignored files it links from the main checkout, how it is set up |
| `[checks]` | `run` (list of shell commands, run in the worktree, first failure stops) | the check after each queue item; an empty list is no check |
| `[review]` | `pr` (a skill or command that pushes and opens the PR; absent = no remote, no PR) | the "Open PR ›" step |
| `[deliver]` | `merge` (`me` or `agent`), `method` (`squash`, `merge`, `local`), `doc` | who merges and how; the tool itself never merges |
| `[monitor]` | `success` (text), `tools` (list), `doc` | the monitor step |
| `[done]` | `steps` (list) | the cleanup list after the merge |

Example: the profile of this repo.

```toml
[git]
base = "main"                     # no remote: the branch the main checkout is on

[checks]
# source: CLAUDE.md:101 "`node --check` passes on every changed file, `npm test` passes"
run = [
  "{ git diff --name-only --diff-filter=d \"$(git merge-base main HEAD)\" -- '*.mjs' '*.js'; git ls-files --others --exclude-standard -- '*.mjs' '*.js'; } | xargs -n1 node --check",
  "npm test",
]

[deliver]
# source: CLAUDE.md:29 "The user merges the feature branch into the main checkout's branch."
merge = "me"
method = "local"

[monitor]
success = "the feature note has a `**Monitored:** YYYY-MM-DD ok` line"
```

(`git.branch_prefix` is left out on purpose: the default `initials` gives each user their own prefix.)

The loader retains its `origin/main` default for other consumers. Its JSON field `config.git.base_explicit` records whether the profile supplied `git.base`. With only a prefix or other settings, Lynceus previews the checkout and asks for a choice under the usual [worktree rules](worktrees.md). Writing `base = "origin/main"` explicitly still selects it.

## Tests

- **The loader's Python tests:** `profile-loader/tests/`, with `pytest`. They are not part of `npm test` (the repo has no Python dependency). Run from the repo root: `uv run --no-project --python 3.14 --with pytest python -m pytest profile-loader/tests` (any Python 3.11 or newer; without `uv`, `python3.14 -m pip install pytest` first, then `python3.14 -m pytest profile-loader/tests`).
- **The detector:** `profile-loader/tests/test_detect.py`, run by the same command.
- **The real loader in `npm test`:** `test/profile-loader.test.mjs` makes temp git repos with a small `docs/agents/delivery.toml` and reads them back through the loader of this repo, and reads this repo's own profile and file it cites as a fresh clone has them (Rules page row: its own file, no warning). The Python is `LYNCEUS_TEST_PYTHON` if set, else the first of `python3.14` … `python3` on the PATH that is 3.11 or newer; with none the tests are skipped with "real loader test skipped: no Python 3.11 or newer (set LYNCEUS_TEST_PYTHON)". The other profile tests use the stub loader (`test/stub-profile.mjs`, `docs/testing.md`); `test/profile-python.test.mjs` checks, with a stub Python 3.9 and the real loader path, that an old Python gives the warning and the loader is not run.

### Checks in one package

Rules and MCP use the same check pass via the detector’s internal `--setup-preview` mode. It reads tracked paths on disk, including staged paths before a first commit. A manifest is a clue. Documented checks keep their own trigger, separate from the queue. No exact-match coverage or conflict is inferred. Only familiar check names, source locations and limited trigger and platform information appear in the preview. Check wrappers, inferred working directories and conditions manually. A single positive directory filter such as `paths: [schema/**]` on a push or pull request can identify an affected consumer in another package. Other filters need manual review. No host is queried and no check is added. Recheck local edits and exact revision evidence before delivery.

Pass the package directory to `npm run -s profile:detect -- [--json] <directory>`. Git facts, delivery policy and the profile still belong to the checkout. The selection narrows check evidence in the TOML comments and JSON notes. Ancestor rules, package scripts, local Ruff configuration and test layout provide candidates. A package selection never proposes a repository-wide `checks.run`. Inspect the active profile with `profileForGuide` and `checksOf` separately. Explicit repository and local checks keep their precedence.

For simple block-style Actions steps the notes include the workflow line, working directory relative to the root, job and step conditions, runner and literal GOARCH or GOOS when present. A command in a sibling can target the selection explicitly. This is path evidence, not dependency resolution. Inline YAML, expressions, multiline steps, wrappers and dynamic working directories can hide requirements. Confirm the directory, runner and conditions before using any candidate. Detection runs none of them.

Profile loading and detection use an interpreter outside the managed projects folder. A pinned interpreter there, a link into that folder or a relative executable path cannot supply a startup version probe. Choose an absolute interpreter outside that tree or a trusted command on an absolute PATH entry.

Setup preview can cite one soft wrap in an inline package command and the lines it spans. It recognizes `test-types` and `format:check` alongside lint and test scripts. Inspect script effects before use. For example, TypeScript may emit files. These extra candidates do not change profile detection for the queue or replace an explicit empty list.

In simple CI steps `cd package && check`, the reported check directory follows the literal change from the declared or assumed starting directory. The directory must exist and contain tracked paths without symlink redirection. Inspect dynamic paths, compound shell steps, environment and job conditions in the original workflow. For `uv run --group dev`, preview can show Ruff on a verified package directory and pytest on a verified `tests/` directory, optionally with a numeric Python version for pytest. It hides unsupported arguments. A command in a guide retains an inferred directory and its own trigger even if CI uses the same spelling.

Setup preview uses fixed labels for Hatch suites, mise tasks, pnpm workspace members, DCO references, Make dependencies and CI jobs. A configuration directory is a starting point for inspection. Check actual cwd, trigger, tools, services and side effects at the cited line before proposing anything. Mixed functional and unit layouts omit the broad inferred pytest command. A simple pnpm packages list can supply a manager for a member without a local override. Complex workspaces need manual verification. No preview hint changes checks.run or runs a recipe.
