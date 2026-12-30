# Board acceptance and regression plan

The release owner should be able to answer three questions on each screen. What is happening now? What needs my attention? What happens if I click the next action?

## Test environments

Use the scratch setup in [testing.md](testing.md). Keep the vault, project checkout, database, session logs, plugins, port and browser profile separate from the everyday board. Use stub Claude and Codex processes for writes, failures, queues, resets and approvals. Use a disposable Git repository with a local bare remote. Never run destructive or billable scenarios against a personal project. On the stable board, check navigation and known data only.

Run the automated suites with `npm run verify`. Run the optional browser smoke test described below against the scratch board. Record commit, OS, browser, viewport, fixture, expected result, observed result and a redacted screenshot for each failure. Reproduce in a new browser profile before classifying a cache issue.

## Shared fixtures and expected transitions

Build one feature with a ready ticket, one with an active session, one awaiting input, one blocked on a dependency, one with all tickets done, one with a review finding and one closed. Include a task-only project, a mixed project, a feature with cancelled work and a feature with an explicit stage. Give two repositories similarly named tickets. Include separate Claude and Codex histories, one external session, a delayed log and a disconnected turn.

| Event | Board and feature | Tasks and Queue | Sessions and MCP |
| --- | --- | --- | --- |
| New ready ticket | Ready to start, zero active | Ready or manual with a reason | No active run |
| Start accepted before log indexing | Agent working, one active | No duplicate launch | Owner visible, transcript pending |
| Agent needs an answer | Needs input | No second start | Only the current request can be answered |
| Dependency unresolved | Blocked when no work is ready | Name the dependency, distinguish human action | No invented activity |
| Turn ends without completion | Open work remains visible | No silent advancement | Terminal or unknown outcome and recovery hint |
| Last ticket complete | Ready for review | No build work left | Historical runs remain visible |
| Open review comment | Changes requested | Only unresolved findings actionable | Link to the correct round |
| Approved and delivered | Deliver, then Monitor | No new build action | Show evidence for each repository |
| Successful monitor and closure | Done in the closed group | No runnable item | History retained, no active badge |

At every transition compare the home note, ticket, active provider state, board row, feature header, task panel, queue readiness and MCP agents/next. Repeat after a hard reload, back/forward navigation and a server restart. A missing log must not be interpreted as success. For a mixed queue, use three ready tickets in the same disposable worktree (Claude, Codex, Claude). Check each provider badge against the ticket at desktop and 320 px widths. Make the middle stub request input. Keep the third ticket ready until the answer, then verify three launches, three commits and an unchanged main checkout. In separate runs interrupt the middle turn and restart the server mid-turn. Verify missing or mismatched completion evidence never advances the queue or launches a duplicate.

## Priority 0 — integrity and control

| ID | Scenario | Pass condition |
| --- | --- | --- |
| B1 | Start twice from two tabs, then try the same item through MCP | One provider turn, one run, one claim |
| B2 | Edit a task line in Obsidian while its panel is open | Stale or duplicate text is refused without modifying another line |
| B3 | Change provider, folder, model and effort, save, reopen and start | Selected model and effort reach the provider. No cross-provider prompt, model or approval leakage |
| B4 | Run a batch estimate twice and edit one acceptance criterion | Unchanged entries reuse the cache. Only stale work is estimated. A failed batch leaves valid choices intact |
| B5 | Review and monitor through MCP after estimating | Recorded run matches the displayed provider, model and effort. A closed step is refused |
| B6 | Simulate exhausted usage, old snapshots and missing windows | No fake zero or token conversion. A stale warning cannot masquerade as a current limit |
| B7 | Disconnect during work, repeat after process restart | Unknown work cannot be duplicated. A user can inspect the reason and recover |
| B8 | Update and roll back the stable checkout offline | Configuration, notes and history survive. Local edits prevent checkout. A repeated update preserves rollback |

## Priority 1 — five-tab walkthrough

| Tab | Checks | Expected result |
| --- | --- | --- |
| Board | Search, clear, combine filters, expand closed items, open and return, create a scratch feature | Counts match visible groups. Status, next step and owner do not contradict one another. Creation reports worktree failure precisely |
| Tasks | Group by owner, week and repository. Add, move, block, finish and reopen. Exercise stale edits and duplicate labels | A change updates the intended Markdown line exactly once. Counters agree after reload. Keyboard focus stays with the edited item |
| Queue | Compare manual and queued items, dependency order, failed checks, pause, resume, stop and recovery | The reason for every disabled action is visible. A failed check blocks advancement. Resume never starts a duplicate writer |
| Rules | Open all sections and a rule by ID. Test missing vault, missing rule, stale profile and read-only state | Correct file and heading open. Diagnostics identify the failing source. Reading does not change Markdown or start a model call |
| Sessions | Filter by project, branch and title. Open both providers, inspect pending logs, waiting, completed, interrupted and archived sessions | Correct item, provider, worktree and time. Only owned live turns expose reply or stop. Unrelated projects stay separate |

## Priority 2 — usability and resilience

Test Chrome and Safari on macOS and Chromium on Linux. Use 1440, 1024, 800 and 390 CSS pixels, light and dark themes, keyboard-only navigation, reduced motion and 200% zoom. Check long names, non-Latin text, empty data, slow responses and repeated live updates. Verify visible focus, readable status text independent of color, no page-level horizontal overflow, no clipped primary actions and no lost confirmation or draft after refresh. Test reset times across time zones and daylight-saving transitions.

## Release decision

Block a release on data loss, incorrect execution targets, duplicate work, unauthorized actions or misleading completion. Record lower-priority defects with a reproducible case and an owner. A browser smoke pass covers navigation and layout only. It does not certify live execution, accessibility or recovery.

## Browser smoke test

With the scratch board running and Playwright installed outside the application, run `PLAYWRIGHT_MODULE=/absolute/path/to/playwright/index.mjs node scripts/board-smoke.mjs`. Set `BROWSER_CHANNEL=chrome` to use installed Chrome. The script uses the local scratch board on port 4778 by default. Override BOARD_URL with another loopback scratch origin. It decodes the SVG favicon at 16px, checks focus after a simulated usage refresh and looks for overlapping card columns. It covers keyboard navigation, all six destinations, all three Tasks views, a crowded Queue group injected only in the browser, and reloads at 1440, 1024, 800, 390 and 320 CSS pixels. It reports layout, JavaScript and HTTP failures. It does not approve actions or submit forms.

Use `BROWSER_ENGINE=webkit` with the Playwright WebKit browser installed to exercise keyboard navigation on that engine. Chromium uses pointer input after the initial keyboard check. The Queue fixture changes the browser response only. Run the same script on the prior release to confirm a layout regression reproduces.

The [integrity matrix](board-integrity.md) covers request conflicts, simultaneous launches, lost turns and queue recovery. For a live browser check, delay a scratch task submission, double-click Add task and verify one request and one visible task. Then block it, unblock it, start it, complete it and reload. Interrupt navigation to Rules and verify Retry returns to the requested view.

## Failure triage on a narrow board

Use an open feature with completed tasks and a long failed validation message. Select **Failed checks** and search for the project. Confirm the row shows the blocker alongside progress. Open the feature at 320, 360, 768 and 1280 pixels. Read the full reason without hover. The current stage should be visible before horizontal scrolling. Open **More** with Enter, dismiss with Escape and check that focus returns to its summary. Verify that planning remains available alongside review and that selecting Set stage dismisses the menu before the panel opens. Repeat in light and dark themes.

Open failures appear above recent and quiet work. Combine a status filter with a search that matches nothing. Clear filters should restore all rows and return focus to search. Check that long setup paths wrap inside their card.

## Provider limits

The browser smoke test injects a weekly-only account at 320px, opens it with Space and checks focus on Close. Compare Board, Queue, Sessions and launch at 320, 375, 768 and desktop widths with baseline captures. Exercise Enter, Escape, Shift+Tab, touch and refresh. Check both themes, zoom and long provider names. Confirm stale and missing windows differ from zero and that the page width stays within the viewport.

The smoke run holds a mocked comment response while the keyboard opens usage from an existing drawer. Confirm Close receives focus, the late save leaves usage open, and Escape restores the current provider and removes background inertness.

## Repository stage controls

Use scratch features with the seven built-in stages and a custom sequence that allows one extra jump. Include an unconfigured repository named `default` and check a cold profile. At 320, 390 and 800 CSS pixels in both themes, compare the strip, **More → Set stage** and **Move to … ›** with `stages` from the feature response.

- Tab through every enabled control. Check that the strip scrolls in one line and focus stays visible. Open **More** with Enter and dismiss with Escape. Focus returns to its summary. Open **Set stage** by keyboard and verify the current stage cannot be set again.
- Compare each disabled destination’s title with `why`. A disabled click sends no request. Try a forward move, a back move and the extra jump, then reload and check the home note. Profile and reserved-name notices alone must leave valid moves available.
- Break several workflow rules. Check for one amber box above the strip listing all errors. No stage can be selected. Clear a pin with **Compute it ›** and confirm the errors and refusals remain.
- Give another feature a pin its workflow no longer recognizes. Check the computed stage, **Stage set by hand** and the missing name. Use **Compute it ›** and verify normal moves return after reload. Check the console and page width throughout.
- Try Inspect → Archive in a repository with an extra `next` edge and a local bare remote. With no approved PR, expect the same refusal in the strip, Set stage and the write response. Put Archive in the note, reload and verify Inspect remains current with the reason and **Compute it ›**. Check the note stays unchanged until clearing. Repeat with a quoted `"false"` auto flag, a wrapped stages list and an unconfigured folder named `constructor`.
- Configure Outline with `start: "plan"`, `startLabel: "Write outline"` and `tab: "decisions"`. Use Enter on the stage and then the button. Expect Decisions and the planning form with its resume brief. Cancel without starting it. Check a Work view, unknown tab and a dropped “Soak test” pin alongside Stage history. Clearing it must leave the history intact.
