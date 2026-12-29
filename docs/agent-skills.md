# Use Lynceus with Codex or Claude Code

Start in the Lynceus installation you intend to keep. Your project can stay untouched. A skill is a set of instructions for the chat you already have open. MCP connects that chat to your running local board.

## Connect once

1. Follow [INSTALL.md](../INSTALL.md) for a new copy. Run `npm run setup` from Lynceus to choose a notes folder, project parent folder, branch prefix, editor and port. The optional third-party Claude skills are separate. If the board already works, reuse it. Otherwise use `npm run board:start` and verify with `npm run board:check` in a separate shell.
2. Open [the local board](http://localhost:4777) and check that your project appears under **Rules → Repo profiles**. It should be a Git checkout directly under your configured projects folder. Substitute your port throughout if different.
3. Link the skills for the client you use. Run the MCP registration command only if the client has no Lynceus connection yet. Check an existing connection before changing anything. The local MCP server can edit notes and launch paid sessions, so connect trusted clients only. Keep tool approval prompts enabled.

### Codex

From the Lynceus folder run

```sh
npm run skills:link -- codex
codex mcp get lynceus
# Only if missing
codex mcp add lynceus --url http://127.0.0.1:4777/mcp
```

Open a fresh chat in the target project. Type `$lynceus` and ask “What needs my attention? Read only.” For long waits see [MCP configuration](mcp.md) for the timeout.

### Claude Code

From the Lynceus folder run

```sh
npm run skills:link -- claude
claude mcp get lynceus
# Only if missing
claude mcp add --transport http -s user lynceus http://127.0.0.1:4777/mcp
```

Start Claude Code in the target project. Check the connection with `/mcp`, then try `/lynceus What needs my attention? Read only.`

## Pick a task

| Goal | Codex | Claude Code | Try saying |
| --- | --- | --- | --- |
| Understand feature work or run its next step | `$lynceus` | `/lynceus` | What is blocking checkout/search? |
| Take a feature from plan to closed | `$lynceus-flow` | `/lynceus-flow` | Continue checkout/search. Ask me before the merge. |
| [Configure a project](guides/workflow-setup.md) | `$lynceus-setup` | `/lynceus-setup` | Set up Lynceus for this project. Show what happens on the next change before asking me to decide. |
| [Review queue history](guides/workflow-retrospective.md) | `$lynceus-retrospective` | `/lynceus-retrospective` | Why did the queue stop this week? Separate observations from possible causes. |

For example, if the team sets `git.base` to `main` and omits `checks.run`, you can keep a personal test command in Lynceus. A team setting of `checks.run = []` explicitly disables those checks. Expand your repository on Rules to verify each source. Review the proposed diff before approving a write. Neither guide edits the managed repository. Version 0.12 supports local TOML changes. Custom stage editing is unavailable in this release.

For a separate session, expand the repository on Rules and choose **Setup guide** or **Retrospective guide**. Check the folder and prompt, choose a provider and press **Start in the background**. This can spend provider quota. Follow the run in Sessions. Opening a form is free. If the agent cannot access the guide files from the current sandbox, use a trusted workspace with access to the Lynceus installation or open the linked guide yourself. Do not copy private logs into chat.

## Manage links

`npm run skills:link -- codex claude` links all four folders from [skills](../skills) into [Codex user skills](https://learn.chatgpt.com/docs/build-skills) at `~/.agents/skills` and [Claude Code personal skills](https://code.claude.com/docs/en/skills) at `~/.claude/skills`. macOS and Linux are supported. Links follow updates in the same checkout. The command checks all destinations first and refuses conflicting files. It does not configure MCP or download dependencies. To uninstall, inspect the links with `ls -l` and use `unlink` on each Lynceus link you created. Leave other skills and the source folders intact.

If a fresh chat cannot see the board, run `npm run health` in Lynceus, confirm the configured port and check MCP in the client. If a guide is missing after an update, verify that the link still points to this installation. A guide can explain a missing dependency without launching another agent.
