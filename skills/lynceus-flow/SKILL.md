---
name: lynceus-flow
description: Take a feature through the whole Lynceus workflow, from the feature note to closed, and keep its record true at every step. Use when asked to organise work with Lynceus, to start or continue a feature, or before opening, merging or closing the PR of a feature. For a status question use lynceus.
---

# Lynceus flow

You are the **driver** of one feature. The rules live in the notes vault. This skill says when a step is done and what to write down. Lynceus computes the stage from the notes and git, so work that is not **recorded** does not move the feature.

If Lynceus started this session for one item, stop here and follow that session's prompt.

## Start

1. `features` with `folder`, or the key you were given. No feature yet: `feature_new`.
2. Read `next <key>`, `feature <key>`, `rule W8` and `rule R15`. The repository's own rules and profile (`rule P21`) decide checks, PR, merge and monitoring.
3. Choose how the work runs and say it in one line:
   - **Queue**: `do <key> <step>`, then `wait`, then `next`. For several tickets or a long build. It starts paid sessions: name the steps and the usage that `next` shows, and get one yes for them.
   - **Here**: you do the step in this session, in the feature's worktree. For small work. You then write the records that a Lynceus session would have written.
4. A new worktree: compare its base with the remote base branch (`git fetch`, then `git log HEAD..origin/<base>`). It starts from the main checkout's branch, which can be old. Move it forward before the first commit.

## Steps

After each step call `next`. The step is done when the stage moved, or when `next` names only the following step.

| Step | Done when | Record |
| --- | --- | --- |
| Plan | the approach is agreed | `**Approach:**` in the home note; `decision_add` for each decision |
| Tickets | `npm run -s tickets -- <key>` in the Lynceus folder shows no `missing` and no `Cannot start` | `issues/NN-*.md` (F13) |
| Build | every "Done when" box is true and the repository's checks pass | boxes, `## Result`, `ticket_status` |
| Review | a review ran on the last commit and no comment is open | `reviews/round-N.md` (F14), one line per comment with its result. Also for a review you ran yourself |
| PR (repository with a remote) | the repository's PR step ran, and the bot reviewer, if there is one, has answered | `**PR:** <url>` in the home note |
| Merge | the merge gate holds and the work is in the base branch | `**Now:**` with the merge commit |
| Monitor | the check named by the repository's profile passed | `**Monitored:** YYYY-MM-DD ok <proof>` (F12). Docs only: the check on the base branch is the proof. No run since the merge yet: write no line, say when the next run is |
| Close | worktree and branches are gone, tickets are closed | `do <key> close` after a yes |

## Merge gate

Check all four in one go, right before the merge, on the PR's **head commit**:

1. Every review comment is read, inline ones too (`gh api --paginate repos/<owner>/<repo>/pulls/<n>/comments`), and fixed or answered on its thread.
2. CI passed on that commit and the branch is up to date. A bot reviewer can finish later than CI: wait for both.
3. Review every change since the bot's last reviewed commit. Record the reviewed head SHA. An update from the base branch without conflicts needs CI only.
4. The user's yes covers this state. "Merge it when it is ready" covers the fixes and comments you have told them about. A comment they have not heard of, or a failed check, needs a new yes.

If one fails, fix it and check again. Then merge with `--match-head-commit <sha>`.

### Two variants

- **No bot reviewer.** The repository's rules or its last merged PRs show whether one reviews. Without one, nobody has read the PR: review the head commit yourself and record the round. Gate 3 then covers every commit.
- **No remote** (`git remote` prints nothing). There is no PR and no `**PR:**` line: the last review round with no open comment ends the review. The gate becomes: no open comment, the checks passed on the branch's last commit, that commit was reviewed, and the user's yes covers it. Then merge the branch into the main checkout's branch, by the profile's method.

## Traps

- A fix after a review can break something that was already tested. Test it again.
- A reviewer that reads only the repository cannot see facts about live data or another system. Check those at the source.
- Edit a note only through the Lynceus tools or an exact replace: other sessions write there too.
- `next` says to wait although the work is done: a record is missing. Compare its "To leave" line with the table above.
- `wait` ends with a client timeout: nothing is lost. Call `next`, then `wait` again.

## Ask first

One yes covers one thing: starting paid sessions, the merge, the close, and any change outside the feature's repository. End the message with that one question.
