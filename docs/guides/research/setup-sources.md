# Repository workflow setup decisions

Evidence reviewed on 2026-12-26. The [source register](#source-register) identifies each project policy, tool manual and Lynceus file. The examples below distinguish published rules from their practical consequences. They contain no measurements of agent performance.

## What public projects do differently

| Project | Observed choice | Where the usual advice breaks down | Sources |
| --- | --- | --- | --- |
| Rust | Many fixes and documentation edits go through ordinary pull requests (PRs). Substantial changes can require a request for comments (RFC) and community agreement first. | A design record for every typo adds a step Rust reserves for larger decisions. Even an accepted RFC leaves implementation priority open. | R1 |
| Go | Most changes need an issue and prior agreement. Maintainers review implementation in Gerrit and trigger multi-architecture trybots after an initial read. GerritBot can mirror a GitHub PR into that process. | Opening a PR alone leaves review work in Gerrit. The same Change-Id can tie revised commits to one review, so counting commits would overcount reviews. | R2, T1 |
| curl | A contributor can send a patch by mail. The project prefers GitHub PRs for tracking and automated tests. Someone may convert a mailed patch into a PR for CI. | The submission channel alone says little about which checks ran. A dependency outage can also fail a job independently of the patch. | R3 |
| Ghostty | Outside contributors disclose the AI tool and extent of use, understand the code themselves and review and edit assisted issue or discussion text. Maintainers are exempt from these rules. | A provider available to a maintainer gives an outside contributor no exemption. The role and the artifact matter even with the same tool. | R4 |
| SQLite | Development happens in Fossil. The official GitHub mirror is a one-way export and accepts no changes. | A working Git remote can be the wrong destination for **both** a PR and a direct push. | R5 |

## What a Lynceus installation actually reads

**Installation and repository settings have different precedence.** Setup collects the vault, projects location, branch prefix, editor and port. It preserves unrelated keys, copies missing starter files and leaves MCP registration to the user. Skills are optional. Local JSON overrides tracked defaults by key, then supported environment overrides apply. The editor, for example, is an installation setting. (L1, L2, L3)

**One profile supplies the entire TOML configuration.** In the standard Node launch, Lynceus clears the standalone loader’s `DELIVERY_CONFIG` override. The loader selects the repository’s `docs/agents/delivery.toml` if present, otherwise the ignored `profiles/<repo>.toml` in the configured profiles directory, using the main checkout’s name. It fills missing keys from schema defaults. With no file, Lynceus uses its own fallbacks. The two TOML files never merge. (L4, L5, L6)

### A silent conflict, worked through

Synthetic example with a valid Git identity. The repository’s `docs/agents/delivery.toml` declares only `git.base = "main"`. The local `profiles/<repo>.toml` declares `git.base = "origin/main"` and `checks.run = ["npm test"]`. The installation sets `editor` in `config.local.json`. (L2–L6)

| Setting | Effective result | Reason | Sources |
| --- | --- | --- | --- |
| Base | `main` | The repository owns the selected file. | L5, L6 |
| Item checks | Empty list | Even the local key the repository omitted is inert. The loader never reads it, so there is no conflicting-key warning. | L5, L6 |
| Editor | Local editor | The JSON reader handles this independently of profile selection. | L2, L3 |
| Same inputs without the repository file | `origin/main` and `npm test`, same editor | The whole local profile now applies. A successful load still says nothing about whether that remote ref exists. | L2, L5–L8 |

A second conflict can survive **successful** loading. Suppose repository instructions require a full suite and the only profile is local with `checks.run = []`. The queue runs no profile commands, while the repository rule still requires the suite. Source comments can warn about moved or missing text. They do not reconcile policies or enforce a check. (L4–L7, L9)

## Planning and agent choices

| Decision | Options and consequences | Sources |
| --- | --- | --- |
| Size of the plan | A single task carries a completion condition and result with little bookkeeping. A feature retains decisions, a spec or approach, tickets and review across sessions. A repository that requires its own spec can keep that artifact and link it from the plan. Rust and Go set different thresholds for prior agreement. | L9, L10, L11, R1, R2 |
| Who does the work | Human-only work avoids delegating a change. Assisted work can split drafting from review, while the contributor can still owe an explanation and disclosure. Claude Code reads project instructions as context. Codex launches through the app server, with a specific turn whose final status can signal failure or interruption. Neither protocol proves policy compliance. | R4, T2, T3, L12, L13 |
| Manual or queued | A manual provider switch can apply to one start. In the queue, an omitted provider selects Claude. Both Claude and Codex are admitted. Claude uses its background session list and supports MCP replies. Codex requires the original thread and turn for recovery and a live connection for pending answers on the page. A later successful turn cannot clear an earlier failure. | L12–L14, T3 |
| What persists | Explicit item choices can avoid reliance on a recommendation. A fresh Codex estimate consumes usage. The delivery profile has no provider or planning section, so editing TOML cannot switch a launch or require an RFC. | L4, L5, L12, R1 |

## Branches, worktrees and checks

| Decision | Options and consequences | Sources |
| --- | --- | --- |
| Base | Without a profile the main checkout’s current branch determines the starting point. A profile defaults to `origin/main`. A named local branch such as Lynceus’s `main` works offline but can lag upstream. A remote base gets a fetch attempt. A failed fetch can leave a usable but stale ref. A missing ref prevents creation. The base also affects the review diff. | L4, L6–L8, L15 |
| Branch name | A fixed `git.branch_prefix` gives consistent naming. The profile default `initials` uses an override or Git identity and can fail if neither supplies initials. An empty prefix leaves just the slug, so identical slugs collide. Without a profile the installation’s `branchPrefix` applies. | L5–L8 |
| Worktree location | The default sibling name is `{repo}-{slug}`. Custom `worktree.parent` and `name` fit other layouts but must keep destinations distinct. Separate worktrees allow concurrent changes. Lynceus refuses an existing branch or folder, and Git normally guards a branch already checked out elsewhere. | L4, L7, L8, T4 |
| Shared files and setup | With a profile, omitted `link` uses selected ignored files and omitted `setup` can run direnv or uv when applicable. Explicit lists choose shared files and ordered commands. Empty lists suppress those defaults. Symlinks share changes with the main checkout. The special `.claude/work` link is handled separately. Without a profile, the installation’s `worktreeSetup` lookup can supply setup. | L5–L8 |
| After each item | Focused checks can save time per item but omit other coverage. A full suite repeats more work and can catch interactions earlier. Profile `checks.run` stops on the first failure. Omitted or empty in an active profile means no commands. Only without a usable profile does `checksOf` consult the workflow map, shipped empty. Branch and cleanliness checks still apply. | L5–L7, L14–L16 |
| Hosted CI | Strict required checks test an up-to-date branch at the cost of more builds. Loose checks save builds but can miss incompatibilities with a changed base. A PR run can exercise a synthetic merge commit. A push run on the released revision answers a different question. | T5, T6, L17, L18 |

**Lynceus in practice.** Its profile runs `node --check` on changed JavaScript files, then `npm test`. The hosted workflow runs Node tests and Python loader tests on Ubuntu for PRs and pushes to `main`. The verified release procedure puts the macOS suite before installation on the exact candidate. The earlier decision to run both platforms in hosted CI explains the portability concern. Today’s workflow and release instructions show where each check runs now. (L1, L15, L17, L18)

## Review and delivery

For ordinary computed feature stages, a ticket review can catch a scope problem before implementation. Completion still requires finished work and a clean latest **code** round. Without a remote or a recorded PR, internal review avoids dependence on a host but provides no independent GitHub approval. The optional `review.pr` skill or command adds a way to open a PR after that round. Omitting it removes the button while a detected remote can still trigger the PR requirement. (L4, L11, L19, L20)

| Route | What establishes delivery | Benefit and cost | Sources |
| --- | --- | --- | --- |
| GitHub PR | In the normal remote flow each recorded PR needs approval or a merged state for review, then a merged state for delivery. Lynceus reads `reviewDecision` and `state` through `gh`. | The host can enforce reviewers and status checks before integration. Credentials, review availability and branch rules matter. An open PR with passing CI alone may still lack approval. | L11, L19, L20, T5, T7 |
| Local merge, no remote or PR | The feature branch tip must be in the history of the branch checked out in the main checkout. Lynceus rejects an unchanged starting tip when the creation reflog identifies it. | Works without a hosting service. A local squash can bring in identical content while losing the ancestry needed for this proof. | L11, L20, T8 |
| Verified direct release | For one repository, one `Delivery` entry with `direct vX.Y.Z` and the full commit ID can satisfy the PR and merge checks after internal review. The local tag must resolve to that commit, the committed package version must match, and the commit must be in `origin/main` history (local `main` if the tracking ref is absent). Recorded feature branch tips must be ancestors of the release. A PR entry keeps the PR path. | The proof can be checked locally without a hosted PR. Moving a tag or advancing a recorded feature branch can invalidate it. It records an existing release and confers no authority to publish. | L11, L18–L20 |

**Method and authority are separate.** A merge commit preserves the individual commits and adds a merge point. Squashing condenses the history and loses intermediate detail. The profile accepts `merge`, `squash` or `local` for `deliver.method`, with optional `deliver.doc`. Leaving the method unset leaves it to repository instructions or clarification. There is no `direct` method. A method alone changes neither host protections nor delivery evidence. (L4, L5, L11, L19, T5, T9)

**Who merges.** The default `deliver.merge = "me"` keeps a human handoff. `"agent"` delegates the merge to the delivery session, and the form can authorize an individual merge. Lynceus itself never merges the feature into the base. This repository chooses `me` and `local`, with no automatic PR command. Publication and installation have separate authorization. Its direct publisher updates main and tag atomically when permitted. A host requiring a PR still requires that route first. (L9, L11, L15, L18, L21, T5, T10)

## Monitoring and cleanup

| Decision | Options and consequences | Sources |
| --- | --- | --- |
| Success condition | The default is a successful first production run after merge. An explicit `monitor.success` with `tools` and `doc` can tie proof to the release. If the run has yet to happen, monitoring stays open for a later check. For Lynceus, evidence includes Linux CI, macOS verification, the running revision, Board and MCP. The optional `github-stable` policy requires a matching receipt. A free-text success line alone cannot satisfy it. | L5, L11, L15, L18 |
| Remaining work | Without `done.steps` there are no extra commands. Ordered skills or commands make repeatable chores explicit but need the right tools and stop at the first failure. Ordinary worktree removal keeps the branch and checks for active work, local changes and merge evidence. A merged PR for the right repository can establish integration after a squash. | L5, L7, L11 |
| Scope of cleanup | The verified Lynceus installer can also remove named merged local branches after checks. It limits cleanup to listed feature and branch pairs. A cleanup failure can leave a verified installation intact, so installation success alone does not establish closure. | L7, L18, L21 |

## Failure cases at onboarding

| Observation | What it establishes and what remains uncertain | Sources |
| --- | --- | --- |
| The Board responds but setup is incomplete | Missing vault configuration, a missing folder and a missing Workflow directory have distinct setup states. A running server alone gives no proof of usable notes. Doctor distinguishes required omissions from warnings such as missing `gh` or an old Python. | L2 |
| The profile appears to use defaults | No file, an unresolved read, Python below 3.11 and an invalid key can look similar. The pending flag, warnings, error and selected source distinguish them. A broken repository file does not cause a retry with local TOML. A valid but shadowed local file can produce no warning at all. | L4–L6 |
| The worktree exists after setup failed | Creation precedes setup. Lynceus retains the tree and its note entry and reports the failure. A second creation can then collide with the existing folder. | L7, L8 |
| Git works but there is no remote | A local branch can support review and delivery. A profile relying on an absent `origin/main` can fail before work begins. A recorded PR still matters even without a configured remote. | L7, L11, L19, L20 |
| There is no Git checkout | A plain folder has no Git branch or ancestry evidence. A note can still exist and the ordinary delivery rule can have no tree to check. A linked worktree is a different case. Its `.git` can be a file, and Git can identify its working tree and common repository. | L5, L7, L19, L20, T4, T11 |

## Source register

Public sources are linked to the pages read. Lynceus references use the checkout at `96fc3dd`. Section and function names locate the relevant evidence.

| ID | Source | Location read |
| --- | --- | --- |
| R1 | Rust design process | [RFCs README](https://raw.githubusercontent.com/rust-lang/rfcs/master/README.md) · scope and RFC life cycle |
| R2 | Go contribution rules | [Contribution guide](https://go.dev/doc/contribute) · Gerrit, GitHub, triage and trybots |
| R3 | curl contributor instructions | [CONTRIBUTE](https://raw.githubusercontent.com/curl/curl/master/docs/CONTRIBUTE.md) · test cases and submitting changes |
| R4 | Ghostty contributor policy | [AI usage](https://raw.githubusercontent.com/ghostty-org/ghostty/main/AI_POLICY.md) · disclosure, understanding and exemptions |
| R5 | SQLite source control | [Why SQLite does not use Git](https://www.sqlite.org/whynotgit.html) · section 3.1, official mirror |
| T1 | Gerrit manual | [Change-Ids](https://gerrit-review.googlesource.com/Documentation/user-changeid.html) · matching revisions to reviews |
| T2 | Anthropic Claude Code manual | [Memory](https://code.claude.com/docs/en/memory) · project instructions and enforcement |
| T3 | OpenAI Codex protocol | [App server](https://developers.openai.com/codex/app-server/) · turn lifecycle and terminal statuses |
| T4 | Git manual | [git worktree](https://git-scm.com/docs/git-worktree) · add, safeguards and administrative files |
| T5 | GitHub repository controls | [Protected branches](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches) · required reviews and status checks |
| T6 | GitHub Actions reference | [Workflow events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows) · `pull_request` and merge refs |
| T7 | GitHub CLI manual | [gh pr view](https://cli.github.com/manual/gh_pr_view) · JSON fields |
| T8 | Git manual | [git merge](https://git-scm.com/docs/git-merge) · `--squash` |
| T9 | GitHub merge configuration | [Merge methods](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/about-merge-methods-on-github) · merge commits and squashing |
| T10 | Git manual | [git push](https://git-scm.com/docs/git-push) · `--atomic` |
| T11 | Git manual | [git rev-parse](https://git-scm.com/docs/git-rev-parse) · working tree detection and top level |
| L1 | Lynceus rationale | [Decisions](../../decisions.md) · 11–12 December setup and CI, 25–26 December delivery and queue changes |
| L2 | Installation choices | [Settings](../../settings.md) · precedence, setup, doctor, first start and Python |
| L3 | JSON reader | [Configuration](../../../src/config.mjs) · `mergeSettings` and `buildConfig` |
| L4 | Profile contract | [Repo profiles](../../profiles.md) · file selection, warnings and keys |
| L5 | TOML schema and reader | [Loader](../../../profile-loader/delivery_config.py) · `Config`, `find_profile`, `load_with_source`, `main_repo_name` and `source_warnings` |
| L6 | Profile consumer | [Profile adapter](../../../src/profile.mjs) · `command`, `profileOf`, `profileNow`, `treeSettings` and `checksOf` |
| L7 | Worktree lifecycle | [Worktrees](../../worktrees.md) · placement, queue checks, creation and removal |
| L8 | Worktree implementation | [Worktree operations](../../../src/worktree.mjs) · `baseOf`, `defaultLinks`, `defaultSetup` and `makeTree` |
| L9 | Shipped rule precedence | [Starter rules](../../../vault-template/Workflow/03%20Rules.md) · R14 and R15 |
| L10 | Shipped planning practices | [Starter flows](../../../vault-template/Workflow/04%20Flows.md) · W4 and W8 |
| L11 | Computed feature stages | [Stages](../../stages.md) · review, delivery, monitoring, cleanup and verified direct delivery |
| L12 | Provider choices | [Codex](../../codex.md) · estimates, start form and mixed queues |
| L13 | Provider capabilities | [Executors](../../../src/executors.mjs) · built-in registry and `queueRestriction` |
| L14 | Queue evidence | [Queue runs](../../data-and-queue-runs.md) · mixed queue, turn identity and handoff |
| L15 | Lynceus’s own policy | [Delivery profile](../../agents/delivery.toml) · Git, checks, delivery and monitoring |
| L16 | Fallback checks | [Workflow configuration](../../../workflow.json) · `checks` |
| L17 | Hosted CI definition | [Test workflow](../../../.github/workflows/test.yml) · triggers, runner and test steps |
| L18 | Publication and installation | [Stable releases](../../releases.md) · publish, verify, monitor and finish |
| L19 | Feature evidence rules | [Stage evaluation](../../../src/vault.mjs) · `deliveryOf`, `reviewFacts` and `stagesOf` |
| L20 | Git and PR evidence | [Stage facts](../../../src/stagegit.mjs) · `isGitMain`, `hasRemote`, `mergedNow`, `verifiedRelease` and `prApproved` |
| L21 | Repository instructions | [Working on Lynceus](../../../AGENTS.md) · merge, publication, installation and release cleanup |
