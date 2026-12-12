# Done

Every finished task in the vault, newest first. Tasks stay in their own notes; this is a view (P5, R3). [[Tasks/Dashboard]] · [[Tasks/Backlog]]

## By month

```tasks
done
group by function task.done.format("YYYY-MM")
sort by done reverse
limit 1000
```

## By note

```tasks
done
group by filename
sort by done reverse
limit 1000
```

## Cancelled

```tasks
status.type is CANCELLED
group by filename
```
