# Board integrity and recovery test matrix

Executed against `fe0320a` and the in-progress `codex/board-qa` worktree on macOS 26.1 (arm64), Node 26.4.0, using local fixtures. The new suite uses a disposable vault, database, projects, provider logs, profiles, usage folder and a dynamically allocated loopback port. Claude and Codex calls use `test/stub-claude.mjs` and `test/stub-codex.mjs`; the estimator entry point is a small fixture that records its inputs and can fail a request. The release scenario uses a local bare Git remote. All fixture data is removed when the test ends.

## Run the matrix

```sh
node --check test/board-integrity.test.mjs
node --test test/board-integrity.test.mjs test/task-start.test.mjs test/notes.test.mjs test/provider-choice.test.mjs test/codex-estimates.test.mjs test/estimate-steps.test.mjs test/provider-usage.test.mjs test/mcp-do.test.mjs test/mcp-supervise.test.mjs test/release.test.mjs
npm run verify
```

The tests exercise the real page request handlers and MCP protocol on the scratch server, including independent simultaneous requests to simulate two open tabs. Browser rendering, accessibility, actual provider services and a production board were outside this stub run. The matrix uses HTTP status codes, the original and modified note bytes, provider JSONL logs, SQLite runs and the persisted queue state as evidence.

## Priority 0 results

| ID | Coverage and observed evidence |
| --- | --- |
| B1 — duplicate starts | Two concurrent page start requests for the same task returned 200 and 400. A subsequent MCP start was refused as already open. One Codex rollout, one run with a turn ID and one `[/]` claim were recorded. |
| B2 — stale and duplicate edits | Stale and duplicate task writes return 409 and leave the full note byte-identical. The start form test also checks that a stale or duplicated claim cannot create a provider turn or saved run (finding I1). |
| B3 — provider and model overrides | A manually saved Codex model/effort pair survives reopening the start form and reaches the actual stub `turn_context` and run record. Switching from Claude to Codex clears the old provider settings; dry runs exercise the two target folders, commands, model flags and prompt conversion. The Codex stub rejects any injected sandbox or approval parameters. |
| B4 — estimates | The first batch calls the estimator once. Repeating it makes no additional call. Editing a ticket's criterion invalidates its estimate and the stage estimates whose source scope includes that criterion. A failed partial batch preserves the unchanged ticket's cached recommendation and another ticket's manual choice. The retry requests only the stale IDs. Existing `codex-estimates` and `estimate-steps` suites cover structured-response validation and persistent choices. |
| B5 — review and monitor | MCP starts for review and monitor use the saved Codex model/effort. Both persisted runs and provider turn contexts match the displayed step. The closed monitor request is refused and creates no run. |
| B6 — usage | `provider-usage.test.mjs` verifies current exhausted windows, expired windows, aged snapshots, absent window data and unknown token counts. An expired 100% reading has `remainingPct: null`. `mcp-do` and `mcp-supervise` verify that exhausted Claude usage refuses new MCP work, pauses an active queue before its next item and permits recovery when the limit resets. |
| B7 — session loss and queue recovery | A stub Codex turn disconnects and appears `unknown`. A duplicate request is refused both before and after the scratch server restarts, with an instruction to inspect the session. A matching terminal event from the fixture permits a new run; the unresolved task remains open throughout. A dirty checkout pauses the queue and survives restart. Explicit recovery starts the next ticket exactly once. A failed check must also keep the pause across page reads and restart, and repeat the check on Continue before starting the next item (finding I2). |
| B8 — release update and rollback | Local-only update and rollback fixtures cover stable tag selection, untracked and tracked local-change refusal, repeated update preserving the rollback reference, and offline rollback after the bare remote is removed from its original path. Configuration, session history and an external vault note are checked byte for byte. |
| B9 — mixed queue | The middle Codex ticket holds the worktree until its input request is answered. All three tickets commit once in the feature checkout. After a restart, only a successful matching turn on the original branch can advance. A different turn, failure, interruption or changed branch leaves the second ticket untouched. |

## Concrete findings

### I1 — stale start form launches obsolete work

- Severity: release-blocking integrity failure on the baseline. A stale claim can start an agent whose prompt refers to an obsolete task.
- Reproduction: save a Codex choice for an open task, obtain the start form, replace the task line in the scratch note as an external edit, then submit that saved form to `POST /api/start`.
- Expected: HTTP 409, zero new runs and zero new provider turns, with the externally edited note intact.
- Baseline evidence: HTTP 200 returned a Codex session and turn ID. SQLite gained one run and the rollout folder gained one JSONL file, while the revised note stayed unchanged. The stub turn was interrupted by the test. The initial failing assertion was `200 !== 409`.
- Location: `launch()` in `src/model.mjs` originally attempted the claim only after the provider had accepted the turn, and caught claim errors. Parallel work in the shared worktree added preflight claim validation. The regression test now expects 409 and no provider side effects for both changed and duplicate lines.

### I2 — reading the queue clears a failed-check pause

- Severity: release-blocking recovery/control failure on the baseline. A required failing check can disappear from the queue's current reason before the user fixes it.
- Reproduction: run two ready tickets with a profile check `test ! -e <fixture>/fail-check`, create the flag, and let ticket 01 finish with a clean checkout. Observe the saved `paused` run in `data/queue.json`, then open `GET /api/queue` for the same scope.
- Expected: the queue remains paused with the failed-check reason. Ticket 02 remains ready, and no new provider run appears until the check passes and the user continues.
- Baseline evidence: reading the queue returned `status: idle` instead of `paused`, with a reason naming ticket 01 and stating `was finished and its work merged while the queue was paused. The queue stopped. Nothing was started; press Run to go on.` The original check was still failing and ticket 02 was still open.
- Location: `clearStalePause()` in `src/queue.mjs` treated a done ticket and clean checkout as sufficient evidence to clear any pause. Parallel work in the shared worktree added a persisted check-failure pause kind and rechecks on Continue. The regression covers those boundaries and verifies the second ticket starts once after recovery.

## Verification

The ten integration scenarios passed together after the two fixes. The failed-check case verifies the persisted pause after a restart, a second failure, and a successful retry that launches the next item once. The stale form case checks that neither a provider turn nor a run record survives.

The browser pass used a populated scratch vault. Chrome and Playwright WebKit covered five widths, five main tabs and all three Tasks views. Chrome also exercised dark mode, reduced motion, delayed double-click submission, task status transitions and network retry. These runs do not cover a physical phone or native Safari.

### Rechecking a feature

Board and feature details use the latest dated validation from linked sessions or a recorded successful recheck. Sessions retain every original signal. A new failure takes precedence over an earlier or simultaneous pass. Closing a feature or releasing it does not certify its checks.

After rerunning all outstanding checks outside Lynceus, use **Record successful recheck** on the feature and describe what passed. This records evidence through the time the page loaded. Refresh first to review any newer failures. The button does not run commands. Through MCP, use `note_act` with action `key`, the feature home file, key `Rechecked` and value `YYYY-MM-DDTHH:mm:ss.sssZ pass description` using the actual UTC completion time. Never record a partial run as a feature-wide pass.
