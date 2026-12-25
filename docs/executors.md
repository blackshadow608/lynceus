# External executors

A third agent, beside Claude Code and Codex, started from the same start form and the same MCP button. Describes
`src/external.mjs`, the `executors` setting (`src/config.mjs`), its registration in `src/executors.mjs`, and the
example in `examples/executors/example-executor/`. How to add an executor *in core* instead is in
[Extending Lynceus](extensions.md); Claude and Codex are unchanged by any of this.

## What it is

An executor is a local command the user trusts. Lynceus runs it in the session folder with the prompt of the start
form, reads the session id it prints, and saves a run for it — the same four things it does for `claude --bg`.
Nothing else: version 1 has no screen, no answer, no stop and no queue for an external session.

| | Claude | Codex | An external executor |
| --- | --- | --- | --- |
| Start from the start form and `do` | yes | yes | yes |
| Model and effort | the run settings of `workflow.json` | the installed Codex's own list | the `models` / `efforts` of its entry |
| Queue | yes | no | no |
| Screen, answer, stop | yes | on the page | no: refused by name |
| Usage warning and meters | yes | no | no |
| Session log, "What is it doing?", links | yes | yes | saved launch only |

## Three rules

1. **Explicit, local and never probed.** An executor exists because the user wrote it in `config.local.json`. The
   list is read from the settings (`readExecutors`); reading it, drawing the start form or listing the agents over
   MCP runs no command and touches no disk. A command runs only on a start, and its status command only in the
   duplicate check of the next start.
2. **No shell.** The command and its arguments are a list, run with `execFile` and no `shell`. A prompt holding
   `$(…)`, backticks, `;`, quotes or a newline reaches the program as those characters. Nothing is quoted, escaped
   or joined into a command line anywhere on the way.
3. **An unobserved session is never free.** Lynceus cannot watch an external agent. Its run keeps the status
   `running` until the executor's own status command says `finished`, and `running` reads as the agent state
   `unknown`, which refuses a second start for the same item (`launch` in `src/model.mjs`). An executor with no
   status command holds its item until the run is removed by hand.

## The setting

`executors` in `config.local.json` is a list. One entry:

```json
{
  "id": "example",
  "label": "Example agent",
  "command": "/absolute/path/to/example-executor.mjs",
  "args": ["start", "--folder", "{cwd}", "--name", "{name}", "--prompt", "{prompt}"],
  "statusArgs": ["status", "--session", "{sessionId}"],
  "modelArgs": ["--model", "{model}"],
  "effortArgs": ["--effort", "{effort}"],
  "models": ["small", "large"],
  "efforts": ["low", "high"],
  "timeoutMs": 60000
}
```

| Field | Rule |
| --- | --- |
| `id` | Required. 2 to 24 lower-case letters, digits and `-`, starting with a letter. Not `claude` or `codex`. Unique: a repeated id is not registered. It is also the prefix of every session key of this agent (`<id>:<session id>`) and the `**Provider:**` value of a ticket. |
| `label` | The name on screen. Defaults to the id. |
| `command` | Required. One program, not a command line: no quotes, pipes, redirections or other shell characters. `~/` is expanded. A path with a space in it is fine. |
| `args` | Required, a list of strings. One of them must hold `{prompt}`. |
| `modelArgs`, `effortArgs` | The arguments added when the start has a model or an effort, and left out when it has none (so `--model ""` never goes to the command). `modelArgs` is the only place for `{model}`, `effortArgs` for `{effort}`. |
| `statusArgs` | The arguments of the status command. One of them must hold `{sessionId}`. Without this field a started session stays unobserved. |
| `models`, `efforts` | What the start form offers, and the only values a start accepts. Empty or absent: the form offers "your setting" alone and a start with a model or an effort is refused. Each needs its own `*Args`. |
| `timeoutMs` | How long the start command may take, 1000 to 600000. Default 60000. |

Placeholders: `{prompt}`, `{cwd}`, `{name}`, `{item}`, `{key}` in `args`; `{model}` in `modelArgs`; `{effort}` in
`effortArgs`; `{sessionId}` and `{cwd}` in `statusArgs`. Any other `{word}` is a mistake and the entry is not
registered. A bad entry never becomes a half-executor: it is left out, and the server prints the reason at start.

## The command protocol

**Start.** `command` with `args` (and `modelArgs` / `effortArgs`), run in the session folder, with the tool's own
environment. It must exit 0 within `timeoutMs` and print one JSON object on a line of its own — the last JSON line
of stdout is the one read:

```json
{"sessionId": "ex-7f3c", "state": "running"}
```

| Field | Meaning |
| --- | --- |
| `sessionId` | Required. Letters, digits, `.`, `_` or `-`, at most 200, no `:`. Lynceus saves the run as `<id>:<sessionId>`. |
| `state` | `finished` means the work is over and the item is free again. Anything else, including no field at all, means `running`: the session is unobserved and holds its item. |

A non-zero exit, a timeout, a missing program, or stdout with no usable JSON line is a failed launch: no run is
saved. A command that exited 0 without a usable id may still have started something, so the message says so.

**Status.** `command` with `statusArgs`, run in the folder of the run, at most 10 seconds. It must print
`{"state": "running"}` or `{"state": "finished"}`. Only `finished` is believed; anything else, an error, a timeout
or a missing program leaves the session as it was. It is asked in one place only: the duplicate check of the next
start for that item. Nothing polls it.

## What a start does

`startSession` in `src/model.mjs` owns the whole path and is the same for every provider: the item lock, the folder
check, the feature's worktree check, the prompt, the duplicate check, and the one task claim after the launch. The
adapter (`startExternal` in `src/external.mjs`) validates the model and effort against the entry's own lists,
answers a dry run with `{ dryRun, cwd, command, args }` and starts nothing, rechecks the task line immediately
before it dispatches, and saves the run at the session id the command printed.

A **stale task** is refused before the command runs: the start form sends the exact task line it showed, and a line
that changed since is a `Conflict` (`validateTaskClaim`). The claim itself (`- [/]`) is written after the launch,
and a claim that fails then never retries the launch.

**On the page:** "Agent for this session" lists Claude Code, Codex and every registered executor; switching keeps a
separate draft per agent. The model and effort lists come from the entry. There is no usage warning, no skills list
and no stage recommendation for an external agent — those are Claude's. "Copy as a terminal command" shows the real
command line, filled by the same `buildArgs` (`public/provider.js`) the launch uses.

**Over MCP:** `do <key> start_item` starts a ticket whose note says `**Provider:** <id>`, with the same refusals.
The usage refusal counts Claude usage only, so an external start is not refused by it (decision of 2026-12-10). The
answer names the provider beside the session id.

## What is not there in version 1

- No screen, answer or stop: the dispatcher of `src/executors.mjs` refuses each one by name
  (`This session's provider ("example") does not support a screen.`). It never falls through to Claude's.
- No queue: a ticket with an external provider is "start it from its ticket panel", as a Codex ticket is.
- The Sessions row opens a read-only launch record with the prompt, folder and last known outcome. No transcript, no "What is it doing?", no links from the files it touched, no usage. The MCP
  answer of a start still ends with `Next: wait …`, and `wait` cannot follow this session: it watches logs. Look at
  the session in the executor itself.
- No `**Provider:**` line for a plain task line: a task is started with another agent by choosing it in the start
  form (the choice travels with that one `POST /api/start`). Over MCP, `do start_item` takes the provider from the
  note, so only a ticket with `**Provider:** <id>` starts with an external agent there — the same as Codex.
- No second start while a session is unobserved, and no button to clear that: the run row is the only record.

## Testing

`test/external-executor.test.mjs` runs the whole path against `examples/executors/example-executor/`, in a scratch
vault, data folder and projects folder, with no port and no real agent. It covers the setting's validation
(unique ids, unknown fields and placeholders, a command line in `command`), that listing the executors runs
nothing, the launch and its dry run, the task claim, a stale task line, a duplicate start, the status command
freeing the item, a launch failure, a launch with no id, the prompt arriving unchanged through no shell, provider
identity (`<id>:<session>` ids, which never reach Claude's live list) and the capability refusals. See
[testing](testing.md).
