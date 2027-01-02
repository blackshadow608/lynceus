# Interface guide

The application uses local CSS and native controls. Load shared tokens and components from `public/style.css` first. The navigation shell, board and feature page each have a separate stylesheet. Scope selectors to their screen and reuse the tokens below.

## Modules

`public/app.js` is the entry point: routing, the live page state (`current`, `usage`, `healthReport`, …), DOM writes, and every fetch. A cohesive area with no DOM of its own moves out behind an explicit interface — a function (or a small factory) that takes its data and the exact helpers it needs as arguments, never a bare reference to an `app.js` global. `app.js` imports it back and keeps the DOM, the live state and any call site outside this task's scope (the queue page, the start form) unchanged.

| File | Owns | Takes |
| --- | --- | --- |
| `public/repo-profiles.js` | Read-only setting values and sources in Rules | `repoProfiles(profiles, { esc, head, opened })` |
| `public/stage-controls.js` | Feature tab destinations shared with workflow validation and the current stage’s session button | `TABS`, `stageStartButton(f, esc)` |
| `public/board.js` | The Board: `boardRow`, `boardView`, the "New feature" form text (`newFeatureWarnings`, `newFeatureWorktreeLine`, `slugOf`) | `boardRow(f, helpers)`, `boardView(b, ui, helpers)` — `ui` is `{ addingFeature, chip }` read from `current`; `helpers` is the formatting, badge and profile-warning functions, plus `formRepo`/`formTitle` to read the live new-feature form |
| `public/usage-drawer.js` | Pure HTML for the usage header and the "Provider usage limits" drawer body (meters, provider detail, the dependency report) | `usageHeaderHtml`, `usageWarnHtml`, `usageDrawerBodyHtml`, `healthReportHtml`, each `(data…, { esc, clock })`. `app.js` keeps the state (`usage`, `healthReport`, `healthRunning`), the DOM writes (`showUsage`, `renderUsageDrawer`) and the fetches (`loadUsage`, `checkDependencies`, `refreshUsagePanel`) |
| `public/plugin-tasks.js` | The task list of a plugin's note | `pluginTasks(data, { esc, plain, more })` |
| `public/notepick.js` | Type-to-filter of the new-task note picker | `matchNotes(notes, query)` |
| `public/swapbase.js` | Swapping a folder's base/profile/rules into a draft prompt | `swapBase`, `swapProfile`, `swapRules`, `fillPrompt`, `swapFolder`, `launchPrompt` |
| `public/list-filter.js` | Row visibility and temporary expansion of matching Board groups | `filterList(root, options)` takes the mounted list, active filters, saved expansion state and empty indicator. |
| `public/health-check.js` | Dependency report and single-flight request state | `createHealthCheck(request, repaint)` takes the transport and redraw callbacks. Only the drawer decides when to render. |
| `public/queue-plan.js` | Ordered preview, manual and blocked groups, provider labels | `queuePlan(snapshot)` preserves server admission and order. `runLabel(run, sessionId)` prefers the running session's provider. |
| `public/provider.js` | Per-provider start args, the model/approach pick and the run step | see `docs/sessions.md`, `docs/codex.md` |
| `public/preflight-box.js` | The start form’s [readiness box](sessions.md#provider-readiness-before-a-session-starts) | `preflightBoxHtml(state, { esc })` takes `'no-folder'`, `'loading'`, `'error'`, `null`, or the preflight answer with `provider`. `app.js` owns the request and Start button. |

`newFeatureWorktreeLine` also accepts the latest `{ repo, base }` for the open form. The sentence follows this preview on title edits. Only the button carries the choice to submit. Both creation forms keep an automatic behind-only suggestion separate from an explicit radio choice. After a refused suggestion they refresh the comparison in place and preserve the draft.

Each has a direct test importing it (`test/<name>.test.mjs`), so its behaviour is checked without slicing `app.js`'s source. A test that still needs a slice of `app.js` (something not pulled into its own module, such as `applyFilter` or `checkDependencies`) stays a slice: do not pass it fixtures that belong to an extracted module instead.

## Tokens

Dark is the `prefers-color-scheme: dark` block; light is `:root`. Both keep the same names.

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--page` | `#f5f5fa` | `#101218` | page canvas |
| `--surface` | `#ffffff` | `#171a22` | cards, drawer, raised blocks |
| `--raised` | `#ffffff` | `#232838` | buttons, the active tab, a notch above the surface |
| `--ink` | `#14151e` | `#edeef2` | titles, body text |
| `--meta` | `#5c6278` | `#9aa1b0` | secondary text: dates, counts, captions |
| `--line` | `#e2e1ee` | `#272c38` | hairline dividers |
| `--line-strong` | `#c7c6da` | `#3a4150` | input and button borders |
| `--wash` | a faint ink tint | a faint white tint | hover background on a row or tab |
| `--track` | `#e2e1ee` | `#2b303c` | the empty part of a meter or progress strip |
| `--blue` | `#6653d9` | `#6653d9` | the one solid primary: a primary button, the current stage, a focus ring. White text on it always (`--on-blue`) |
| `--link` | `#4f3dbd` | `#a99aff` | the accent: links, the "doing / review" badge, a stage word. Periwinkle in dark; a darker shade of the same hue in light, so it still passes 4.5:1 on white |
| `--blue-bg` | `#ece8fb` | `#1d1838` | the tint behind an accent badge |
| `--amber` / `--on-amber` / `--amber-bg` | `#f5ac0f` / `#1a1406` / `#fff5da` | `#f5b42a` / `#1a1406` / `#2b2210` | "needs you" |
| `--good` / `--good-bg` | `#10782a` / `#e3f4e6` | `#4fc45f` / `#13291a` | "done" |
| `--red` | `#b82532` | `#ff8285` | "stalled" / a failed check |
| `--grey-bg` | `#ecebf3` | `#1d2129` | a neutral chip or "blocked / cancelled" badge |
| `--shadow` / `--scrim` | | | card shadow; the drawer's backdrop |
| `--sans` / `--mono` | | | system sans; the monospace stack for code, ids and the terminal screen |

Run `node --test test/design.test.mjs` after changing the palette. It checks the main text, link, primary button and status pairs at 4.5:1 in both themes. The failed badge uses a 14% red tint over the surface. Keep that calculation in sync with the test. Always pair status colours with text.

## Type and spacing

Use one 27px page title and 16px section headings, both at weight 650. Body text is 14px, supporting text 12px. Keep monospace for code, identifiers and transcripts. Use 8, 12, 16 and 24px spacing and allow long content to wrap on narrow screens.

## Controls and panels

- Use `.btn.primary` for the main action, `.btn` for secondary actions and `.btn.small` in dense rows. Keep a visible focus ring.
- Use `.badge` with a state class such as `.b-done`. Show counts separately from the state.
- Use `.card` for grouped content and `.form` for inputs. The shared corner radii are 12px and 8px respectively.
- Open details and forms with `showDrawer`. Give the panel a title, move focus inside and return focus on explicit dismissal. If a live update replaces the opener, preserve its equivalent on the new screen. Escape closes the drawer before a background menu. The board search shortcut stays inactive while the drawer is open.
- Use `.ptable` for tabular data. For long values on small screens see `.usage-tokens` and its fixed layout below 620px.

## Verification

Follow [Board QA](board-qa.md). Use a scratch vault, real browser clicks, keyboard navigation and a long project name. Check both themes. Refresh each route and test an empty list, a failed check and an interrupted request. Use only fixture data in documentation screenshots.

## Compact account limits

Use one provider button per row in the 192 px sidebar. Show the smallest fresh remaining percentage and its window. Stable adapter order breaks ties. Use the same selection in the narrow header, even when only a weekly limit exists. Show full details on activation, preserve the provider across refreshes and return focus by ID. The panel supports keyboard and touch and requires no hover. See [usage adapters](usage-providers.md).

The usage dialog makes background navigation inert until dismissal. It shows the selected provider’s exhausted windows and source errors. Keep the model name in the details and use 7d for its compact weekly label.

Opening usage from another drawer starts a new focus cycle. A delayed save from an earlier panel must not close that dialog or change its focus.

## Feature creation and review

New feature previews a separate identifier beneath the display name. Board and server share public/feature-id.js. Choose another identifier on collision. Review → Record my review lets the reviewer save findings or explicitly confirm a review without findings. The latter requires completed work, no outstanding comments and an empty text box.

## Setup guide

Keep scope and read-only preview in the existing drawer, before the launch controls. Show the stage summary first with a native disclosure for check details, sources and limitations. Render text only. A directory edit clears stale evidence and the package prompt. Preserve the explicit provider choice and return focus to the opener on Escape.

Review shows code state separately from comments. The owner link in Needs you opens Review. Approval pending and Check PR head describe the linked PR separately. The review form keeps its original observation while editing.

## Owner steps in Work

Show the original confirmation request and the reason a dependent ticket cannot start. A mixed feature shows each open #me item once and says whether it affects stage progress. Keep the task accessible from Work even when ticket progress is complete.

Show the card’s Plan rule on the Plan tab, including when there is no document. The stage button opens that tab directly.
