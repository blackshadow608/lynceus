# Moving from agent-ui

The tool was called agent-ui before it was called Lynceus. Nothing reads the old names any more (decision 2026-12-12 in `docs/decisions.md`). This note is the one place that names them: the steps for a setup made under the old name. A new setup needs none of this.

Do the steps in this order, with no session of the tool running (finish or stop the driver sessions first: a session that called `mcp__agent-ui__*` tools is not seen as a driver any more).

1. **Stop the tool** (the `npm start` on port 4777).
2. **Merge** the branch with the new name into the main checkout. The folder of the clone may keep its name: a prompt finds the folder at run time.
3. **Database:** `mv data/agent-ui.db data/lynceus.db` in the folder of the clone. Without it the tool starts a new database and fills what it can from the logs and the notes; the old file stays unused. `data/queue.json` keeps its name.
4. **Variables:** every `AGENT_UI_<NAME>` becomes `LYNCEUS_<NAME>` (for example `AGENT_UI_PORT` → `LYNCEUS_PORT`), in a shell profile, a launchd or systemd file, a script. An old name is ignored: the tool then uses the setting or the default.
5. **MCP for Claude Code:** `claude mcp remove -s user agent-ui`, then `claude mcp add --transport http -s user lynceus http://localhost:4777/mcp`. In the allow list (`~/.claude/settings.json`) `mcp__agent-ui__*` becomes `mcp__lynceus__*`.
6. **MCP for Codex:** in `~/.codex/config.toml` the table `[mcp_servers.agent-ui]` becomes `[mcp_servers.lynceus]`.
7. **Your own text:** a skill, a `CLAUDE.md` or a note of your vault that names `mcp__agent-ui__<tool>` or the `agent-ui` folder: change it by hand. The starter vault (`vault-template/`) already says Lynceus.
8. **Start the tool** and run `npm run doctor`: it names the MCP registration it does not find.

The page forgets the "Add to the prompt" text it kept per feature (a browser storage key with the new name).
