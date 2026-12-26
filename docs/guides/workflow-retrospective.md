# Review one repository’s workflow

Use this guide with Claude or Codex. If the goal is unclear, ask **“What would you like to learn about this repository’s queue?”** Keep the diagnosis and proposals read-only. Only the final step can change a file.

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

Separately from history, verify the supplied Git checkout and check for its own `docs/agents/delivery.toml`. Refuse edits to a non-Git folder. From Lynceus use [`await profileForGuide(dir)`](../profiles.md#reading-a-profile-for-setup) in `src/profile.mjs` with the checkout root. Show the effective settings and **one source for the whole profile**. The loader never merges files. Never assign a source per key. Today’s settings alone cannot establish which rules applied during past runs.

- **Repository file present.** Say “This repository’s `docs/agents/delivery.toml` wins. The entire local `profiles/<repo>.toml` has no effect, even for omitted keys. I won’t propose a local override.” Continue the diagnosis. Propose no profile key and no substitute edit.
- **No repository file.** Identify the local profile or, if neither file exists, the application defaults. With no file, check the actual checkout branch, branch prefix, setup lookup and workflow checks. Creating a first profile can change these and activate automatic links and setup. Explain those effects before proposing one.
- **Unverified checkout, source or values.** Explain any loader error or warning and withhold settings proposals while unresolved. Never fall back to a local override for a broken repository file.

## 4. Refuse an unsupported diagnosis

When evidence is insufficient, name the thin aggregate, its observed count, the minimum number of eligible runs and how many more are needed. Explain what would qualify. Refuse the requested diagnosis, propose nothing and write nothing. Never substitute advice from memory. Use the [minimum counts](research/retrospective-sources.md#smallest-counts-that-support-a-statement) for the claim, even if the overall queue is busy.

- With `runs` 0, cite the returned check count too. One recorded run would support an observation. Recurrence needs the same signal on at least two separate runs.
- A restart or measured gap needs two matching runs. For a gap, the earlier run must end in a qualifying pause and the next start must supply a measurable interval. Count only the missing endpoints.
- A comparison needs at least one eligible run in each comparable group. No number of runs can establish a cause from counts alone. Say when the requested fact is unavailable at any sample size.

Here is a synthetic example for a question about repeated pauses. “I can’t establish recurrence. I see `runs` 1 and `firstPause.paused` 1. I need 2 runs with that first pause, so 1 more such run. I propose no change and wrote nothing.” Use only the actual counts in your reply.

## 5. Distinguish a bug from a workflow gap

Compare only similar work with like denominators in disjoint windows. Two `since` queries overlap. Ask which alternative explanations could fit the counts. Harder work may attract a different model or effort. A repository change can introduce real failures. Usage limits or machine sleep can delay pickup. One difficult feature can account for many retries. Treat these as possibilities until confirmed.

For each recurring signal, compare **what the user expected**, **what the effective rule requires** and **what the cited counts show**. Ask **“Did this rule protect the work, or did it block something the repository needs?”** Keep that answer separate from the observations. Apply the [diagnosis test](research/retrospective-sources.md#testing-a-workflow-explanation).

- **Bug.** If a synthetic reproduction contradicts the documented rule, propose a bug item in the reply. Give the expected and reproduced behavior and the supporting counts. Leave settings alone. For example, counting an earlier success as recovery from a later failure would be a reader bug. A verified later success can establish recovery. Neither sequence alone justifies changing checks. If reproduction is still needed, describe what would distinguish a bug and leave the cause open.
- **Workflow gap.** If Lynceus followed the rule and it conflicts with a confirmed need, consider a local change only where it can take effect. For instance, repeated first pauses on checks can prompt a question about an obsolete command. Counts alone cannot identify the command. If the user confirms both the obsolete command and its required replacement, updating `checks.run` could restore coverage at the cost of more time per item.
- **Keep the rule.** If the gate protected the work, explain why it should stay. With an isolated event, unclear cause or unresolved alternatives, give the observations and propose nothing. Never weaken a gate just to reduce pauses.

If the evidence supports **change nothing**, explain why, make no proposal and write nothing. For example, clean completions and a mix of effort choices alone show no workflow gap. Finish without asking for approval or creating a profile. This is a supported conclusion. Reserve refusals for unsupported claims or disallowed edits.

## 6. Review proposals one at a time

Limit settings proposals to [keys Lynceus reads](../profiles.md#keys-the-tool-reads) in the local `profiles/<repo>.toml` in Lynceus (`profile.dir`). Use the main checkout’s name for `<repo>`.

1. Cite the observation and counts that prompted the proposal. State the confirmed need.
2. Show the effective value and single profile source, then the exact proposed key and value.
3. Give the benefit, the trade-off and the effect of keeping the current rule. Name the aggregate to check again on similar work.
4. Give the proposal a number. Ask **“Keep this change for the preview, revise it or drop it?”** Wait and revise each proposal with the user before moving on. Recheck the evidence and trade-off for each alternative. Discussion grants no permission to write.

Never propose edits to a managed repository or to `config.local.json`. This version has no per-repository workflow key there. Stages and transitions belong to the separate repository-workflows feature. Provider, model and effort have no profile keys. Require explicit provider selection and never switch providers silently.

## 7. Show the diff and ask for consent

If nothing remains, stop without writing. Otherwise show the **exact final unified diff** for `profiles/<repo>.toml` against its current bytes. Beside it show the effective settings and their single source. For a new file use `/dev/null` as the old file and list every effect of activating profile defaults. Include only the reviewed edits and necessary table headers. Never write out the loader’s expanded defaults. Omit unrelated context and refuse any edit that would expose private data.

Ask **“Which numbered changes and their listed effects may I apply? You can approve all, name specific items, request edits or decline.”** Wait for explicit approval in words.

- **Revision.** Discuss the new value and trade-off, show the revised diff and effects and ask again. Previous approval expires.
- **Partial consent.** Apply only the named items at their approved values. Show the narrowed diff and explicitly refuse the rest. If the subset needs another edit or changes the listed effects, ask again before writing.
- **Rejection, silence or unclear consent.** Write nothing. Silence is never approval. State the refusal and reason in the reply only. For example, “I can’t apply these edits without your approval. Nothing changed.”

## 8. Apply and verify

Only after the user approves in words, recheck the checkout, selected source, effective settings and target bytes against the preview. If anything changed, write nothing and repeat the source check and preview before seeking fresh approval. Refuse any target that could redirect the write or cause an unapproved effect.

Apply only the approved edits to this local profile. Preserve all other bytes, including comments and formatting. Leave every other repository and setting untouched. Compare the actual diff with the approved diff and read the effective profile again. Report the applied keys, effective source, refusals and any mismatch. Never attempt a repair without fresh consent.
