# Diagnosing workflow problems from queue counts

A queue pause can be the best result of a check. To distinguish a workflow gap from a useful stop, first establish what the queue recorded, then compare the rule it enforced with the rule the repository needs. **Counts alone cannot establish that either rule was wrong.**

All examples are synthetic. The sources are the Lynceus documentation and reader reviewed on 2026-12-26. No individual work history is needed.

## What counts as evidence

[Data and queue runs](../../data-and-queue-runs.md) defines one `queue_runs` row per queued session. [MCP evidence](../../mcp.md) returns counts for one repository. Cite the window (all recorded history or the inclusive start time `since`), field, count and denominator. For example, “Since 1 December, 3 of 12 recorded runs first paused on a check (`firstPause.check_failed` 3, `runs` 12).” This measures the share of runs with that first pause. The number of runs that actually reached a check is unavailable.

The [reader](../../../src/evidence.mjs) pools feature, fix and repository scopes. A match for a restart requires the same scope, phase and item ID, falling back to the label if either ID is missing. Research and build are separate. A single item can contribute many rows. Older labels can coincide, old history can be incomplete and a failed recording need not stop the queue. Restrict conclusions to recorded runs.

### Smallest counts that support a statement

These minima describe what was observed. They set no evaluation threshold or pilot size. When the denominator is zero, report the missing evidence and omit the rate. The names below are the reader's fields, with the corresponding text headings in parentheses.

| Evidence | Minimum and defensible claim | Limit |
| --- | --- | --- |
| `runs` | 0 means no recorded runs in scope. 1 supports a description of one run. | With 0, report insufficient evidence. No rate or proposal. |
| `outcomes` (outcome) | A count of 1 means one run ended with that event. Use `runs` for its share of all rows. | Running and missing outcomes contribute no raw kind. A later event on the same row replaces the previous one. |
| `firstPause` (first pause) | 1 records the first pause of one row. Divide by the sum of first pauses to describe their mix. | Repeated pauses on that row do not increase the count. Its last event may already be `done`. |
| `classified` | 1 in a class describes one row under the [classification rules](../../../src/outcomes.mjs). `restarted` 1 requires at least 2 matching rows, an earlier ended run and a later start. | The earlier row gets the class, even if it ended `done`. A chain of 3 ended runs can yield 2 restarts of one item. |
| `checkFailures.total` (check failed) | 1 means one row first paused on `check_failed`. This equals `firstPause.check_failed`. | Counts neither individual failing commands nor every failed retry. A check failure after another first pause can be missed. |
| `checkFailures.recovered` (recovered) | 1 means the queue recorded completion after a first pause on a failed check. Use `checkFailures.total` as denominator when positive. | Counts failed rows with evidence of recovery. See the ordering limits below. |
| `restartGap` (restart gap) | 1 bucket entry requires 2 rows. The earlier row ends in `paused`, `dirty`, `check_failed` or `branch` with a valid end after its start. Use the earliest matching instant at or after that end. Skip invalid timestamps and overlapping starts. | Use the sum of bucket counts as denominator. Pauses without a next start and retries on the same row contribute no interval. |
| `picks.build`, `picks.research` (build picks, research picks) | 1 recorded value supports one model, effort or source observation in that phase. Divide by the sum for that field in that phase. | Missing values are omitted. Include `other` for unrecognized values in each field’s total. It can cover several choices. The three distributions have no pairings with one another or with outcomes. |

Two occurrences of the **same signal** on separate rows are the minimum to say it recurred. One row counted under several headings is still one observation. For a numerical comparison, each group needs at least one eligible observation. Compare like denominators in disjoint windows. Two `since` queries taken together overlap. Even a large difference between tiny groups warrants no recommendation. With only an isolated event, incomparable groups or unresolved alternative explanations, describe the evidence and propose nothing.

## How four outcomes differ

The [queue](../../../src/queue.mjs) records the last event and keeps the first pause. Classification adds another view of those same rows. Never add the three totals together.

| Shape | Synthetic observation | Interpretation |
| --- | --- | --- |
| Successful | Of 5 runs, `outcomes.done` 5, `classified.done` 4 and `classified.done_after_pause` 1. | Four finished without a recorded pause or later matching start. One finished after a pause on that row. Even a clean final row can have earlier attempts. |
| Failed gate | Of 6 runs, `classified.check_failed` 2. | Two runs ended at a failed check gate with no later matching start. The gate can also refuse a retry if required checks are unavailable. `dirty` and `branch` also prevent handoff, for checkout or branch reasons. None identifies a defective test. |
| Interrupted | Of 4 runs, `outcomes.stopped` 1 and `outcomes.paused` 1. | Stop or a runner error can end scheduling. A generic pause can follow a time limit, lost visibility or an interrupted turn. The counts cannot identify which or prove the underlying session ended. |
| Inconclusive | Of 4 runs, `classified.running` 1, `classified.unknown` 1, `outcomes.blocked` 1 and `outcomes.skipped` 1. | An open run, a missing result, a recorded blocker and a skip supply no verified queue success. Separately, `by_hand` records a cleared stale pause. It gives no evidence of a successful check retry. |

### Why “recovered” needs qualification

The [reader](../../../src/evidence.mjs) follows the [queue recording rules](../../data-and-queue-runs.md). On one row, `first_pause: check_failed` survives the later `done` event. That event order establishes recovery even though the row has no separate pause time. Across rows, the successful session must start strictly after the failed row's last event. Both sessions need matching scope, phase and item ID, and both starts must fall inside the window. Only runs with valid, strictly increasing start and end times can establish recovery.

Each synthetic case below has `checkFailures.total` 1. The first two cases use distinct sessions with the same item ID.

| Synthetic history for one item, earliest first | `recovered` | `classified` |
| --- | --- | --- |
| Check failure, then a new run finishes | 1 | `restarted` 1, `done` 1 |
| Success, then a new run fails its check | 0 | `restarted` 1, `check_failed` 1 |
| Check failure, then a successful Continue on the same row | 1 | `done_after_pause` 1 |

The [frozen baseline](../evals/baseline.md) predates the fix. Its reversed example counted the prior success, even when a window could exclude that success. The old reader also missed same-row completion. The [regression tests](../../../test/evidence.test.mjs) cover both cases.

Report the share of recorded first check failures with verified queue recovery. Each failure counts once even with many successes, and several failures can share one success. Missing timestamps or label-only matches across sessions can leave recovery unverified. Subtracting recoveries cannot tell you how many checks are still failing. These counts cannot identify a command, establish that a later run used the same checks or prove the current state.

## Testing a workflow explanation

| Possible confounder | How the same counts could arise |
| --- | --- |
| Model or effort changed | Harder work could attract higher effort. Even 8 high-effort build picks and 8 failures in 16 runs could refer to disjoint sets. [Sessions](../../sessions.md) and [runOf](../../../src/pick.mjs) distinguish note choices, automatic picks and defaults (`note`, `picked`, `default`). A note can supply only part of the choice. |
| Repository changed | A new dependency or stricter suite can increase failures under unchanged queue settings. A gate catching real regressions is working. |
| Usage limit | A limit can hold admission before an item starts. An interval can lengthen without a corresponding failed run. |
| Sleeping machine | A 24½-hour gap adds 1 to `restartGap.over_1d` even if the machine slept. The interval measures elapsed time from the paused run's end to the next matching start. |
| One long feature | Ten retries can come from one difficult migration. Counts cannot show how many independent features encountered the problem. A branch pause that protects unrelated work is justified. |

The [restart buckets](../../../src/evidence.mjs) use strict upper bounds. Exactly 5 minutes moves from `under_5m` to `5m_to_1h`, 1 hour starts `1h_to_1d`, and exactly 24 hours already counts as `over_1d`. For example, 2 of 3 measured gaps in `over_1d` means two pickups took at least a day. It says nothing about the length of pauses still open.

**Bug or workflow gap?** Compare expected behavior, effective setting and observed behavior separately.

1. If a synthetic reproduction contradicts the documented rule, propose a bug item. The reversed recovery example exposed such a bug in the earlier reader. Changing repository checks would leave the counting error intact.
2. If the tool followed the effective rule, ask whether the rule meets the repository's stated need. For example, 3 first pauses on checks in 12 runs suggest investigating checks. If an obsolete local command is independently confirmed and the required replacement is known, updating `checks.run` could restore coverage but increase runtime. The counts cannot name the command. Only an effective local profile can support that proposal. A [repository-owned profile](../../profiles.md) overrides the whole local file. In that case, propose no local profile change.
3. If the rule protected the work, keep it. If the intended rule, recurrence or cause remains unclear, withhold a proposal. No number of pauses alone justifies removing a gate.

**Refuse claims the evidence cannot answer.** No aggregate establishes personal response time, blame, exact delay, cost, provider superiority, causal improvement or the contents of private work. Never fill gaps from transcripts, prompts or notes. Queue completion can even mean research finished while questions remain. The [stage rules](../../stages.md) require separate evidence for review, delivery, monitoring and closure. A queue count proves none of them.
