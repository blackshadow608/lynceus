# Install Lynceus for a project

Use this checklist when a person asks you to install Lynceus from a link. Work in their language. A complete installation has a reachable board, the intended project, four built-in skills and a verified connection for the chosen client. Project workflow choices come afterwards. Report any unfinished step by name.

## 1. Locate the project and installation

- Record the original Git root, branch, remotes, working tree status and project instructions before switching folders. Use the main checkout's parent as the projects directory. Keep the installation, notes and personal settings outside the target repository.
- Check for an existing installation, running board and client registration. Reuse a matching setup. Never overwrite another client's settings, change ports behind its back or stop an existing server to make room.
- Use macOS or Linux, Git and Node 24+ with npm. Python 3.11+ is needed for profiles. Use the current client (Codex or Claude Code). A Codex user can set up the board without installing Claude Code. Check local policies before enabling tools on a work machine.
- If you already cloned Lynceus to read this file, use that clone. Otherwise choose a lasting location, for example:

```sh
git clone https://github.com/blackshadow608/lynceus "$HOME/Lynceus/stable"
cd "$HOME/Lynceus/stable"
```

All commands below run in the Lynceus installation. No package download is required for the board. Do not generate wrappers, launch scripts or extra tracked files in either checkout.

## 2. Configure a new board

Explain where the notes and settings will live. The server reads local notes and agent sessions. Use a fresh notes folder unless the owner chose an existing vault. Set the actual parent path and an unused loopback port. Respect reserved ports. Keep these values consistent throughout.

```sh
PROJECTS="$HOME/projects"
VAULT="$HOME/Lynceus/notes"
PORT=4777
npm run setup -- --vault "$VAULT" --projects "$PROJECTS" --port "$PORT" --skills no --yes
npm run doctor
```

Check the resulting ignored `config.local.json` and the vault's `Workflow/README.md`. A missing optional provider or third-party skill can appear in diagnostics. Explain which capability is affected. Stop for a missing board prerequisite. Do not enable automatic permissions or download extra skills to silence a warning. The global instruction snippets printed by setup are optional references. Leave `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` alone unless explicitly requested.

## 3. Link the built-in skills

For an installation request, link the four bundled skills for the active client within the allowed home. This step works offline. The `--skills no` flag above only skips the optional third-party Claude bundle.

| Client | Run | Inspect |
| --- | --- | --- |
| Codex | `npm run skills:link -- codex` | `~/.agents/skills` |
| Claude Code | `npm run skills:link -- claude` | `~/.claude/skills` |

Verify that `lynceus`, `lynceus-flow`, `lynceus-setup` and `lynceus-retrospective` each resolve to a readable `SKILL.md` in this installation. Preserve conflicts. Discovery may require a new chat. See [skills and examples](docs/agent-skills.md).

## 4. Start and verify the board

Use `npm run board:start`. For an isolated trial without provider executions use `LYNCEUS_CLAUDE=/usr/bin/false LYNCEUS_CODEX=/usr/bin/false npm run board:start` in a fresh installation with no plugins. That environment applies to this server process. Do not claim a provider was tested.

After the launcher exits, run `npm run board:check` in a **separate shell command**. Verify the printed URL, PID and project name. If the project is absent, recheck the main Git checkout and projects parent. Check Rules → Repo profiles for the active sources. Review `data/server.log` for startup warnings without sharing private content. If native watch fails (for example `EMFILE`) and periodic Markdown checks start, note updates still work with a short delay. Repeated incomplete checks require investigation. Do not change system limits automatically.

The background process needs no open terminal. It does not install a login service. Some managed environments end all processes when the session closes. Give the user the installation path and restart command. If background execution is forbidden, leave `npm start` running in a user-owned terminal and explain that closing it stops the board. Never claim persistence across logout or reboot. To stop a background board, check for active sessions and queues, verify the current PID and its listener belong to this installation, then send SIGTERM to that PID only.

## 5. Connect the active client

MCP registration connects the chat to the local board. It does not start a model. It exposes tools that can read the board, edit notes and launch paid sessions. Explain that scope. Keep normal permission prompts. Never run a paid session as an installation check.

First confirm `npm run board:check` lists the project. If the board is down, finish step 4 before attempting registration. Use the printed numeric loopback address, including the selected port. Check `codex mcp get lynceus` or `claude mcp get lynceus`. If missing and authorized for this client, register the endpoint printed by `board:check`. In an isolated test with permission to configure the disposable client home, register there only. If permission is unclear, ask one focused question about connecting the client before moving on to workflow preferences. If the client blocks the registration command, report the exact command and ask for approval. Do not retry by writing configuration files directly. Leave the working board and links in place. Ask only about the blocked connection. Defer the workflow interview until the user answers. Omit optional downloads and global instruction changes from that question. Never silently skip this step or register both clients by default.

```sh
# Use the actual port. Run only the matching line.
codex mcp add lynceus --url "http://127.0.0.1:$PORT/mcp"
claude mcp add --transport http -s user lynceus "http://127.0.0.1:$PORT/mcp"
```

Repeat the matching `mcp get`. Verify the URL and read-only discovery with the client's tool list or this probe:

```sh
curl -fsS -H 'Content-Type: application/json' --data '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' "http://127.0.0.1:$PORT/mcp" |
node -e 'const tools = JSON.parse(require("fs").readFileSync(0)).result.tools; for (const name of ["features","evidence","guide_setup","guide_retrospective"]) if (!tools.some(t => t.name === name)) throw Error(name); console.log("MCP tools available")'
```

A successful endpoint probe alone does not prove client registration. If the client needs a restart, say so. If the user declines MCP, leave it disconnected and continue with the local guide when requested.

## 6. Hand off to project setup

Check both Git working trees against their initial state. Report the board URL, how to restart it, project visibility, skill links, MCP status and warnings. Name each flow skill the doctor lists as missing and the board step that calls it: `/to-tickets` a planning session, `/implement` a build session of a ticket, `/code-review` a review session. Say that such a step still starts, but the agent then works without the skill’s procedure. Do not download the skills to silence the warning. Separate recommendations from settings already saved.

When asked to choose a workflow, use [the setup guide](docs/guides/workflow-setup.md) in this chat. Read the actual project requirements. Explain one likely next task, who runs which checks and who merges. Reuse known answers. A local merge still requires any mandated human review. Keep that separate from the choice of who merges. Use documented keys such as `deliver.method = "local"` only after verifying them against the active profile schema. Ask one concrete unresolved question at a time. Show the exact local diff and get explicit consent before changing the workflow. No reply means no change.
