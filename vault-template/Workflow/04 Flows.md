# 04 Flows

Step by step. Each step names the place (P), format (F) or rule (R) it uses. Index: [[Workflow/README]].

## W1 Daily

1. Open the Tasks page of Lynceus (P20), view "by week". Pick ≤ 3 tasks → state "In progress" (`[/]`, R1). The Dashboard (P3) in Obsidian shows the same.
2. New thought → "+ New task" on the Tasks page (lands in the Inbox, P2), or one line in the Inbox by hand. No sorting now.
3. Evening: each Inbox task → its note (P1) with "Move to another note" in the task panel (moves the sub-lines too; the "No owner" group has "add me" / "add ai" for the owner tag, F2) + maybe week `#now` / `#next` (F3). By hand in Obsidian also works. Inbox empty (R2).

## W2 Weekly (15 min)

1. Tasks page (P20), "by week": tick every row of Next → bulk Week = Now (F3). By hand: search `#next` → replace all with `#now`.
2. Backlog (P4, or the Backlog section on the page) → tick stale rows → bulk State = cancelled (`[-]`); tick 3–5 → bulk Priority = high (`⏫`, F5); tick next week's → bulk Week = Next. A bulk edit writes all lines or none.
3. AI queue: every `#ai` has `repo:` and `done when:` (F8). A row without them says "agent cannot start".
4. Optional: "audit workflow" ([[Workflow/README]]).

## W4 Give work to AI

1. Write an `#ai` task with `repo:` and `done when:` (F2, F8) in its note (P1). `#now` if this week.
2. In the Tasks page (P20): "Start ›" on the row opens the start form (folder, full prompt; the session starts only on my click), "Queue ›" opens the Queue page for the whole queue.
3. Agent: `[/]` → work → `[x]` + `result:` (F9), or back to `[ ]` + `blocked:`. I can set `blocked:` myself too (F9); it shows in "Needs you".
4. Work with a plan, a spec or more than one session is a feature: W8.

## W8 Feature work, any repo (the one flow for agent work)

plant → plan → tickets → build ↔ review → deliver → monitor → done. A feature is work with a plan, a spec or more than one session; a quick fix with one PR needs no feature (W4). Each step follows the repo's rules (R14, profile P21). Lynceus runs each step from the feature page (the stage strip); every session starts only from my click on a form that shows the folder and the prompt.

**Driver (Lynceus MCP, `docs/mcp.md` in Lynceus).** The same steps can run from one session, the driver, with the Lynceus MCP tools instead of my click: `next <key>` (where the feature stands, what the step list offers, the `Do now:` lines) → `do <key> <step>` (the page button of that step, with its checks) → `wait <key>` (until an item ended, the queue paused, an agent waits or the stage moved) → `next` again, until the feature is ready to merge. The driver does by itself: answer a waiting agent from the plan (`agents`, then `agent_reply` with the fingerprint), continue a paused queue (`queue_op` resume), stop a stalled session (`agent_stop`), drop a wrong review comment (`comment_drop` with the reason). The driver asks me: before `do close`, before any merge (R15 stays: Lynceus never merges), when a usage limit is spent (`do` and resume are refused), and when the plan has no answer for a waiting agent. A session that Lynceus started for an item (build, review, fix, deliver …) does not call the tools that act; every prompt but `plan` says so. One rule by ID: the MCP tool `rule <id>`.

1. **Plant.** Lynceus "New feature" → feature note `Plans/<repo>/<slug>.md` (P7) + worktree (P19), when the repo has a git folder under the projects folder. Base branch, branch name, links and setup come from the profile (P21). The note gets `**Kind:** feature` and no `**Stage:**` line, so the stage is computed (F12). An older feature: "Make worktree" on its page. No profile: base = the main checkout's branch, setup = `worktreeSetup` in the Lynceus settings.
2. **Plan.** Decisions → `## Decisions` of the feature note; `/to-spec` → P8 (R9). An ADR, when the repo wants one, goes in the repo (P16). The planning session may run in any folder: it links to the feature by the home note it reads and writes. It makes no worktree, moves no branch and deletes no ticket file by itself: it names the Lynceus button ("Make worktree", "Remove worktree") or asks, and waits (the `plan` prompt says so).
3. **Tickets.** `/to-tickets` → P8 `issues/NN-*.md` (R9), or `#ai` tasks in the feature note (F8). What a ticket is: F13. Check: `npm run -s tickets -- <repo>/<slug>` in the Lynceus folder prints the tickets as the tool reads them (`Cannot start: <why>`, `missing: …`). The step ends with a ticket review: "Review tickets ›" on the feature page starts a session with two reviewers (technical: repo rules, code, worktree, data; scope: spec, feature note, F13). It writes a round with `**Kind:** tickets` (F14); a blocker also sets the ticket to `needs-human`. "Fix all" fixes the tickets in the vault, no code. Then the build.
4. **Build ↔ review.** Every session and the queue run in the worktree. `/implement` writes progress into the ticket file (P8). After each item the queue runs the repo's checks (P21 `[checks] run`; no profile: `checks` in Lynceus `workflow.json`). Internal review rounds (`reviews/round-N.md`, F14; one review per worktree folder, its `**Repo:**` line says which) → "Fix all" in that repo's worktree → until a round has no open comment. Then "Open PR ›" (when the profile has `[review] pr`): the agent runs the repo's PR step and writes `**PR:**` (F12). "Read PR comments ›" turns new PR review comments into the next round (with a `**PR:**` line); its fixes push to the PR branch; every other prompt says "do not push". Until approved. A repo with no remote has no PR: the last internal round ends the step.
5. **Deliver.** By the repo's rules (P21: deliver doc, merge method). "Deliver ›" starts the session. Merge: R15: the agent merges only with `[deliver] merge = "agent"` or the form's box "Agent may merge"; else it stops with the PR or branch ready and I merge. Lynceus itself never merges. The stage moves on when every PR is merged (no remote: the branch is in the main checkout's branch).
6. **Monitor.** By the repo's rules (P21). Usual rule: the first production run after the merge succeeded → success. The agent picks how to check (now, a scheduled re-check, an MCP query), by what the task and the tools allow, and writes the result in the feature note. "Monitor ›" starts the session; the agent writes `**Monitored:** YYYY-MM-DD ok|failed <what it saw>` (F12; `ok` only with proof). A run not due yet gets no line, only a `#me` task with 📅 and a `**Now:**` line. An `ok` line moves the stage to Done by itself.
7. **Done.** One cleanup list on the feature page: "Remove worktree" per repo (refused while work is uncommitted or unmerged; merged PRs of that repo count as merged; the branch stays), tickets closed (P8 status; tracker keys in the feature note are listed for the agent to close), the profile's `[done] steps` (P21), `**Closed:**`. "Clean up ›" runs a session in the main checkout for the tickets and the steps; "Close feature" (my click) writes `**Closed:**`.
