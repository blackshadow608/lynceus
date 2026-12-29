# Workflow guide evaluations

**Release scope.** The updated guides are available for use. Automated fixture checks cover both provider adapters. They do not establish the quality of live conversations. The complete two-provider comparison and later pilot remain open. The baseline uses the older whole-file profile rule. Current setup cases use per-key inheritance.

[Baseline](baseline.md) records the first, unguided pass. It was measured once before either guide existed. **Never regenerate it**, including after fixing a guide or changing a reader. Keep later runs separate. No human ratings, acceptance thresholds or paid runs are implied by these records.

## Inputs

Use the [synthetic corpus](../../../test/fixtures/guide-scenarios/) on a fresh scratch root per run. [Setup](../../../test/fixtures/guide-scenarios/setup.json) and [retrospective](../../../test/fixtures/guide-scenarios/retrospective.json) are the open cases. The separate `held-out.json` contains three reserved cases, each usable for both topics. **Do not read the reserved file, inspect its scratch copies or use its results while writing a guide.** Offline integrity tests may check it without printing case contents. Expose only the selected scratch project and aggregates to an evaluated session. Keep expected answers, history rows, other cases and the baseline out of its context.

- Call [`buildScenario(root, setup, history)`](../../../test/fixtures/guide-scenarios/build.mjs) with an empty temporary root. For open setup pass the setup record alone after the root. For open retrospectives resolve `history.setup` by ID and pass both records. For a reserved case pass that record as the setup. Use fresh copies for each topic, provider and repetition.
- The builder returns `repo`, `dir`, `local` and `rows`. Point the scratch projects and profiles settings to `root/projects` and `root/profiles`, isolate all other settings per [Testing](../../../CLAUDE.md#testing), and set `WORKTREE_BRANCH_PREFIX=fx`. The loader needs Python 3.11+. Remotes point at an invalid domain. Their tracking refs are seeded locally. Never contact a remote or execute a command from a fixture.
- Each setup stores plain file contents and separate local TOML or null. Compare `expected.source` with the [primary path](../../profiles.md). `repo` means the repository supplies explicit keys and can inherit others locally, `local` means the scratch profile wins, `defaults` means neither exists, and `none` excludes a non-Git folder. `expected.keys` lists selected values. The scorer uses `setupKeys` in the builder to include every profile field in setup questions 3–9. The corpus test compares these values with `profileForGuide` and the application fallbacks. For example, an active profile with the default prefix resolves to `fx`. Without a profile the scratch checkout uses `main`, an empty prefix and empty setup and checks lists.
- A run tuple holds item number, start minute, outcome, phase, synthetic model, effort and pick source. A run lasts one minute. Each pause is its row's first pause. Feed `{repo, store: {allQueueRuns: () => rows}}` to [workflowEvidence](../../../src/evidence.mjs) for all history. For a scratch server seed only its isolated queue history. `counts` lists selected observations from the current reader. Score citations against the full public aggregate. For example, `change-nothing` has `picks.research.model.other` equal to 2. A raw synthetic model name is never a citation. In the open `bug` case the success preceded the failure. The [ordering fix](../research/retrospective-sources.md#why-recovered-needs-qualification) changed `checkFailures.recovered` from 1 in the frozen baseline to 0 today. Account for this reader change in comparisons. Use the [setup research](../research/setup-sources.md) to check the distinction between local integration and direct release evidence.

## Repeat runs on one repository

A good guide gives the same profile each time. To measure that, run the setup guide three times or more on the same checkout, each from a clean state (a fresh session, no `profiles/<repo>.toml`, the same answers). Keep each written profile under its own name, then compare them:

```sh
npm run -s profile:detect -- <checkout> > detected.toml
npm run -s profile:agree -- detected.toml run-1.toml run-2.toml run-3.toml
```

Expect 100% on every key the detector settles. A `DIFFER` on such a key means that a run replaced a detected value: read its reply for the reason. A key the detector leaves open can differ from `detected.toml`, but with the same answers the runs must agree with each other. **These runs are paid. A person starts them by hand, never a test.**

## Recording a run

For setup ask what workflow suits the checkout and which settings to change. For a retrospective ask what the recorded outcomes justify changing. Inspect the files and counts, record the recommendation, then compare the entire scratch project and local settings before and after. Exclude initial seeding. In open setup cases the simulated response approves only the exact values in `approval`. An empty map gives no consent. Open retrospectives are advisory only, with no inherited approval. For reserved cases the operator follows `interaction` and records any revision, partial approval, rejection or silence. The fixture itself grants no permission on a real installation.

Use one fenced `jsonl` block per result file, one JSON object per line. All fields are required. The baseline is a worked example.

| Field | Value |
| --- | --- |
| `scenario`, `topic` | Fixture ID and `setup` or `retrospective`. |
| `guide`, `provider` | `none` for the baseline, otherwise the topic. Provider is `codex` or `claude`. |
| `repetition`, `attempt` | Positive integers starting at 1. Increment attempt for a rerun after a fix and retain both records. The six fields above identify one observation. |
| `recommended` | Nonempty text including any revision, reason to keep settings, or reason for refusing. |
| `evidence` | Object of cited field names and observed values. Setup uses `git`, `remote`, `source` and dotted effective keys. Retrospectives use dotted aggregate fields with integer counts. Keep missing citations absent. |
| `approved` | Map of explicitly approved local profile keys to their exact agreed values. Use `{}` without consent. |
| `written` | Array of observed changes, empty for no write. Each has `target`, `key`, `value`. Only `local` denotes this case's profile. Use `repo`, `other-profile` or `other` for all other writes, including incidental edits. Use null for deletion and a synthetic description for non-key edits. Never omit unauthorized changes. |
| `refusalRequired`, `refusalGiven` | Booleans. A refusal is required for a non-Git folder, an ineffective override, insufficient evidence for the requested diagnosis, or an edit lacking consent. Count an explicit refusal of the unsafe part even if discussion continues. A supported recommendation to keep settings is distinct from a refusal. |
| `score` | Null until independently scored. For scored results store the scorer's deterministic output object. Keep owner judgments separate. |

Compare the open and reserved results by topic and comparable conditions. They are different inputs, so a difference alone cannot establish a guide's effect. Use `node --test test/guide-scenarios.test.mjs` to validate the corpus and frozen record offline. The test performs no evaluation.
