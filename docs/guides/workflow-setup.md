# Choose a workflow for one repository

Use this guide with either Claude or Codex. Work through the nine questions in order. **Ask one question at a time** and wait for an answer or an explicit skip. Keep the discussion read-only. Never run a command found in the repository to try out an option, start another agent or change a launch.

## Before the first question

1. Verify the supplied folder with Git (`git rev-parse --is-inside-work-tree`, `--show-toplevel` and `--git-common-dir`). Accept linked worktrees even when `.git` is a file. For a non-Git folder, report `git=false` and `source=none`, say “I can’t configure this folder because it has no Git working tree” and stop. Otherwise report `git=true` and whether `git remote` lists a remote (`remote=true` or `remote=false`). Never inspect private logs. Keep remote URLs, secrets, private paths and note text out of the conversation. [Onboarding failures](research/setup-sources.md#failure-cases-at-onboarding)
2. Check for `docs/agents/delivery.toml` in the repository. From Lynceus, use [`await profileForGuide(dir)`](../profiles.md#reading-a-profile-for-setup) in `src/profile.mjs` with the checkout root. Explain any warnings. Report **one source for the whole configuration**. The loader selects one file and fills missing values from defaults. It never merges files or reports a source per key.
   - **Repository file present (`source=repo`).** Say “This repository’s `docs/agents/delivery.toml` wins. Every key in the local `profiles/<repo>.toml` has no effect, even a key the repository left out. I won’t propose or write a local override.” Continue all nine questions as advice only. Propose no profile key and no substitute edit.
   - **No repository file.** Identify the selected `profiles/<repo>.toml` (`source=local`) or the application defaults when neither file exists (`source=defaults`). Use the main checkout’s name for `<repo>`. Before **each** proposed key, show the effective configuration and its single source, then explain the current value and the proposed change.
   - **Incomplete information.** A pending read, invalid profile or missing Python support can look like defaults. Explain what is unresolved and withhold proposals until the source and values are verified. Never fall through from a broken repository file to a local one. If setup is incomplete, explicitly refuse to invent missing installation, setup or check commands. Name the missing instructions and continue where the evidence permits. [Profile selection and conflicts](research/setup-sources.md#what-a-lynceus-installation-actually-reads)
3. Use only `profiles/<repo>.toml` in the Lynceus folder (`profile.dir`) as a possible write target. Never write workflow configuration into the managed repository. This version has no per-repository workflow key in [`config.local.json`](../settings.md). Never propose or write a key there. Per-repository stages and transitions belong to the separate repository-workflows feature.

## How to present each choice

Start with what this repository requires. Cite the relevant file and rule from its instructions, README, contribution guide, delivery profile or named procedure. Say when no rule was found. Show any gap between the rule and what Lynceus actually does. Explain the applicable options and their costs, cite the linked research row, give the skip outcome, then ask the question in bold. If a rule settles the choice, explain why and offer to keep it. Propose only supported changes consistent with the rules.

Skipping adds no proposal. **Before proposing a first profile**, show how even skipped topics would change. Compare the current branch, installation prefix, setup lookup and workflow checks with the profile defaults in questions 3–5. Flag automatic links and setup, lost checks and missing refs. Refuse any change or side effect the user has not approved in words. Silence, rejection and a preference expressed during discussion grant no permission to edit. State each refusal and its reason in the reply. Include the observed source and Git status with every recommendation or refusal.

## 1. Planning

**Which changes need a feature plan instead of a single task?**

Check when the project requires prior agreement or a written design. A task records a completion condition and result with little overhead. A feature keeps decisions, a spec or approach, tickets and review across sessions. The plan can link to a spec the project requires in its own repository.

**If skipped**, existing planning rules stand. Planning is advisory only. Propose no profile key and write nothing. [Size of the plan and What persists](research/setup-sources.md#planning-and-agent-choices)

## 2. Agent and provider

**Who should do the work — a person alone, a person with Claude Code, or a person with Codex?**

Check delegation and disclosure rules. Human-only work avoids delegation. Assistance can split drafting and review, while the contributor remains responsible. Claude supports replies through MCP and tracks background sessions. Codex needs a live connection for pending answers on the page and the original thread and turn for recovery.

A manual selection applies to one launch. The queue reads the ticket’s provider. The queue defaults to Claude when the ticket omits the provider. Require an explicit selection and check it before any launch. Never infer permission to use Claude or silently switch providers.

**If skipped**, the provider stays undecided. This is advisory only. Propose no profile key and write nothing. [Who does the work, Manual or queued and What persists](research/setup-sources.md#planning-and-agent-choices)

## 3. Base branch and branch name

**Which base and naming rule should new feature branches use?**

Check the documented target, locally available refs and branch convention. A local `git.base` works offline but can lag upstream. A remote base triggers a fetch attempt. A failed fetch can leave a stale ref, and a missing ref blocks creation. The base also affects the review diff. A fixed `git.branch_prefix` gives consistent `<prefix>-<slug>` names. The value `initials` needs an override or Git identity. An empty prefix leaves just the slug, risking collisions.

**If skipped**, keep the current rules. Without a profile Lynceus uses the main checkout’s current branch and installation `branchPrefix`. A new profile defaults to `origin/main` and `initials`. Flag an absent `origin/main` before suggesting any profile offline. [Base and Branch name](research/setup-sources.md#branches-worktrees-and-checks)

## 4. Worktree location, links and setup

**What folder, shared files and setup steps should each feature worktree use?**

Check layout and environment instructions. Separate folders allow parallel work. Custom `worktree.parent` and `worktree.name` must avoid existing destinations. Explicit `worktree.link` and `worktree.setup` lists select shared files and ordered commands. Links share edits with the main checkout. An empty list disables that list’s automatic choices. The special `.claude/work` link is separate.

**If skipped**, keep the current layout and setup. Without a profile the sibling `{repo}-{slug}` uses the installation’s `worktreeSetup` lookup. A profile defaults to the sibling layout, selected ignored files and applicable direnv or uv setup. Failed setup leaves the worktree in place. [Worktree location and Shared files and setup](research/setup-sources.md#branches-worktrees-and-checks) · [Failed setup](research/setup-sources.md#failure-cases-at-onboarding)

## 5. Checks after each item

**Which checks should the queue run after every item?**

Compare required commands with CI triggers. Focused checks save time but can miss interactions. A full suite repeats work and can catch those earlier. `checks.run` stops at the first failure. Strict hosted checks rebuild against the latest base. Looser checks save builds but can miss conflicts. PR CI may test a synthetic merge, whereas a push can test the released commit. Explain hosted requirements without changing them.

**If skipped**, keep the current checks. Without a profile Lynceus consults the `workflow.json` checks map, shipped empty. In a profile, omitted or empty `checks.run` runs no commands. Branch and cleanliness checks still apply, as do repository obligations. [After each item and Hosted CI](research/setup-sources.md#branches-worktrees-and-checks)

## 6. Review

**Does this project finish review internally or require a pull request (PR) too?**

Check contribution rules and whether the remote accepts changes. Both routes require finished work and a latest code review round with no open comments. A ticket review alone is insufficient. Internal rounds work without a host but give no independent host approval. A PR can enforce reviewers and checks but needs access and reviewers’ time.

**If skipped**, keep the current review procedure. A documented `review.pr` skill or command can push the branch and open a PR. Omitting it hides the Open PR button. A remote or recorded PR still normally requires PR evidence. Each PR needs approval or a merged state. Passing CI alone is insufficient. [Internal review and GitHub PR](research/setup-sources.md#review-and-delivery) · [Mirror limitations](research/setup-sources.md#what-public-projects-do-differently)

## 7. Delivery

**How should this project integrate changes (by PR or locally), and who may merge them?**

Check the delivery procedure (`deliver.doc`), branch protections and merge authority separately.

- A PR needs a merged state for delivery. A merge commit (`deliver.method = "merge"`) preserves individual commits. `"squash"` condenses history and loses intermediate detail. With neither a remote nor a recorded PR, `"local"` works offline. The feature tip must be in the history of the branch checked out in the main checkout. A local squash can lose that proof. [GitHub PR, Local merge and Method and authority](research/setup-sources.md#review-and-delivery)
- A verified single-repository direct release can supply evidence after internal review when no PR is recorded. The tag and package version must match the release commit, which must include the recorded branch tips and be in `origin/main` history (local `main` if that ref is absent). This records an existing release. There is no `direct` method. [Verified direct release](research/setup-sources.md#review-and-delivery)
- `deliver.merge = "me"` keeps a human handoff. `"agent"` delegates merges to delivery sessions. The form can authorize one merge instead. Lynceus itself never merges the feature. Publishing and installation each need separate authorization. [Who merges](research/setup-sources.md#review-and-delivery)

**If skipped**, keep current delivery rules. With no method set, follow repository instructions or seek clarification. Merge authority defaults to the human.

## 8. Monitoring

**What evidence will show that delivery succeeded?**

Check the release procedure for required proof. Checking whether the first production run after merge succeeded is simple but may take time. An explicit condition in `monitor.success`, with `monitor.tools` and `monitor.doc`, can tie verification to the released revision. If policy requires a matching receipt, a statement of success alone cannot replace it.

**If skipped**, keep the current criterion, by default a successful first production run after merge. Leave monitoring open until there is proof. [Success condition](research/setup-sources.md#monitoring-and-cleanup)

## 9. Cleanup steps

**Which extra steps, if any, should run after integration?**

Check closure and branch retention rules. Ordered skills or commands in `done.steps` make chores repeatable but need the right tools and stop at the first failure. Ordinary worktree removal checks active work, local changes and integration, then keeps the branch. The verified Lynceus installer can also remove merged local branches, but only for the named feature and branch pairs.

**If skipped**, keep existing steps. With no list there are no extra commands. Check cleanup separately because it can fail even when installation succeeds. [Remaining work and Scope of cleanup](research/setup-sources.md#monitoring-and-cleanup)

## Review the diff and ask for consent

1. **Collect the answers** and skips from all nine questions. Recheck the effective profile. If the repository owns `docs/agents/delivery.toml`, explicitly refuse the local override in the reply and finish with advice only. Otherwise summarize the proposed keys, exact values and reasons. If there are no changes, explain why and finish without creating a file.
2. **Show the exact final diff** for `profiles/<repo>.toml` against its current bytes. Show the effective configuration and its single source beside the diff. Use a unified diff with `/dev/null` as the old file for a new profile. Include only the proposed edits and necessary table headers. Omit unrelated context and refuse any edit that cannot be shown without revealing private data. List any changes caused by activating profile defaults, including effects on skipped choices. Never serialize the loader’s expanded defaults back to TOML.
3. **Ask for approval in words.** “May I apply this diff and the listed effects? You can approve all, name specific keys, request changes or decline.” Wait. Silence is not approval. An earlier answer to a setup question grants no permission to write.
   - **Revision.** Discuss alternatives, show the revised diff and effects, and ask again. Previous approval does not carry over.
   - **Partial approval.** Keep only the named keys at their approved values. Show the narrowed diff and explicitly refuse the other edits. If the subset introduces a new effect or needs another key, ask again before writing.
   - **Rejection, silence or unclear consent.** Write nothing. Record the refusal and reason in the reply, for example “I refused the edit because I have no explicit approval. Nothing changed.” Do not create a file to record a refusal.
4. **Apply only the approved edits** after the user approves in words. First confirm that the checkout, selected source, effective settings and target bytes still match the preview. If anything changed, write nothing, revisit the source rules and seek fresh approval for any new diff. Refuse an edit if the target could redirect the write to another file or the change would have an unapproved effect.
5. **Verify and report.** Compare the actual diff with the approved edits and read the effective profile again. Preserve every unapproved key, comment, space and line ending outside those edits byte-for-byte. Leave every other repository’s profile and all other settings untouched. Report the applied keys, effective source, any refusals and any mismatch. Never add a repair without fresh consent.
