# 02 Task format

Obsidian Tasks plugin syntax. Index: [[Workflow/README]].

```
- [ ] #me #now [ABC-123] Review the config check ⏫ 📅 2026-11-06
- [ ] #ai [DEV] Add a cache to the search page
  - repo: my-app
  - done when: the second search is served from the cache; tests green
  - context: [[Plans/my-app/search]]
```

| ID | Part | Rule |
| --- | --- | --- |
| F1 | Status | `[ ]` todo · `[/]` in progress · `[x]` done · `[-]` cancelled |
| F2 | Owner | exactly one of `#me`, `#ai` |
| F3 | Week | `#now` this week, `#next` next week, none = backlog. The only scheduling tool. |
| F4 | Key | A tracker key (the `ticketKey` setting of Lynceus, e.g. `ABC-123`) or `[DEV]` / `[FIX]` first, like commit messages. Optional on my own (`#me`) tasks; the Lynceus new-task form puts `[DEV]` on an `#ai` task and no key on a `#me` task |
| F5 | Priority | `⏫` high, `🔼` medium, none normal |
| F6 | Due date | `📅` only when a date was promised to someone |
| F7 | Done | `[x] … ✅ YYYY-MM-DD`; the line stays in its note |
| F8 | AI context | `#ai` needs sub-lines `repo:` and `done when:`; optional `context:`. `repo:` = one folder name directly under the projects folder (not a git worktree) or `none` |
| F9 | Result / block | agent adds `result: <PR / commit / note>` or `blocked: <reason>`. I can block a task too (Lynceus "Block" in the task panel): box back to `[ ]` and a `blocked:` line; a new state removes it, except cancelled (a cancelled task keeps it: the record of why it was dropped) |
| F10 | Description | One line only (the Tasks plugin shows only the first line). Write `<action> — ctx: <short context> — [source](link)`. Longer context → own note, link it. Sub-lines (F8, F9) are for the agent; views do not show them. |
| F11 | More sub-lines | Read by Lynceus under a task (or a review comment): `model:` / `effort:` (the session's model, wins over the pick), `research: first` → `research: done` (research before the build), `finding:`, `question:`, `answer:` (one `answer:` right after its `question:`). |

## Note formats Lynceus reads

Lynceus finds these by exact name. A rename breaks a view with no error: change the row and the tool together.

| ID | Note | Names |
| --- | --- | --- |
| F12 | Feature or project note (P7; project: `Plans/<repo>/project.md`) | `# Title`; above the first `##`: `**Problem:**`, `**Goal:**`, `**Approach:**`, `**Kind:** feature` (marks a loose `Plans/<repo>/<slug>.md` as a feature; "New feature" writes it), `**Stage:**` (set by hand: wins over the computed stage, and also marks a feature; "Compute it ›" on the feature page removes it; with no Stage line the stage is computed, and Plan holds when the note has an `**Approach:**` line, a decision, a spec or plan file, or tickets / tasks), `**Now:**`, `**Next:**`, `**Closed:** YYYY-MM-DD`; sections `## Decisions` (items `- YYYY-MM-DD what — why: reason`), a section whose heading has "question" (items; answered = `~~question~~ Answered YYYY-MM-DD: …` or `[x]`), `## Tasks` (F1–F11), `## Worktrees` (`- <repo>: <folder> — branch <branch>`, P19), `**PR:** <GitHub PR url>` (one line per PR, written by the agent; stages Build and review and Deliver read it), `**Monitored:** YYYY-MM-DD ok <what>` (or `failed`; the last one counts; `ok` ends stage Monitor) |
| F13 | Ticket (P8 `issues/NN-slug.md`). A ticket is agent build work in a repo where the feature has a worktree; the last ticket is verify. Never a ticket: a PR, deliver or monitor step (W8 stages), a step of mine (a `#me` task), a copy of an open task (R5). Check how Lynceus reads them: `npm run -s tickets -- <repo>/<slug>` in the Lynceus folder | `**Status:**` (`ready-for-agent`, `needs-human`, `done`, `cancelled`, optional `(<reason>)`), `**Blocked by:**` (`none` or ticket numbers as in the file names: `03, 04`), `**Repo:**`, `**Model:**`, `**Effort:**` (also for its research session), `**Research:** first` (then `done`) with a `## Research` section (F11 lines), an `owner #ai` line (`owner #me` = it needs me), `## Done when` boxes, `## Result` |
| F14 | Review round (`<feature>/reviews/round-N.md`, or `Plans/<repo>/reviews/` for a project) | `# Review round N — <title>`, `**Round:** N`, `**Date:** YYYY-MM-DD`, under it `**Repo:** <repo>` (the git repo reviewed; fixes run in the feature's worktree of it; none = the feature's repo) and, for a round read from a PR, `**PR:** <url>` (its fixes push to the PR branch); for a ticket review (W8 step 3) `**Kind:** tickets` (its fixes change the tickets in the vault, no code), `## Comments` with one `- [ ] <problem, file:line, what to do>` per comment (F1 states; F9 sub-lines) |
| F16 | Plugin note (P22) | Written by its plugin (Lynceus `plugins/<name>/`, `docs/plugins.md`; an example in `examples/plugins/`). Each task line ends with a block id (` ^<plugin>-<id>`): the key that keeps my state box across runs; a done mark puts `✅ <date>` before the id |
