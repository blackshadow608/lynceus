# Stable releases

## Publish from development

Use Node 24+, Git and Python 3.11+ with pytest. Set PYTHON to the interpreter path if needed. Run `npm run verify` for the Node and Python suites without publishing. For a smoke test, use a separate config, vault, data directory and port as in [testing](testing.md). Inspect the board, open a ticket and switch agents before starting a session.

Review the changes, bump the stable version in package.json and commit. Run `npm run release` only when authorized to publish directly to main. It requires a clean checkout based on origin/main and an unused version. It reruns both suites, then pushes the tested commit to main and its vX.Y.Z tag in one atomic Git push. No force push. If branch protection requires a PR, merge through that process first and run the command from the approved main commit. A failed push publishes neither ref.

## Install and recover

Keep the stable clone on a detached release tag and the vault outside it. Finish any live sessions, stop the server and back up data before upgrades involving storage changes. For a checkout older than the update command, verify that `git status --porcelain` is empty, then run `git fetch origin tag v0.2.0` and `git checkout --no-overwrite-ignore --detach v0.2.0` once.

After that, `npm run update:stable` fetches the latest stable numeric tag. It checks ancestry and the package version and refuses dirty checkouts. An explicit tag allows an intentional downgrade. A repeated update keeps the existing rollback point. Run `npm start`, refresh the browser and verify the board and a known ticket. Stop the server before `npm run rollback` and restart afterwards. The previous commit is stored locally in refs/lynceus/previous. A version predating these scripts requires Git for the next switch.

The updater never runs setup. Review template changes separately before applying them to existing notes.
