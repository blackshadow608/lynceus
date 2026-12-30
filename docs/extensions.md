# Extending Lynceus

Start with the change a user should see. A plugin produces a note. An executor starts an agent session for an item. A plugin command runs on a schedule and must never be used to bypass session launch checks.

## Choose a boundary

| Change | Entry point | Check first |
| --- | --- | --- |
| Start another trusted agent | [Executors](executors.md) and `examples/executors/` | Launch from a ticket over MCP and from the form. Open the saved launch and check duplicate handling. |
| Install a plugin | Plugins → Manage, `src/plugin-manager.mjs` | Preview the staged package, change one byte, verify installation refuses the stale preview. |
| Limit a plugin to its own note | `src/plugin-policy.mjs`, `src/plugin-wasm-runner.mjs` | Use `Tasks/plugins/<folder-name>.md`. Try with and without the read grant. Reject unsafe paths, imports and custom pages. |
| Change board or feature actions | [Board QA](board-qa.md), [Stages](stages.md) | Verify failures with all tasks done, responsive progress, keyboard focus and the More menu. |

## Ship a task plugin

1. Start outside the active plugins folder. Copy just `plugin.json` and `example.mjs` from [example-tasks](../examples/plugins/example-tasks). Choose a unique lower-case folder name and a matching note under `Tasks/plugins/`. Review the command and schedule before enabling it. An overdue job may run immediately. Run `npm run plugin:check -- <folder>` first (below) to catch a bad manifest before it is in place.
2. Keep `"page": "builtin:tasks"`. Produce Markdown with stable block IDs. On the next run copy the state and completion date by ID. Write a temporary file beside `{out}`, then rename it to `{out}` as the last successful step. The host publishes the note.
3. For a custom layout, switch to `"page": "page.js"` and supply the optional files in the example. Use `data.tasks` for checkboxes and `data.text` for other content. Escape both labels and attributes. A custom page runs with the board's privileges. A built-in page still runs a trusted local command on schedule.
4. Test with a fixture copy in a scratch directory. Check an empty note, a fenced example, quotes in a task, a stale click, and a second run after marking a task done. See [the full contract](plugins.md) and [test setup](testing.md).

## Ship a sandboxed (wasm) plugin

For a plugin you cannot fully vouch for — found, downloaded, or written by someone else — `sandbox: "wasm"` runs its logic as a WebAssembly module with no filesystem, network or process access of its own, instead of a trusted local command. Full contract, ABI and threat model: [plugins.md](plugins.md) "Sandboxed plugins". In short:

1. Write the module's logic as a function `run(len: i32): i32` with no import but `env.memory` (a host-provided, fixed-size `WebAssembly.Memory`, 16 pages / 1 MiB): read up to `len` input bytes at offset 0, write the result back at offset 0, return its length. No file, socket or process import is ever granted, so none is available to ask for; asking for one makes the module `broken`, never a security exception to keep reviewing. There is no wasm compiler in this repo: bring your own toolchain, or hand-assemble bytes the way `scripts/wasm-build.mjs` does for the shipped example (a few sections and opcodes; no `wat2wasm` needed).
2. `plugin.json` sets `"sandbox": "wasm"` and `"wasm": "<file>.wasm"` instead of `"command"` / `"cwd"`; `"grants": { "note": "read" }` only if the module needs its own note as input (left out: it reads nothing, fail-closed); `"page"`: `"builtin:tasks"` or `"builtin:view"` only, never a file of its own.
3. `npm run plugin:check -- <folder>` (below) validates the manifest and statically parses the `.wasm` file's imports and exports the same way activation does, before anything runs.
4. Copy `examples/plugins/wasm-shout` as a starting skeleton (`cp -R examples/plugins/wasm-shout plugin-staging/`) and test with a fixture copy in a scratch directory, same as any plugin (below, [testing.md](testing.md)): a good run with the grant, no grant at all, an input too large for the sandbox, and (if your module can loop) a hang caught by `timeoutMs` rather than by anything inside the module.

A legacy plugin (`sandbox` left out, or `"legacy"`) is unchanged by any of this: it stays a trusted local command, opt-in the same way it always was — by choosing to copy it into your active plugins folder.

## Check a plugin before activation

`npm run plugin:check -- <folder>` (`src/plugin-check.mjs`, `scripts/plugin-check.mjs`) validates a plugin folder — anywhere on disk, not only the active plugins folder — without running its command or writing its note. It reuses the same manifest rule (`check`, `noteOf`), the same folder-name rule (`nameProblem`) and the same file resolver (`fileProblem`, the reason form of `fileIn`, all exported from `src/plugins.mjs`) that activation itself runs, so the two checks cannot drift apart.

- A malformed `plugin.json` (missing field, bad `schedule`, bad `retry`, a `note` outside the vault or refused): the same reason `check()` gives on activation.
- A bad **folder name**: the same reason `nameProblem()` gives on activation.
- A **duplicate note**: the folder's `note` is already kept by a different, installed plugin (`LYNCEUS_PLUGINS` / `pluginsDir`), compared by real path so a symlink to an installed plugin's own folder is not a clash with itself.
- A **custom page** (`page` not `builtin:tasks` or `builtin:view`): must end in `.js`, and resolve inside the folder through `fileProblem` — the same resolver `pluginFile` calls at runtime (no `..`, no dot part, no backslash, no symlink out of the folder, no symlink to a different recognised type such as a `.css` file) — checked directly against the given folder, since it may sit outside the active plugins folder where `pluginFile` cannot look. `fileProblem` names the specific reason: missing, outside the plugin folder (a syntactic `..`/dot part, or a symlink whose real path escapes it), or really a different kind of file (for example a `.js` that is a symlink to a `.css` file).
- A **`sandbox: "wasm"` plugin** ([plugins.md](plugins.md) "Sandboxed plugins"): `check()` resolves its `wasm` file the same way (`wasmFileIn`, no escape, no wrong type), parses it with `new WebAssembly.Module` and refuses it unless it imports only `env.memory` and exports a function `run` — a module that asks for a file, a socket or a process by any name is reported the same as any other broken manifest, before it is ever copied into the active plugins folder.

Exit 0 and `ok` on a clean folder; exit 1 and one line per problem otherwise. Tests: `test/plugin-check.test.mjs`, `test/plugin-wasm.test.mjs`.

## Register an external executor

A third local agent command needs no core edit: the user names it in the `executors` list of `config.local.json`,
and it appears in every start form and in `do start_item` beside Claude and Codex. It gets a launch adapter and
nothing else — no screen, no answer, no stop and no queue. The contract, the command protocol, the validation rules
and the example (`examples/executors/example-executor`) are in [external executors](executors.md).

## Manage a plugin from the board

`src/plugin-manager.mjs` is the one place that moves a plugin between the staging folder (`config.pluginStagingDir`), its own managed store (`config.pluginManagedDir`) and the active plugins folder. Full contract and user guide: [plugins.md](plugins.md) "Manage plugins on the board". For code touching this area:

- Never build a second manifest, name or note-clash rule here: `install` and `enable` both call `checkPlugin` (`src/plugin-check.mjs`) on the folder they are about to use. A new manifest field or activation rule in `src/plugins.mjs` is covered by the manager for free through that one function.
- Enabled is derived from the filesystem (an active folder with this plugin's own `.lynceus-managed.json` marker), never stored as a flag anywhere under `data/`: a new field that needs to survive a `data/` wipe belongs in `manage.json` inside the managed store, not in a cache.
- Every entry point (`install`, `enable`, `disable`, `remove`) validates the plugin name with `nameProblem` before it touches a path, and every write to a folder goes through `atomicBuild` (a temporary sibling, then one rename) or a rename-then-delete: no new code here should write into `pluginsDir/<name>` or `pluginManagedDir/<name>` a piece at a time.
- A folder the manager did not put in the active plugins folder (no marker, or a marker naming another plugin) is unmanaged: a new action must check `ownsActive`-style ownership before it touches a name, the same way `enable`, `disable` and `remove` already do.
- Exercise preview (valid, invalid, an unsafe symlinked path, a changed source), install, enable, disable and remove with stub plugin folders in a scratch `LYNCEUS_PLUGIN_STAGING` / `LYNCEUS_PLUGIN_MANAGED` / `LYNCEUS_PLUGINS`, never the real ones. See `test/plugin-manager.test.mjs`, `test/plugin-manager-routes.test.mjs` and [testing](testing.md).

## Add an executor in core

The launch interface is internal. Installing a plugin does not register an executor.

- Enter through `startSession` in `src/model.mjs`. It owns the item lock, worktree checks, prompt, duplicate protection and the one post-launch claim. Keep the form and MCP on this path.
- Register a named adapter in `src/executors.mjs`. Built-in adapters receive the executable selected by readiness for real launches. Use it for model validation and dispatch. A dry run must return before any provider or catalog call. The adapter receives the validated folder (`dir`), prompt (`text`), key, item, name, model, effort, dryRun, validateTask and callbacks. Validate provider options. For a preview return `{dryRun: true, cwd, command, args}` without dispatch or a run record. Built-in adapters must await `validateDispatch()` after asynchronous preparation before starting a session or sending a turn. It rereads folder trust and then verifies the folder, executable and task. Preserve the selected absolute command name for dispatchers that depend on the name of a symlink. After Codex opens a thread, pass its namespaced ID to `await validateDispatch(thread.id)` before recording it as active. This refreshes queued writers after the trust read, excludes the new thread and keeps the synchronous launch checks last.
- Persist the run at the first reliable session ID. Return `{sessionId, cwd, model, effort}` with provider-specific information as needed. For a multi-step launch distinguish definite refusal from lost acknowledgement. Keep uncertain runs so retry cannot duplicate work. Claude reports a short ID. Codex reports a thread, then a turn.
- Leave queue access off until the queue can observe ownership, completion, cancellation and restart for this provider. A registry entry alone does not provide lifecycle support. Review `session-id.mjs`, `live.mjs`, `sessions.mjs`, `store.mjs`, the form, MCP and model selection. Preserve bare Claude IDs and namespaced Codex IDs.
- Exercise preview, invalid choice, stale task, two simultaneous starts, loss of acknowledgement, retry, and post-launch edits with stubs. See [Codex](codex.md) and [sessions](sessions.md).

### Session controls (screen, reply, stop)

A started session is not only launched: the page and the MCP tools also read its screen, answer it and stop it, independently of launch and of the queue. These three controls dispatch by the same adapter registry, through `screenFor`, `replyFor` and `stopFor` in `src/executors.mjs`:

- The dispatcher reads the session's provider from its id (`sessionIdentity` of `src/session-id.mjs`: a `<prefix>:` names the provider, a bare id is Claude) and calls that provider's own `screen`, `reply` or `stop` function. A provider with no entry for the capability, or no entry in the registry at all (an id with an unrecognised prefix), is refused: `This session's provider ("<x>") does not support <capability>.` No call ever falls through to Claude's own function by default.
- `mcpScreen` and `mcpReply` are extra booleans on an executor, read only by the MCP tools (`canMcpScreen`, `canMcpReply`, `mcpReplyRefusal`): the MCP `agents` and `agent_reply` schemas are narrower than the page's (Codex's reply needs a `turnId`, `requestId` and `token` the MCP schema does not carry), so a provider can support the page's screen and reply and still decline the MCP ones. `canMcpScreen` / `canMcpReply` are true only when the entry has both the flag and the function: a flag with no function behind it is never taken as support. `canScreen` / `canReply` answer whether the capability exists on the page at all, flag aside, so a refusal for a provider with none of these points nowhere (not even "answer it on the page") instead of claiming support that is not there.
- Each capability keeps its own checks: Claude's `reply` still checks the fingerprint of the screen it reads just before the keys (`src/reply.mjs`), Claude's `stop` still checks the session is a background one Claude's own list still shows (`src/live.mjs`), Codex's `reply` and `stop` still check the request or turn is the open one this tool owns (`src/codex-runtime.mjs`). The dispatcher adds no check of its own beyond picking the right capability.
- `createDispatcher(registry)` builds the dispatcher (`screenFor`, `replyFor`, `stopFor`, `canScreen`, `canReply`, `canMcpScreen`, `canMcpReply`, `mcpReplyRefusal`, `queueRestriction`, `executorFor`) from a registry Map; production keeps the one instance built on its own Map. There is no production registry mutator. A test builds its own registry holding only its own in-process adapters — never a copy of the production Map, whose entry objects are shared by reference, so even a shallow copy would let a test mutate a production entry — and builds its own dispatcher from it with `createDispatcher`: an id with that adapter's prefix must reach its own `screen`/`reply`/`stop`, including a `reply` that declines, one that is missing outright (a screen-only stub), and an unregistered prefix — all failing closed, never falling through to Claude's. Real Claude and Codex are exercised through the production dispatcher's own exports instead.

## Review and delivery order

| Feature | Evidence and scope | Acceptance |
| --- | --- | --- |
| 1. Consistent plugin recovery · implemented | Checking a stale lock can publish output. Both views now recover before reading history and text. | Either view can be first. A repeat read records no second run. |
| 2. Built-in task UI · implemented | The example duplicated Markdown parsing. The host now supplies task rows and a reusable page. | Two files suffice. Completing and reopening preserves the block ID. Existing custom pages still receive raw text. |
| 3. Launch adapters · implemented | Claude CLI parsing and Codex thread bookkeeping moved out of the common launch path. | The queue and launch guard use one admission rule. Unknown providers fail closed. |
| 4. Plugin author checks · implemented | `npm run plugin:check` reuses `check()` and `noteOf()` from `src/plugins.mjs` in a read-only command. | Actionable errors for duplicate notes, missing or escaping custom pages and malformed schedules. Never executes a command or touches a note. |
| 5. Session controls · implemented | Screen, reply and stop switch providers independently in server, live and MCP. Route by session identity and explicit capabilities. | A third stub can decline reply without falling through to Claude. Preserve fingerprint, turn and ownership refusals. |
| 6. External executors · implemented | A third agent came from the settings alone: `readExecutors` validates the list, `startExternal` launches it through `startSession`, and `src/live.mjs` routes its session state by provider. | Reading the list starts no command. No shell sees a prompt. A session with no status answer holds its item. Claude and Codex are unchanged. |
| 7. Shared launch draft · implemented | The page and MCP use `swapFolder` for the base, rules and item, and `launchPrompt` for extra instructions. Both functions live in `public/swapbase.js`. | A → B → A preserves a manual edit to the prompt. Both paths produce the same folder, item, prompt and provider choices (the model/effort pick already shared through `startRun`). No model calls while editing: `swapFolder` is pure, reading only the step list's own maps. |

Keep Node built-ins and browser modules for this work. A framework would still need these lifecycle and trust rules. Consider a separate build or type-checking step only after measuring recurring contract failures and testing the cost on a fresh install. Use restricted WebAssembly and host-rendered pages for the isolated path. Arbitrary command plugins and custom JavaScript pages still require full trust.
