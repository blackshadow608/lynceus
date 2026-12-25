# Example external executors

Not active: nothing here runs. An external executor starts a session only after you name it in
`config.local.json`, and only from a click on a start form or the MCP call of the same button.

`example-executor` is a stand-in for a third agent command, with no agent behind it: it writes a session file,
answers for its status and can be told the work is over. Use it to see the whole path — the start form, the
launch, the task claim, the second start — before you point Lynceus at a real agent.

```json
{
  "executors": [
    {
      "id": "example",
      "label": "Example agent",
      "command": "/absolute/path/to/lynceus/examples/executors/example-executor/example-executor.mjs",
      "args": ["start", "--folder", "{cwd}", "--name", "{name}", "--prompt", "{prompt}"],
      "statusArgs": ["status", "--session", "{sessionId}"],
      "modelArgs": ["--model", "{model}"],
      "models": ["small", "large"]
    }
  ]
}
```

Restart the tool (`npm start` restarts by itself only for a change under `src/`). "Example agent" is then in the
"Agent for this session" list of every start form, and a ticket with `**Provider:** example` starts with it.

The example writes its session files under `$EXAMPLE_EXECUTOR_HOME`, or `<tmp>/lynceus-example-executor`. While a
session is `running` Lynceus will not start a second one for the same item; `example-executor.mjs finish --session
<id>` stands for "the work is over" and frees the item again.

The contract every executor follows is in [docs/executors.md](../../docs/executors.md).
