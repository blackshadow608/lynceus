# Working on Lynceus

Read [CLAUDE.md](CLAUDE.md) first. Its repository rules, area reading list, scratch environment and completion checks apply to every coding agent. Read [decisions](docs/decisions.md) before design work.

For plugin or executor changes, start with [Extending Lynceus](docs/extensions.md). Keep plugin scripts and paid agents out of tests. Use an unused loopback port if the documented scratch port is busy. Never stop another server to free that port.

Update the affected guide and decision log with behavior changes. Check changed JavaScript with `node --check`, run `npm test` and verify UI changes in a scratch browser session. Report skipped checks. Leave merging to the user.

For extension tests isolate all three roots with `LYNCEUS_PLUGIN_STAGING`, `LYNCEUS_PLUGIN_MANAGED` and `LYNCEUS_PLUGINS`. Point `LYNCEUS_CONFIG_LOCAL` at a scratch file and register fixture executors only. Test a first installation with an empty active folder, stale approvals and the restricted note boundary. For UI changes read [Interface guide](docs/design.md) and follow [Board QA](docs/board-qa.md), including keyboard and narrow-screen checks. Keep owner approval for a merge separate from authorization to publish or install a release.

For queue changes, test mixed providers with the stubs and check restart, pending input and interruption against the original session and turn. Keep queue admission on the server. Test extracted browser modules through their exports and verify their integration in Chrome.

For Lynceus releases, follow [Finish a verified release](docs/releases.md#finish-a-verified-release). Include one `--cleanup project/slug=branch` for each shipped feature in scope. The owner has authorized these guarded closures, worktree removals and merged local branch deletions. Verify each result before reporting completion. Keep all other approvals separate.
