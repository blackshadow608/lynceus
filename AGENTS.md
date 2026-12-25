# Working on Lynceus

Read [CLAUDE.md](CLAUDE.md) first. Its repository rules, area reading list, scratch environment and completion checks apply to every coding agent. Read [decisions](docs/decisions.md) before design work.

For plugin or executor changes, start with [Extending Lynceus](docs/extensions.md). Keep plugin scripts and paid agents out of tests. Use an unused loopback port if the documented scratch port is busy. Never stop another server to free that port.

Update the affected guide and decision log with behavior changes. Check changed JavaScript with `node --check`, run `npm test` and verify UI changes in a scratch browser session. Report skipped checks. Leave merging to the user.
