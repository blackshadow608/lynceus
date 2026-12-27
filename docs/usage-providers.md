# Usage providers

Open a provider in the sidebar to see the account limits it reports, when they reset and when the values were observed. **Refresh** repeats eligible probes. **Check dependencies** diagnoses both installations. Neither action starts an agent turn. Local token counts describe indexed activity and cannot predict an account allowance.

## Install and troubleshoot

Install the CLI you use, sign in with that CLI, then start Lynceus. No extra API key, credential export, external collector or shell configuration is required. An absent CLI has its own status. A successful account read can omit a window. **Not reported** means the provider supplied no such window. **Last** identifies an older reading or a failed refresh. **Expired** hides the previous percentage after reset. Check the source and time in the panel. A missing percentage never means zero.

- Claude Code runs its built-in `/usage` in safe mode with tools and persistence disabled. The parser accepts English session, weekly and named model lines. Unknown output, reported model turns, token consumption or cost fail the check. Install a compatible version if diagnostics fail. No private HTTP endpoint or login token is needed.
- Optional Claude status files can update each window independently. For a collector you already control, set `LYNCEUS_USAGE_DIR` to a private directory and restart. Write a JSON file per session with `captured_at` in Unix seconds and `rate_limits.five_hour` or `rate_limits.seven_day` containing `used_percentage` and `resets_at` in seconds. Use a separate directory per account. The legacy default is `~/.local/share/agent-deck/context-usage`. To disable file input, point the variable at an empty directory and restart. Lynceus does not edit Claude settings. Files lack a verified account identity. Switch directories when switching accounts.
- Codex reads account limits by duration from its app-server. A successful snapshot replaces all windows. A known account change clears cached readings. A temporary failure retains the last direct reading even when the CLI omitted the account ID. The timestamp is preserved and the panel marks it as old. A valid but unsupported duration clears previous readings and shows **Not reported** without increasing the retry delay. Local logs are a fallback only before the first successful direct reading for an unidentified client. Those observations cannot prove account ownership. An explicit sign-out suppresses fallback. No model-specific live event is treated as an account allowance.
- Background reads start at ten minutes for Claude and five minutes for Codex. Consecutive failures increase the interval up to thirty minutes. Refresh has a thirty-second cooldown per source. The minute scheduler and browser refresh share in-flight reads. The browser labels readings over thirty minutes old. The existing server rule for Claude usage credits remains in force until reset.

## Add a built-in adapter

Register a trusted adapter in the array in `src/usage.mjs`. Registration is independent of executors and plugin permissions. An entry supplies a unique lowercase ID, display label, asynchronous refresh and synchronous snapshot. Refresh owns a bounded timeout, request coalescing, rate control and sanitized failure state. Never return credentials, account IDs, raw errors or transcript text. Snapshot reads the cache only. Use `meter` from `src/usage-providers.mjs` to normalize each supported window.

```js
{
  id: 'example',
  label: 'Example',
  refresh: options => cache.refresh(options),
  snapshot({ now }) {
    const { daily, error, refreshing } = cache.view();
    return {
      meters: [meter('daily', 'Daily', [daily], now, '24h')],
      sources: [{ name: 'Example account', note: 'Local CLI', error }],
      refreshing,
    };
  },
}
```

A candidate supplies `pct` used from 0 to 100, observation `at` and optional `resetsAt` in milliseconds, and a public `source` label. Use a stable key and short window name. Return windows in tie-break order. A model window needs its own key and model label. Omit unsupported capabilities. An empty candidate list produces a missing meter. Provider states include ready, loading, unknown, missing, signed-out and unavailable. Provider failure must not prevent other providers from responding.

The board and MCP enumerate the registry. The top-level compatibility fields still mirror Claude for the credit guard. A new meter cannot impose a new launch or queue rule. Review admission separately. Add fixture coverage like `test/usage-adapters.test.mjs` and run the [browser checks](board-qa.md).

## Recovery and compatibility

After an authentication rejection, both adapters suppress secondary observations until a successful direct read. A timeout does not restore access. A valid response containing only named model buckets does not supply an account allowance. MCP shows expired windows without percentages. Old readings that have not reset retain their age marker. Reset timestamps must fit the JavaScript Date range. A malformed provider is isolated from healthy peers.

The compatibility fields cover Claude session, account week and the first model week. Additional model windows are visible in provider details and do not extend the server credit guard.
