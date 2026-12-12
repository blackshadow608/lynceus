# 01 Places

Where each kind of thing lives. One row = one kind. Index: [[Workflow/README]].

`<repo>` is the folder name of a git repo under the projects folder (the `projectsDir` setting of Lynceus, default `~/projects`).

| ID | Thing | Place | Written by |
| --- | --- | --- | --- |
| P1 | My tasks, AI tasks | the note they belong to (a project note or a feature note, P7), section `## Tasks` | me, agent |
| P2 | Unsorted tasks | `Tasks/Inbox.md` | me |
| P3 | View: now | `Tasks/Dashboard.md` — queries only (Obsidian Tasks plugin) | — |
| P4 | View: all open | `Tasks/Backlog.md` — queries only | — |
| P5 | View: all finished | `Tasks/Done.md` — queries only | — |
| P7 | Plan, proposal, research (not an ADR). For a feature: its one feature note (goal, decisions, tasks, worktrees; F12, W8). For a project with no single feature: `Plans/<repo>/project.md` | `Plans/<repo>/<slug>.md`. A repo with its own spec rule keeps the spec in the repo (R14); the P7 note stays the feature note and links to it | me, agent |
| P8 | Feature spec and tickets; build progress of a ticket | `Plans/<repo>/<feature>/spec.md` and `Plans/<repo>/<feature>/issues/<NN>-<slug>.md` (F13), beside the feature note `Plans/<repo>/<feature>.md`. Review rounds: `Plans/<repo>/<feature>/reviews/round-N.md` (F14). `/to-spec` writes the spec here, `/to-tickets` the tickets, `/implement` the progress into the ticket file. The skills do not know this place: this row and R9 tell them. For the skills the issue tracker is local markdown in these files, in place of `.scratch/<feature>/…` | agent |
| P9 | Handoff: the state of unfinished work for the next session | `Handoffs/<repo>/<YYYY-MM-DD>-<slug>.md`. `/handoff` writes it here, not into a temp folder | agent |
| P16 | Decisions and words of a repo | the repo's `docs/adr/` and `CONTEXT.md`, when the repo keeps them | agent, by the repo's rules |
| P18 | Workflow rules (this) | `Workflow/`. Read-only view: the Lynceus Rules page `http://localhost:4777/#/rules` (also checks which agent entry points point here, S2, S20). Second way to read it: the Lynceus MCP tool `rule <id>` (one ID such as `P7`, or one file) | me, agent (never Lynceus) |
| P19 | Feature worktree: where all sessions of one feature run | folder, branch and base from the repo profile (P21); no profile: `<projects folder>/<repo>-<slug>`, branch `<branchPrefix>-<slug>` (just `<slug>` when the setting is empty), made from the branch the main checkout is on. Listed in the feature note (P7) under `## Worktrees`: `- <repo>: <folder> — branch <branch>`, one line per repo | Lynceus: "New feature" or "Make worktree" makes it, "Remove worktree" removes it |
| P20 | Tasks page: all open tasks, tickets, review comments and one "needs you" line per plugin (P22) in one view; edits one task line at a time, only on my click, or from the MCP call of the same button (`http://localhost:4777/#/board-tasks`; the MCP tools `tasks`, `tickets`, `next`, `features` read the same). It is a view of P1 / P2 notes, not a place: it never holds a task | Lynceus reads P1, P2, P8, P22 (a count only) | me (exact-line edits of P1 / P2 notes); never P3–P5 or `Workflow/` |
| P21 | Repo profile: the repo's own rules as settings — base branch, branch name, worktree links and setup, checks, PR step, deliver, monitor, cleanup (R14). Format: `delivery.toml` (Lynceus `docs/profiles.md`) | the repo's `docs/agents/delivery.toml` when the team keeps one; else `profiles/<repo>.toml` in the Lynceus folder (the `profile.dir` setting). No file: the defaults | me, agent |
| P22 | Plugin notes: a list a plugin of Lynceus keeps up to date by its schedule (A3), one task line per item (F16). I change only the state box: `[ ]` to do, `[/]` asked someone, `[x]` done; the plugin keeps it across runs. Lynceus shows the list on the plugin page (`http://localhost:4777/#/plugins/<name>`), not in the queue or the Tasks page list | `Tasks/plugins/<name>.md` | the plugin (A3); me: the state box only |
