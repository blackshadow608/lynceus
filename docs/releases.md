# Stable releases

## Publish from development

Use Node 24+, Git and Python 3.11+ with pytest. Set PYTHON to the interpreter path if needed. Run `npm run verify` for the Node and Python suites without publishing. For a smoke test, use a separate config, vault, data directory and port as in [testing](testing.md). Inspect the board, open a ticket and switch agents before starting a session.

Review the changes, bump the stable version in package.json and commit. Run `npm run release` only when authorized to publish directly to main. It requires a clean checkout based on origin/main and an unused version. It reruns both suites, then pushes the tested commit to main and its vX.Y.Z tag in one atomic Git push. No force push. If branch protection requires a PR, merge through that process first and run the command from the approved main commit. A failed push publishes neither ref.

## Install and recover

Keep the stable clone on a detached release tag and the vault outside it. Finish any live sessions, stop the server and back up data before upgrades involving storage changes. For a checkout older than the update command, verify that `git status --porcelain` is empty, then run `git fetch origin tag v0.2.0` and `git checkout --no-overwrite-ignore --detach v0.2.0` once.

After that, `npm run update:stable` fetches the latest stable numeric tag. It checks ancestry and the package version and refuses dirty checkouts. An explicit tag allows an intentional downgrade. A repeated update keeps the existing rollback point. Run `npm start`, refresh the browser and verify the board and a known ticket. Stop the server before `npm run rollback` and restart afterwards. The previous commit is stored locally in refs/lynceus/previous. A version predating these scripts requires Git for the next switch.

The updater never runs setup. Review template changes separately before applying them to existing notes.

## Verified releases of Lynceus

Run `npm run preflight` once before parallel work. Give each worker a separate set of files and focused tests. Keep all required queue checks. Record the test identifier and revision in validation signals. A partial green run cannot attest to a full suite. Review the integrated diff and repeat the relevant reproductions after fixes. Keep direct publication subject to the owner's approval.

For a new direct release add these headers to the feature home above its first section, replacing the placeholders with real values.

```markdown
**Delivery:** direct vX.Y.Z FULL_COMMIT_SHA
**Monitoring:** github-stable OWNER/REPO
```

1. Check with `node src/release-ci.mjs OWNER/REPO vX.Y.Z FULL_COMMIT_SHA`. GitHub runs Linux on main and pull requests. The installer checks the latest test.yml push on main at the exact release SHA and verifies the remote tag separately. No tag workflow is required. A missing, cancelled, failed or inaccessible required run blocks installation. Retry a complete run after runner capacity failures. In the project checkout run `git fetch origin main tag vX.Y.Z`, fast-forward main with `git merge --ff-only origin/main` and confirm `git rev-parse vX.Y.Z^{commit}` returns FULL_COMMIT_SHA. The board resolves the tag there independently of the stable clone.
2. Run the updater from an independent terminal with the stable clone as its current directory. Use the same environment as the server. Run `node /path/to/reviewed/scripts/install-verified.mjs OWNER/REPO vX.Y.Z FULL_COMMIT_SHA PORT PROJECT/FEATURE --dry-run` and inspect the JSON. Dry-run checks prerequisites without running the Mac suite. Repeat without the flag only after authorization. This runs the full Node and Python suite on macOS in a temporary clone of the exact candidate before stopping anything. Set PYTHON to an interpreter with pytest. A repeat installation requires the original matching pre-install proof and cannot recreate it. The CLI rechecks CI, refs and idle state after the suite. The stable process must be a dedicated Node process without a watcher. The updater refuses to stop earlier releases without the drain API. For the first upgrade, after successful Linux and local pre-install checks, have the owner stop the idle legacy server and use the explicit tagged update above. Restart the new checkout with `node src/server.mjs` before monitoring. Do not use the legacy path for later releases. Drain sessions and queues first. A failed upgrade attempts to restore the prior verified commit. Inspect recovery evidence before retrying.
3. From the upgraded stable clone run `npm run monitor:stable -- OWNER/REPO vX.Y.Z FULL_COMMIT_SHA PROJECT/FEATURE`. This checks CI again, confirms the boot revision and local settings, and probes the board, ticket presence and MCP. Refresh the board. The local receipt under data/stable-monitor is scoped to the feature and release. A new tag or commit requires fresh evidence. Re-run after a later CI attempt or a rollback. A receipt records a point-in-time check and does not poll GitHub.
4. Only then consider cleanup. A free-form Monitored line is insufficient for this opt-in policy. Existing projects retain the original behavior.

## Finish a verified release

For this repository the owner authorizes cleanup of the features shipped in each verified release. The release driver must list each included feature and local branch when running the installer. Read the pairs from the release plan and confirm the worktree entries. Never build this list by scanning every merged branch. The positional feature key is only a smoke probe.

From the stable clone, use the reviewed installer in the project checkout. Run first with `--dry-run` and repeat without it. Replace the example keys, branch names and release variables.

```sh
node ~/projects/lynceus/scripts/install-verified.mjs blackshadow608/lynceus "$TAG" "$SHA" 4777 lynceus/example \
  --cleanup lynceus/example=ec-example --cleanup lynceus/second=ec-second --dry-run
```

Dry-run validates the target list and installation prerequisites. It never writes notes or removes folders. Without cleanup arguments the installer retains its original install-only behavior. Use that mode for installations without a scoped release plan. Keep PR, explicit Delivery and github-stable receipt workflows on their own review and monitoring paths above.

For direct single-repo installations without those headers, successful CI, macOS verification, runtime, board, MCP and snapshot checks precede cleanup. A task-only feature may have no review folder. All work must be complete, all review comments resolved and all checks clear. The installer checks the release tag and main in the development checkout, then uses MCP to close with `keep` and remove the named worktree. It verifies removal and deletes only the merged local branch with `git branch -d`. Notes, remote branches and unrelated checkouts stay in place.

Inspect every entry in `cleanup`. Expect `cleaned` or `already clean`. A `cleanup-blocked` result exits nonzero and preserves the verified installation. Inspect the reported target and retry the same command after resolving the cause. A closed feature with its tree still attached resumes at removal. If the tree is already gone but a branch remains, inspect its exact tip and ownership manually. The installer refuses to infer ownership from a name alone. Never force removal.
