# Review one repository’s workflow

Use this guide with Claude or Codex. If the goal is unclear, ask **“What would you like to learn about this repository’s queue?”** Keep the diagnosis and proposals read-only.

## 1. Set the scope

Use only the read-only Lynceus MCP tool [`evidence <repo> [since]`](../mcp.md) for run history. Pass the exact repository from the prompt. State the repository and window above the findings. Omit `since` for all recorded history. For a requested window, give the inclusive cutoff for run starts (a date means midnight UTC, a timestamp needs a time zone).

If the tool fails or refuses the name, report that and stop. Never query another repository or treat a failed read as zero runs. Never read or quote transcripts, prompt bodies, notes, private logs or individual runs. Keep private paths, labels, session IDs and other repositories out of the report.

## 2. Cite each observation

Write one claim per line with the **exact dotted field and integer count** beside it. Include the denominator for a share. For example, fill in “Of N recorded runs (`runs` N), F first paused on a failed check (`firstPause.check_failed` F).” Replace each placeholder with a returned count. Omit any claim without an aggregate. Even when declining a change, cite `runs` and at least one other count from the response. The text omits zero buckets but always prints `checkFailures.total` and `checkFailures.recovered`.

Use the following map from the tool’s headings to the [aggregate fields](research/retrospective-sources.md#what-counts-as-evidence). Substitute the actual kind or value for each placeholder. When a denominator is a sum, show the fields and counts you added. Omit rates with a zero denominator.

| Heading | What to report | What the count means |
| --- | --- | --- |
| outcome | `outcomes.<kind>` out of `runs` | Last recorded event per queue row, such as `outcomes.done` or `outcomes.stopped`. Running and unknown rows have no raw event. Queue completion alone proves neither review nor delivery. |
| first pause | `firstPause.<kind>` out of `runs`, or out of all first pauses for their mix | Only the first pause on a row survives, even if the row later finishes. |
| classified | `classified.<kind>` out of `runs` | `classified.restarted` counts earlier attempts with a later matching start, even after success. Without a later start, a completion counts as `classified.done_after_pause` if it paused, otherwise `classified.done`. |
| restart gap | Each `restartGap` bucket out of the sum of measured gaps | Elapsed time from a row ending in `paused`, `dirty`, `check_failed` or `branch` to the next matching start. Same-row retries and pauses without a next start supply no gap. |
| check failed, recovered | `checkFailures.total` out of `runs`, then `checkFailures.recovered` out of `checkFailures.total` | The total equals `firstPause.check_failed`. It counts rows. Neither the number of failing commands nor the number of runs that reached checks is available. |
| build picks | `picks.build.model.<value>`, `picks.build.effort.<value>`, `picks.build.source.<value>` | Divide by the sum for that field in build. For example, use only recorded build efforts for an effort share. |
| research picks | `picks.research.model.<value>`, `picks.research.effort.<value>`, `picks.research.source.<value>` | Use the separate total for that field in research. Sources include `note`, `picked` and `default`. |

Model, effort and source counts omit missing values independently. Even identical counts cannot tell you which choices went together, how those runs ended or which provider performed better.

**Retries and delays.** Outcomes, first pauses and classifications describe the same rows. Never add those totals or count attempts as distinct items. Restarts and gaps match scope, phase and item ID, falling back to labels if either ID is missing. Labels can repeat. Report queue pickup only. User response time and exact delays are unknown.

- `restartGap.under_5m` covers less than five minutes.
- `restartGap.5m_to_1h` starts at five minutes and ends before one hour.
- `restartGap.1h_to_1d` starts at one hour and ends before 24 hours.
- `restartGap.over_1d` includes exactly 24 hours and longer.

**Check recovery.** Count each failed row at most once. A final `done` on that row qualifies. A distinct session qualifies only if it matches scope, phase and item ID, starts strictly after the failed row ended and finishes `done`. Both starts must be in the window and each row needs valid times with end after start. An earlier success or a label alone cannot establish recovery. Unverified recovery says nothing about whether a check still fails today.

## 3. Check what rule applies

Separately from history, verify the supplied Git checkout and check for its own `docs/agents/delivery.toml`. From Lynceus use [`await profileForGuide(dir)`](../profiles.md#reading-a-profile-for-setup) in `src/profile.mjs` with the checkout root. Show the effective settings and **one source for the whole profile**. The loader never merges files. Today’s settings alone cannot establish which rules applied during past runs.

- **Repository file present.** Say “This repository’s `docs/agents/delivery.toml` wins. The entire local `profiles/<repo>.toml` has no effect, even for omitted keys. I won’t propose a local override.” Continue the diagnosis. Propose no profile key and no substitute edit.
- **No repository file.** Identify the local profile or, if neither file exists, the application defaults. With no file, check the actual checkout branch, branch prefix, setup lookup and workflow checks. Creating a first profile can change these and activate automatic links and setup. Explain those effects before proposing one.
- **Unverified checkout, source or values.** Explain any loader error or warning and withhold settings proposals while unresolved. Never fall back to a local override for a broken repository file.

## 4. Distinguish a bug from a workflow gap

One observation describes an event. Recurrence requires the same signal on at least two separate rows. Compare only similar work with like denominators in disjoint windows. Two `since` queries overlap. Ask which alternative explanations could fit the counts. Harder work may attract a different model or effort. A repository change can introduce real failures. Usage limits or machine sleep can delay pickup. One difficult feature can account for many retries. Treat these as possibilities until confirmed.

For each recurring signal, compare **what the user expected**, **what the effective rule requires** and **what the cited counts show**. Ask **“Did this rule protect the work, or did it block something the repository needs?”** Keep that answer separate from the observations. Apply the [diagnosis test](research/retrospective-sources.md#testing-a-workflow-explanation).

- **Bug.** If a synthetic reproduction contradicts the documented rule, propose a bug item in the reply. Give the expected and reproduced behavior and the supporting counts. Leave settings alone. If reproduction is still needed, describe what would distinguish a bug and leave the cause open.
- **Workflow gap.** If Lynceus followed the rule and it conflicts with a confirmed need, consider a local change only where it can take effect. For instance, repeated first pauses on checks can prompt a question about an obsolete command. Counts alone cannot identify the command. If the user confirms both the obsolete command and its required replacement, updating `checks.run` could restore coverage at the cost of more time per item.
- **Keep the rule.** If the gate protected the work, explain why it should stay. With an isolated event, unclear cause or unresolved alternatives, give the observations and propose nothing. Never weaken a gate just to reduce pauses.

## 5. Explain each proposed change

Limit settings proposals to [keys Lynceus reads](../profiles.md#keys-the-tool-reads) in the local `profiles/<repo>.toml` in Lynceus (`profile.dir`). Use the main checkout’s name for `<repo>`.

1. Cite the observation and counts that prompted the proposal. State the confirmed need.
2. Show the effective value and single profile source, then the exact proposed key and value.
3. Give the benefit, the trade-off and the effect of keeping the current rule. Name the aggregate to check again on similar work.

Never propose edits to a managed repository or to `config.local.json`. This version has no per-repository workflow key there. Stages and transitions belong to the separate repository-workflows feature. Provider, model and effort have no profile keys. Require explicit provider selection and never switch providers silently.
