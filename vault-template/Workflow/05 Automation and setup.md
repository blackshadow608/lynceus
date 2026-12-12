# 05 Automation and setup

What runs by itself (A) and the files outside the vault (S). Index: [[Workflow/README]].

## Automation

| ID | When | What | Output |
| --- | --- | --- | --- |
| A3 | each plugin at the time in its `plugin.json`, only while the Lynceus server runs; at server start when today's run is missing (catch-up); a failed run tries again on the plugin's retry rule; "Run again" on the plugin page or MCP `job plugin_run`; one run at a time | the Lynceus plugin runner runs the plugin's command (`docs/plugins.md`). A change of the task lines → green dot in the page + browser notification. A plugin whose command or folder is missing shows "not set up" and never runs | P22; run state in the Lynceus `data/plugins/<name>.json` |

Lynceus also makes two small paid calls by itself (`claude -p`, `docs/sessions.md` in Lynceus): the feature summary and the model pick. Every other paid call and every session starts only from a click, or from the MCP call of the same button.

## Setup map

| ID | Piece | Path | Backup |
| --- | --- | --- | --- |
| S2 | Global instructions of Claude Code, with one pointer line to `Workflow/README.md` (the Rules page checks it: "Global instructions (S2)") | `~/.claude/CLAUDE.md` | yours |
| S20 | Codex global rules, with the same pointer (or a symlink to S2); optional, the Rules page shows it only when the file exists: "Codex global rules (S20)" | `~/.codex/AGENTS.md` | yours |

## Files of Lynceus outside the vault

| Piece | Path |
| --- | --- |
| Settings: vault, projects folder, branch prefix, editor, port; `worktreeSetup: { <repo>: "<command>" }` = the setup command of a new feature worktree when the repo has no profile (P19, P21, W8) | `config.local.json` in the Lynceus folder (over `config.default.json`; Lynceus `docs/settings.md`) |
| Stages, stage rules, prompts, queue checks, model pick settings | `workflow.json` in the Lynceus folder |
| Machine data: SQLite index and log archive (rebuildable), queue runs `queue.json` (not rebuildable, holds no notes), plugin run state, locks | `data/` in the Lynceus folder; not in git |
| Repo profiles (P21) for repos that keep none themselves | `profiles/<repo>.toml` in the Lynceus folder (the `profile.dir` setting) |
| Plugins (A3, P22): one folder per plugin with `plugin.json`, page, script | `plugins/<name>/` in the Lynceus folder (the `pluginsDir` setting) |
| MCP registration of Lynceus for Claude Code (W8 driver): `claude mcp add --transport http -s user lynceus http://localhost:4777/mcp` | `~/.claude.json` |
| MCP registration for Codex: `[mcp_servers.lynceus]` with `url = "http://localhost:4777/mcp"` and `tool_timeout_sec = 300` | `~/.codex/config.toml` |
| Allow rules for the Lynceus MCP tools (optional: without them each call asks) | `~/.claude/settings.json` → `permissions.allow` |
| Skills of the flow: `/to-spec`, `/to-tickets`, `/implement`, `/code-review`, `/handoff` and the skills they call (P8, P9, R9) | `~/.claude/skills/<name>/` |
