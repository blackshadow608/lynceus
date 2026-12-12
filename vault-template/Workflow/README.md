# Workflow — index

How I organise tasks, plans, AI work and the setup around Lynceus. **Single source.** Every other place (`~/.claude/CLAUDE.md`, a skill, a prompt of Lynceus) links here by ID and does not restate.

| File | Holds | IDs |
| --- | --- | --- |
| [[01 Places]] | where each kind of thing lives | P1… |
| [[02 Task format]] | how a task line is written; the note formats Lynceus reads (F12–F16) | F1… |
| [[03 Rules]] | limits and must / never rules | R1… |
| [[04 Flows]] | step by step: daily, weekly, give work to AI, feature work in any repo (W8) | W1… |
| [[05 Automation and setup]] | what runs by itself; the files outside the vault | A3, S2, S20 |
| [[06 Changelog]] | dated changes to anything here | — |
| [[07 Gaps]] | open contradictions, gaps, ideas | G1… |

This is the starter edition that comes with Lynceus. Change it to fit your work: it is your copy now. The task views (`Tasks/Dashboard.md`, `Backlog.md`, `Done.md`) need the Obsidian community plugin **Tasks**.

## How to add something

1. Find the one file it belongs to (table above). Never put it in two files.
2. Add it with the next free ID. IDs are never reused; a removed statement becomes `~~P6~~ removed YYYY-MM-DD, see 06 Changelog` (P6 is only an example here).
3. Anything outside `Workflow/` that needs it (`~/.claude/CLAUDE.md`, a skill, a prompt) references the ID: `(see W8)`.
4. Add one line to [[06 Changelog]] (R13).

Lynceus and its prompts name some IDs and file names. Keep those, or the tool's rules point to nothing: the Rules page (`#/rules`) shows the files, and the MCP tool `rule <id>` reads one rule.

## How to audit (gaps and contradictions)

Say "audit workflow" to an agent. It must:
1. Read every file in `Workflow/`, `~/.claude/CLAUDE.md` (S2) and the Rules page of Lynceus.
2. Report: (a) two statements that disagree, (b) a statement outside `Workflow/` with no ID reference, (c) a file in an S row that does not exist on disk, (d) a flow step that uses a place with no P row.
3. Write findings to [[07 Gaps]], not fix silently.
