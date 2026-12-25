# Example plugins

Not active: nothing here runs. A plugin in the plugins folder runs by its schedule and writes a note into your vault.

To try `example-tasks` (a trusted local command, `sandbox: "legacy"`, the default):

```bash
cp -R examples/plugins/example-tasks plugins/
```

To try `wasm-shout` instead (an isolated `sandbox: "wasm"` plugin: no filesystem, network or process access of its own — `docs/plugins.md` "Sandboxed plugins"):

```bash
cp -R examples/plugins/wasm-shout plugins/
```

`plugins/` is the default plugins folder (`pluginsDir` in `config.local.json` or `LYNCEUS_PLUGINS` change it). A "Plugins" item shows in the menu with no restart. The contract is in `docs/plugins.md`.
