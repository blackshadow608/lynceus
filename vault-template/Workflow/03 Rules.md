# 03 Rules

Limits and must / never. Index: [[Workflow/README]].

| ID | Rule |
| --- | --- |
| R1 | Max 3 of my tasks `[/]` at a time, across all notes. A warning only: the Tasks page (P20) shows "In progress N / 3", red above 3, and refuses nothing. |
| R2 | The Inbox (P2) is empty at the end of each day. |
| R3 | Never write tasks in views (P3, P4, P5). In a plugin note (P22) change only the state box. |
| R4 | Never delete or move a done task (F7). |
| R5 | A task belongs to exactly one note. No copies. |
| R9 | `/to-spec` and `/to-tickets` write to P8 (`Plans/<repo>/<feature>/`), `/handoff` to P9 (`Handoffs/<repo>/`), unless I name another place for that work. Never `.scratch/`, never a temp folder, never an issue tracker on their own. |
| R12 | Secrets (tokens, keys, passwords) never go into the vault: it may be synced or pushed somewhere. |
| R13 | A change to anything in `Workflow/` → one line in [[06 Changelog]]. |
| R14 | My rules vs a repo's rules: plans, specs, tickets and tasks follow mine and stay in the vault (P1, P7, P8, R9). Code, branch base, commits, checks, ADRs (P16), PR, deploy and monitoring follow the repo's: its own files first (`CLAUDE.md`, `AGENTS.md`, its `docs/agents/delivery.toml`), then my profile of it (P21), then my rules, which fill only what the repo does not say. A repo's own ticket system is a code-side record, like a PR: when the repo's rules ask for it, the agent keeps it too; the vault task stays the plan. A repo that wants its spec in the repo keeps it there; then the vault keeps the feature note (goal, decisions, tasks, worktree) with a link to the repo spec, and Lynceus runs the feature from it. |
| R15 | An agent merges only when the repo's rules allow it (P21 key `deliver.merge = "agent"`, or its `CLAUDE.md` / `AGENTS.md`) or I say so for that work; else it stops with the PR or branch ready. Lynceus itself never merges. |
| R16 | Never run git in the vault: no branch, no commit, no reset. The vault is notes, not a code repo; when it is synced by git, its own sync plugin commits the notes. |
