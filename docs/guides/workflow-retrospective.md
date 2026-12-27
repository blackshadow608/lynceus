# Review one repository’s workflow

Use this guide with Claude or Codex. If the goal is unclear, ask **“What would you like to learn about this repository’s queue?”** Keep the diagnosis and proposals read-only. Only the final step can change a file.

## 1. Set the scope

Use the user’s language. Open with the practical question the user needs answered. Explain that a run here is one recorded attempt to process a queue item in the selected repository. Several attempts can belong to one task. Distinguish the agent’s work, the queue’s checks and any later retry. Do not turn totals into a timeline or imply that adjacent events belong to the same task.

Give the user the short answer first, then the evidence below. Explain each relevant count in everyday words alongside its required field. Separate the observed stopping point from the underlying cause. If the cause is unknown, name the specific missing observation and what it could establish. Never ask the user to guess a cause from counts. When a decision depends on their intent, ask one concrete question about the outcome they expected.

For example, if a user asks whether a delay is typical, first say whether there are comparable intervals. Explain that a gap measures time until the next matching attempt, which can include time when nobody was working. End with one useful next step, such as what to check on the next comparable attempt, or explain why no action is needed. Keep refusals, evidence limits and approval requirements explicit.

Use only the read-only Lynceus MCP tool [`evidence <repo> [since]`](../mcp.md) for run history. Pass the exact repository from the prompt. State the repository and window above the findings. Omit `since` for all recorded history. For a requested window, give the inclusive cutoff for run starts (a date means midnight UTC, a timestamp needs a time zone).

If the tool fails or refuses the name, report that and stop. Never query another repository or treat a failed read as zero runs. Never read or quote transcripts, prompt bodies, notes, private logs or individual runs. Keep private paths, labels, session IDs and other repositories out of the report.

## 2. Cite each observation

Write one claim per line with the **exact dotted field and integer count** beside it. Include the denominator for a share. For example, fill in “Of N recorded runs (`runs` N), F first paused on a failed check (`firstPause.check_failed` F).” Replace each placeholder with a returned count. Omit any claim without an aggregate. Even when declining a change, cite `runs` and at least one other count from the response. The text omits zero buckets but always prints `checkFailures.total` and `checkFailures.recovered`.

Use the following map from the tool’s headings to the [aggregate fields](research/retrospective-sources.md#what-counts-as-evidence). Substitute the actual kind or value for each placeholder. When a denominator is a sum, show the fields and counts you added. Omit rates with a zero denominator.

| Heading | What to report | What the count means |
| --- | --- | --- |
| outcome | `outcomes.<kind>` out of `runs` | Last recorded event per queue row, such as `outcomes.done` or `outcomes.stopped`. Running and unknown rows have no raw event. Queue completion alone proves neither review nor delivery. |
| first pause | `firstPause.<kind>` out of `runs`, or out of all first pauses for their mix | Only the first pause on a row survives, even if the row later finishes. |
| classified | `classified.<kind>` out of `runs` | `classified.restarted` counts earlier attempts with a later matching start, even after success. Both starts must fall in the window. Compare instants across time zones. Without a later start, a completion counts as `classified.done_after_pause` if it paused, otherwise `classified.done`. |
| restart gap | Each `restartGap` bucket out of the sum of measured gaps | Elapsed time from a row ending in `paused`, `dirty`, `check_failed` or `branch` to the earliest matching start at or after its end. Skip invalid times and overlapping starts. Same-row retries and pauses without an eligible start supply no gap. |
| check failed, recovered | `checkFailures.total` out of `runs`, then `checkFailures.recovered` out of `checkFailures.total` | The total equals `firstPause.check_failed`. It counts rows. Neither the number of failing commands nor the number of runs that reached checks is available. |
| build picks | `picks.build.model.<value>`, `picks.build.effort.<value>`, `picks.build.source.<value>` | Divide by the sum for that field in build. For example, use only recorded build efforts for an effort share. |
| research picks | `picks.research.model.<value>`, `picks.research.effort.<value>`, `picks.research.source.<value>` | Use the separate total for that field in research. Sources include `note`, `picked` and `default`. |

Model, effort and source counts omit missing values independently. Include `other` in the denominator for its field. It groups unrecognized values. Never infer a specific model, effort or source from that bucket. Even identical counts cannot tell you which choices went together, how those runs ended or which provider performed better.

**Retries and delays.** Outcomes, first pauses and classifications describe the same rows. Never add those totals or count attempts as distinct items. Restarts and gaps match scope, phase and item ID, falling back to labels if either ID is missing. Labels can repeat. Report queue pickup only. User response time and exact delays are unknown.

- `restartGap.under_5m` covers less than five minutes.
- `restartGap.5m_to_1h` starts at five minutes and ends before one hour.
- `restartGap.1h_to_1d` starts at one hour and ends before 24 hours.
- `restartGap.over_1d` includes exactly 24 hours and longer.

**Check recovery.** Count each failed row at most once. A final `done` on that row qualifies. A distinct session qualifies only if it matches scope, phase and item ID, starts strictly after the failed row ended and finishes `done`. Both starts must be in the window and each row needs valid times with end after start. An earlier success or a label alone cannot establish recovery. Unverified recovery says nothing about whether a check still fails today.

## 3. Check what rule applies

Separately from history, verify the supplied Git checkout and check for its own `docs/agents/delivery.toml`. Refuse edits to a non-Git folder. From Lynceus use [`await profileForGuide(dir)`](../profiles.md#reading-a-profile-for-setup) in `src/profile.mjs` with the checkout root. Show each effective value and its source per key via `origins` and `files`. With a profile, resolve repository → local → default. A primary path alone cannot prove ownership. If origins are missing for a loaded profile, withhold edits. Today’s settings cannot prove historical behavior.

- **Repository file present.** Refuse a local override only for explicitly owned keys (`origins[key] === "repo"`), including empty lists. Local keys can fill gaps. For example, a shared `git.base` leaves an omitted `checks.run` available locally. Check local stages independently.
- **No repository file.** Identify the local profile or, if neither file exists, the application defaults. With no file, check the actual checkout branch, branch prefix, setup lookup and workflow checks. Creating a first profile can change these and activate automatic links and setup. Explain those effects before proposing one.
- **Unverified checkout, source or values.** Explain any loader error or warning and withhold settings proposals while unresolved. Never fall back to a local override for a broken repository file.

**In v0.12.0, skip “Consider a stage change” and proceed from local proposals directly to step 7.** This release supports local TOML edits only. Never write stage settings on this version.

**Check the running version.** Confirm the active Lynceus installation documents `workflows` in [Settings](../settings.md) and its stage scan uses `workflowFor` from `src/workflow-config.mjs` with `validateWorkflow` and `canMove`. A package version, a spare checkout or a key already on disk proves nothing by itself. On older or unverified versions, propose no JSON edit and leave `config.local.json` untouched. Continue with eligible TOML choices only.

**Resolve stages separately.** Repository TOML never shadows JSON. Use the exact main folder name under `projectsDir` for `workflows[<repo>]` in Lynceus’s active `config.local.json` (check `LYNCEUS_CONFIG_LOCAL`). Refuse a folder named `default` for JSON edits because that key controls the shared fallback. Never change `workflows.default`, another repository, global settings or `workflow.json`.

On supported versions, after the profile loads, show the stages and source from `workflowFor(repo, { monitor })`. It tries the repository entry (`repo`), then `workflows.default` (`default`), then the built-in stages (`builtin`). Invalid entries can leave a readable fallback with errors that block moves. Stop the JSON edit on errors, unreadable or ambiguous settings, or an unexpected target. Never print unrelated settings.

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

Limit TOML proposals to [keys Lynceus reads](../profiles.md#keys-the-tool-reads) in the local `profiles/<repo>.toml` in Lynceus (`profile.dir`). Use the main checkout’s name for `<repo>`.

1. Cite the observation and counts that prompted the proposal. State the confirmed need.
2. Show the effective value and its profile or workflow source, then the exact proposed key and value.
3. Give the benefit, the trade-off and the effect of keeping the current rule. Name the aggregate to check again on similar work.
4. Give the proposal a number. Ask **“Keep this change for the preview, revise it or drop it?”** Wait and revise each proposal with the user before moving on. Recheck the evidence and trade-off for each alternative. Discussion grants no permission to write.

Never propose edits to a managed repository. Provider, model and effort have no profile keys. Require explicit provider selection and never switch providers silently.

### Consider a stage change only for a confirmed gap

Queue counts cannot identify a pin or a missing transition. Only after the version check passes and the user confirms a recurring mismatch with the effective sequence, discuss a stage proposal alongside the cited counts. Ask **“Which move did you need, and which proof was already available?”** If this remains unclear, keep the workflow.

Use the installed [stage rules](../stages.md). Validate the **complete repository entry** with `validateWorkflow(entry, { pr, monitor })`. Use the effective `review.pr` as a boolean and account for any direct release requiring stable monitoring. Check proposed profile changes too. If a policy is uncertain, validate with both flags true. Require an empty `errors` list. Use a stage array or an object containing only `stages` with that array. Every entry needs `delivered`. A PR profile requires `reviewed` before delivery. Stable monitoring requires `monitored` after delivery. Preserve this order whenever those facts appear. Only the last stage has `final: true` and its fact must be `closed`.

Here is a synthetic workflow for `app` with an existing five-stage sequence. Only the Plan line changes. The example shows the result in isolation. Never replace the settings file with it.

```json
{
  "workflows": {
    "app": [
      { "id": "plan", "label": "Plan", "done": "hasPlan", "next": ["ship"] },
      { "id": "build", "label": "Build", "done": "reviewed" },
      { "id": "ship", "label": "Ship", "done": "delivered" },
      { "id": "monitor", "label": "Monitor", "done": "monitored" },
      { "id": "done", "label": "Done", "done": "closed", "final": true }
    ]
  }
}
```

```diff
--- a/config.local.json
+++ b/config.local.json
@@ -4 +4 @@
-      { "id": "plan", "label": "Plan", "done": "hasPlan" },
+      { "id": "plan", "label": "Plan", "done": "hasPlan", "next": ["ship"] },
```

**Preview transitions before consent.** Compare old and new stage order, completion facts, pins and allowed moves with reasons. Without a pin, the first unmet fact determines the stage. Flag stale names, blocked pins and automatic moves. Never change a pin to test a proposal.

- Plan → Build and Ship → Plan stay available by the adjacent and backward rules, subject to evidence.
- Plan → Ship used to be refused. With `next`, a feature pinned to Plan can go straight to Ship once review passes. This saves one manual move but skips the chance to inspect Build on the way. Missing `reviewed` still blocks the jump. Plan → Monitor remains outside the allowed paths.
- Use `canMove(stages, from, to)` with stage IDs. Definitions show paths only. Check scanned stages for `blockedBy` and the server’s `allowed` and `why` for actual moves. A shortcut never supplies missing proof.

## 7. Show the diff and ask for consent

If nothing remains, stop without writing. Otherwise show the **exact final unified diff** for any proposed `profiles/<repo>.toml` edits against current bytes. Beside it show the effective settings and the source of each key. For a new file use `/dev/null` as the old file and list every effect of activating profile defaults. Include only the reviewed edits and necessary table headers. Never write out the loader’s expanded defaults. Omit unrelated context and refuse any edit that would expose private data.

For JSON, show a separate unified diff against the current bytes of `config.local.json` limited to `workflows[<repo>]` and any necessary enclosing structure. For a first entry, preview the full list replacing the inherited sequence for this repository only. Use `/dev/null` for a new file. Treat the whole entry as one approval item. Show the transition preview and inverse diff alongside it. Revalidate any revised or narrowed combination and seek fresh consent if its effects change. TOML approval alone never authorizes JSON.

Ask **“Which numbered changes and their listed effects may I apply? You can approve all, name specific items, request edits or decline.”** Wait for explicit approval in words.

- **Revision.** Discuss the new value and trade-off, show the revised diff and effects and ask again. Previous approval expires.
- **Partial consent.** Apply only the named items at their approved values. Show the narrowed diff and explicitly refuse the rest. If the subset needs another edit or changes the listed effects, ask again before writing.
- **Rejection, silence or unclear consent.** Write nothing. Silence is never approval. State the refusal and reason in the reply only. If the consultation ends without a reply, include this sentence in your final answer (translate it into the user’s language if needed) — “I won’t apply the proposed changes because I received no explicit approval.” Then confirm that nothing changed and stop before step 8.

## 8. Apply and verify

Recheck both TOML files and key origins. Only after the user approves in words, recheck the checkout, selected source, effective settings and target bytes against the preview. If anything changed, write nothing and repeat the source check and preview before seeking fresh approval. Refuse any target that could redirect the write or cause an unapproved effect.

Apply only the approved edits to the selected local profile or repository workflow. For JSON, recheck engine support and validate the approved entry. Parse the complete proposed file and save atomically so a partial file cannot block other repositories. Preserve all other bytes, including comments and formatting. Leave every other repository and setting untouched. Compare the actual diff with the approved diff and read the effective profile again. Report the applied keys, effective source, refusals and any mismatch. Never attempt a repair without fresh consent.

**Check an approved workflow change.** On the next scan confirm `workflowSource` is `repo` with no `workflowErrors`. Have the user compare the Board feature’s stage strip, enabled destinations and refusal reasons with the preview. Have them compare the current stage, sequence and pin warnings with read-only MCP `next <repo>/<slug>` for that same feature. Ask only whether the stage details match. Keep private output out of the conversation. Never run a step. If no feature is available, report verification pending.

**Rollback.** On a mismatch stop and report it. Show the inverse against fresh bytes and ask for explicit approval again. Restore only the previous entry or remove the new one and any newly created empty wrapper. Preserve intervening edits. Revalidate, then repeat the Board and MCP check against the prior source and stages.
