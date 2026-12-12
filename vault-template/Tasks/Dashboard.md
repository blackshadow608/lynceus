# Dashboard

> [!tip] Process — [[Workflow/04 Flows|flows]] · [[Workflow/03 Rules|rules]]
> **W1 Daily** capture → [[Tasks/Inbox]] or "+ New task" · evening: Inbox → notes (Move), empty · ≤ 3 `[/]`
> **F3 Plan** `#now` this week · `#next` next week · nothing else
> **W2 Weekly** `#next` → `#now` · stale `[-]` · 3–5 `⏫` — bulk edits on the Tasks page
> **W4 AI** `#ai` + `repo:` + `done when:` → "Start ›" / "Queue ›" on the Tasks page
> **P20 Tasks page** Lynceus `localhost:4777/#/board-tasks`
> [[Tasks/Backlog]] · [[Tasks/Done]] · [[Workflow/README]]

Queries only (P3, R3): this note needs the Obsidian Tasks plugin. Write tasks in their own notes.

## In progress (max 3)

```tasks
filter by function task.status.symbol === '/'
```

## This week (#now)

```tasks
not done
tag includes #now
sort by priority
group by filename
```

## Next week (#next)

```tasks
not done
tag includes #next
sort by priority
group by filename
```

## Promised dates

```tasks
not done
has due date
sort by due
```

## Inbox

```tasks
not done
path includes Tasks/Inbox
```
