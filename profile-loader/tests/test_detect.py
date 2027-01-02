"""The profile detector on synthetic repositories: what it proposes, what it leaves open, and that the loader accepts it."""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from delivery_config import load, source_warnings  # noqa: E402
from detect import DetectError, classify, detect, main, setup_preview, to_json, to_toml  # noqa: E402


@pytest.fixture(autouse=True)
def plain_git(monkeypatch):
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")


def git(repo: Path, *args: str) -> str:
    return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", *args], cwd=repo, check=True,
                          capture_output=True, text=True).stdout.strip()


def make_repo(path: Path, files: dict[str, str], branch: str = "main", remote: str | None = "main") -> Path:
    """`remote`: the one branch the remote has, seeded as a tracking ref; None = no remote."""
    path.mkdir(parents=True)
    git(path, "init", "-q", "-b", branch)
    for name, text in files.items():
        (path / name).parent.mkdir(parents=True, exist_ok=True)
        (path / name).write_text(text)
    git(path, "add", "-A", "-f")
    git(path, "commit", "-q", "--allow-empty", "-m", "first")
    if remote:
        git(path, "remote", "add", "origin", "https://example.invalid/shop.git")
        git(path, "update-ref", f"refs/remotes/origin/{remote}", "HEAD")
    return path


def values(repo: Path) -> dict:
    return {k: v["value"] for k, v in detect(repo).keys.items()}


def missing(repo: Path) -> dict:
    return {m["key"]: m["why"] for m in detect(repo).missing}


def assert_loads_clean(repo: Path, tmp_path: Path, monkeypatch) -> None:
    """Every proposed value survives the real loader, and every citation holds."""
    profile = tmp_path / "proposal.toml"
    proposal = detect(repo)
    profile.write_text(to_toml(proposal))
    monkeypatch.setenv("DELIVERY_CONFIG", str(profile))
    config = load(repo)
    for key, entry in proposal.keys.items():
        section, name = key.split(".")
        got = getattr(getattr(config, section), name)
        assert (list(got) if isinstance(got, tuple) else got) == entry["value"], key
    assert source_warnings(profile, repo) == []


PYTHON_RULES = """# Shop

## Static checks

Each of these must pass before a merge.

| Linter | Command |
| --- | --- |
| ruff | `uv run ruff check` |
| secrets | `uv run -m tools.secret_scan .` |
| unused | `uv run -m tools.unused` (locally: `uv run -m tools.unused python`; the full form is slow) |
| one file | `uv run mypy <file>` |

Never run `uv run flake8 .` here.

## Tests

Every change must pass the tests:

```sh
$ uv run pytest ./tests   # all of them
uv run ruff format .
```
"""


def test_python_repo_static_checks_in_the_suite_out(tmp_path, monkeypatch):
    repo = make_repo(tmp_path / "shop", {"AGENTS.md": PYTHON_RULES, "uv.lock": ""})
    assert values(repo)["checks.run"] == [
        "uv run ruff check",
        "uv run -m tools.secret_scan .",
        "uv run -m tools.unused python",
    ]
    why = missing(repo)["checks.run (test suite)"]
    assert why.startswith("uv run pytest ./tests found at AGENTS.md:21; add it only after timing it")
    assert "10 minutes" in why
    assert any("uv sync --all-extras" in n for n in detect(repo).notes)
    assert_loads_clean(repo, tmp_path, monkeypatch)


def test_a_mentioned_tool_or_an_unrequired_command_is_no_check(tmp_path):
    repo = make_repo(tmp_path / "shop", {"README.md": "# Shop\n\nCI fails on formatting, `ruff check`, and more.\n\n## Lint\n\nYou can try it:\n\n```\nuv run ruff check .\n```\n"})
    assert "checks.run" not in values(repo)
    assert "checks.run" in missing(repo)


def test_several_commands_in_one_sentence(tmp_path):
    repo = make_repo(tmp_path / "shop", {"CLAUDE.md": "Before a commit: `uv run ruff check .`, `uv run ruff format --check .`, `uv run ty check`.\n"})
    assert values(repo)["checks.run"] == ["uv run ruff check .", "uv run ruff format --check .", "uv run ty check"]


def test_js_repo_scripts(tmp_path, monkeypatch):
    package = json.dumps({"name": "shop", "scripts": {
        "lint": "eslint .", "typecheck": "tsc --noEmit", "check": "npm run lint && npm test", "test": "vitest run",
        "format": "prettier --write ."}}, indent=2)
    repo = make_repo(tmp_path / "shop", {"package.json": package, "package-lock.json": "{}"})
    proposal = detect(repo)
    assert proposal.keys["checks.run"]["value"] == ["npm run lint", "npm run typecheck"]
    assert proposal.keys["checks.run"]["source"] == {"file": "package.json", "line": 4, "words": '"lint": "eslint .",'}
    assert missing(repo)["checks.run (test suite)"].startswith("npm test found at package.json:7")
    assert "worktree.setup" in missing(repo)
    assert_loads_clean(repo, tmp_path, monkeypatch)


def test_a_script_that_changes_files_is_no_check(tmp_path):
    repo = make_repo(tmp_path / "shop", {"package.json": '{\n "scripts": {\n  "lint": "eslint . --fix",\n  "test": "echo \\"Error: no test specified\\" && exit 1"\n }\n}\n'})
    assert "checks.run" not in values(repo)
    assert "checks.run (test suite)" not in missing(repo)


@pytest.mark.parametrize(("command", "kind"), [
    ("ruff check .", "static"), ("ruff check --fix .", None), ("ruff format .", None), ("black --check src", "static"),
    ("black .", None), ("npx eslint .", "static"), ("node --check src/a.js", None), ("node --test", "suite"),
    ("python -m pytest -q", "suite"), ("go vet ./...", "static"), ("go test ./pkg", "suite"), ("cargo clippy", "static"),
    ("make lint", "static"), ("make test", "suite"), ("make check", "suite"), ("ruff check . && pytest", "suite"),
    ("rm -rf build", None), ("ruff check . && rm -rf x", None), ("mypy {file}", None), ("eslint path/to/file", None),
    ("scripts/lint.sh", "static"), ("scripts/deploy.sh", None), ("detect-secrets scan --baseline b", None),
    ("eslint . > report.txt", None), ("eslint . || true", None), ("eslint .; true", None),
    ("eslint . $(echo src)", None), ("eslint . | true", None),
    ("docker compose up", None), ("npm run lint", None), ("ruff check 'x", None),
])
def test_classification_table(command, kind):
    got = classify(command)
    assert (got and got["kind"]) == kind


# ---------- git ----------

def test_base_of_a_master_only_remote(tmp_path, monkeypatch):
    repo = make_repo(tmp_path / "shop", {}, branch="master", remote="master")
    assert values(repo)["git.base"] == "origin/master"
    assert_loads_clean(repo, tmp_path, monkeypatch)


def test_base_follows_the_remote_head(tmp_path):
    repo = make_repo(tmp_path / "shop", {}, remote="develop")
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD")
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop")
    assert values(repo)["git.base"] == "origin/develop"


def test_main_and_master_with_no_remote_head_is_a_question(tmp_path):
    repo = make_repo(tmp_path / "shop", {})
    git(repo, "update-ref", "refs/remotes/origin/master", "HEAD")
    assert "git.base" not in values(repo)
    assert "git.base" in missing(repo)


def test_no_remote_uses_the_main_checkout_branch_also_from_a_worktree(tmp_path, monkeypatch):
    repo = make_repo(tmp_path / "shop", {}, branch="trunk", remote=None)
    git(repo, "worktree", "add", "-q", "-b", "feature", str(tmp_path / "shop-feature"))
    for checkout in (repo, tmp_path / "shop-feature"):
        assert values(checkout)["git.base"] == "trunk"
    assert "No question needed" in missing(repo)["review.pr"]
    assert '"local"' in missing(repo)["deliver.method"]
    assert_loads_clean(repo, tmp_path, monkeypatch)


# ---------- skills ----------

PR_SKILL = "---\nname: open-pr\ndescription: Open a pull request.\n---\n\nRun `gh pr create --base main`.\n"


def test_a_tracked_skill_that_is_not_linked_gets_a_note(tmp_path, monkeypatch):
    repo = make_repo(tmp_path / "shop", {"docs/agents/skills/open-pr/SKILL.md": PR_SKILL,
                                         "docs/agents/skills/prune/SKILL.md": "---\nname: prune\n---\n"})
    assert values(repo)["review.pr"] == "/open-pr"
    assert values(repo)["done.steps"] == ["/prune"]
    notes = "\n".join(detect(repo).notes)
    assert "not linked at .claude/skills/open-pr" in notes and "not linked at .claude/skills/prune" in notes
    (repo / ".claude/skills").mkdir(parents=True)
    for name in ("open-pr", "prune"):
        (repo / ".claude/skills" / name).symlink_to(repo / "docs/agents/skills" / name)
    assert "not linked" not in "\n".join(detect(repo).notes)
    assert_loads_clean(repo, tmp_path, monkeypatch)


def test_a_skill_with_another_job_or_two_pr_skills_is_a_question(tmp_path):
    other = "---\nname: refresh\ndescription: Refresh the catalog and land it as a PR.\n---\n`gh pr create`\n"
    repo = make_repo(tmp_path / "one", {".claude/skills/refresh/SKILL.md": other})
    assert "review.pr" not in values(repo)
    assert "/refresh" in missing(repo)["review.pr"]
    repo = make_repo(tmp_path / "two", {".claude/skills/open-pr/SKILL.md": PR_SKILL, ".claude/skills/draft-pr/SKILL.md": PR_SKILL})
    assert "/draft-pr, /open-pr" in missing(repo)["review.pr"]
    repo = make_repo(tmp_path / "never", {".claude/skills/open-pr/SKILL.md": "Never run `gh pr create`.\n"})
    assert "no skill" in missing(repo)["review.pr"]


def test_an_untracked_skill_is_detected_not_cited(tmp_path):
    repo = make_repo(tmp_path / "shop", {})
    (repo / ".claude/skills/open-pr").mkdir(parents=True)
    (repo / ".claude/skills/open-pr/SKILL.md").write_text(PR_SKILL)
    entry = detect(repo).keys["review.pr"]
    assert entry["value"] == "/open-pr" and entry["source"] is None and "does not track" in entry["detected"]


# ---------- deliver and monitor ----------

def commits(repo: Path, subjects: list[str]) -> None:
    for s in subjects:
        git(repo, "commit", "-q", "--allow-empty", "-m", s)
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD")


def test_squash_from_a_document(tmp_path, monkeypatch):
    repo = make_repo(tmp_path / "shop", {"CONTRIBUTING.md": "# Contributing\n\nSquash merges hide a branch from git.\n\n"
                                         "`main` accepts squash merges only.\n\nWe deliver from main and monitor the first run.\n"})
    proposal = detect(repo)
    assert proposal.keys["deliver.method"] == {
        "value": "squash", "detected": None,
        "source": {"file": "CONTRIBUTING.md", "line": 5, "words": "`main` accepts squash merges only."}}
    assert proposal.keys["deliver.doc"]["value"] == "CONTRIBUTING.md"
    assert proposal.keys["monitor.doc"]["source"]["line"] == 7
    assert_loads_clean(repo, tmp_path, monkeypatch)


def test_squash_from_history_needs_twenty_of_thirty(tmp_path, monkeypatch):
    repo = make_repo(tmp_path / "shop", {})
    commits(repo, [f"Change {n} (#{n})" for n in range(19)] + ["direct"] * 5)
    assert "19 of the last 25" in missing(repo)["deliver.method"]
    commits(repo, ["One more (#99)"])
    assert values(repo)["deliver.method"] == "squash"
    assert "20 of the last 26" in detect(repo).keys["deliver.method"]["detected"]
    assert_loads_clean(repo, tmp_path, monkeypatch)


@pytest.mark.parametrize("text", ["Never squash a merge.", "We squash every merge.\nDo not squash a merge of a release branch."])
def test_a_rule_against_squash_beats_the_history(tmp_path, text):
    repo = make_repo(tmp_path / "shop", {"CONTRIBUTING.md": text + "\n"})
    commits(repo, [f"Change {n} (#{n})" for n in range(30)])
    assert "deliver.method" in missing(repo)


def test_monitor_tools_and_success(tmp_path, monkeypatch):
    repo = make_repo(tmp_path / "shop", {
        "AGENTS.md": "The Metrics MCP and the `runs` MCP answer it. The MCP is read-only. Our MCP servers are fast.\n\n"
                     "```\nx mcp attach # Attach MCP to it\n```\n",
        "docs/agents/ship.md": "A change is delivered when the first nightly run is green. Then close it.\n"})
    assert "monitor.tools" not in values(repo)
    why = missing(repo)["monitor.tools"]
    assert "Metrics MCP (AGENTS.md:1), runs MCP (AGENTS.md:1)" in why and "No question needed" not in why
    assert values(repo)["monitor.success"] == "change is delivered when the first nightly run is green"
    assert_loads_clean(repo, tmp_path, monkeypatch)


def test_monitor_tools_come_from_the_delivery_document_only(tmp_path, monkeypatch):
    repo = make_repo(tmp_path / "shop", {
        "AGENTS.md": "Tickets go through the Tracker MCP.\n",
        "CONTRIBUTING.md": "We deliver from main. After the deploy, read the first run with the Runs MCP.\n"})
    assert values(repo)["monitor.tools"] == ["Runs MCP"]
    assert "monitor.tools" not in missing(repo)
    assert_loads_clean(repo, tmp_path, monkeypatch)


# ---------- the whole output ----------

def test_nothing_detectable_is_valid_toml_with_no_value(tmp_path, monkeypatch):
    repo = make_repo(tmp_path / "shop", {"a.txt": "x"}, remote=None)
    git(repo, "checkout", "-q", "--detach")
    text = to_toml(detect(repo))
    assert values(repo) == {}
    assert [line for line in text.splitlines() if line and not line.startswith(("#", "["))] == []
    for key in ("git.base", "checks.run", "review.pr", "deliver.method", "monitor.success", "done.steps"):
        assert f"# not detected: {key} — " in text
    assert_loads_clean(repo, tmp_path, monkeypatch)


def test_same_input_same_bytes_and_no_write(tmp_path):
    repo = make_repo(tmp_path / "shop", {"AGENTS.md": PYTHON_RULES, "docs/agents/skills/open-pr/SKILL.md": PR_SKILL})
    before = sorted((str(p), p.stat().st_mtime_ns) for p in repo.rglob("*"))
    for start in (repo, repo / "docs"):
        assert to_toml(detect(start)) == to_toml(detect(start))
        assert to_json(detect(start)) == to_json(detect(start))
    # The selection changes check evidence only.
    def policies(d):
        return {k: v for k, v in detect(d).keys.items() if not k.startswith("checks.")}
    assert policies(repo) == policies(repo / "docs")
    assert sorted((str(p), p.stat().st_mtime_ns) for p in repo.rglob("*")) == before


def test_a_link_out_of_the_checkout_is_not_read_and_a_git_hook_does_not_run(tmp_path):
    (tmp_path / "private.md").write_text("You must run `ruff check .` before a commit.\n")
    repo = make_repo(tmp_path / "shop", {"README.md": "x\n"})
    (repo / "AGENTS.md").symlink_to(tmp_path / "private.md")
    git(repo, "add", "-A")
    hook = tmp_path / "hook.sh"
    hook.write_text(f"#!/bin/sh\ntouch {tmp_path}/ran\n")
    hook.chmod(0o755)
    git(repo, "config", "core.fsmonitor", str(hook))
    (tmp_path / "ran").unlink(missing_ok=True)
    assert "checks.run" not in values(repo)
    assert not (tmp_path / "ran").exists()


def test_quotes_control_characters_and_long_lines_stay_checkable(tmp_path, monkeypatch):
    long = "You must run `ruff check \"a b\"` before a commit " + "and read on " * 60
    repo = make_repo(tmp_path / "shop", {"AGENTS.md": f"{long}\n", "CLAUDE.md": "You must run `mypy \x07 .` before a commit.\n"})
    assert values(repo)["checks.run"] == ['ruff check "a b"']
    assert len(detect(repo).keys["checks.run"]["source"]["words"]) <= 160
    assert_loads_clean(repo, tmp_path, monkeypatch)


def test_cli(tmp_path, capsys):
    repo = make_repo(tmp_path / "shop", {})
    assert main(["--json", str(repo)]) == 0
    assert set(json.loads(capsys.readouterr().out)) == {"keys", "not_detected", "notes"}
    with pytest.raises(DetectError):
        detect(tmp_path)
    assert main([str(tmp_path)]) == 1
    assert "no git working tree" in capsys.readouterr().err


def test_a_decided_comment_is_accepted_by_the_loader(tmp_path, monkeypatch):
    repo = make_repo(tmp_path / "shop", {})
    profile = tmp_path / "p.toml"
    profile.write_text('[review]\n# decided: 2026-12-29 by the user in setup\npr = "/open-pr"\n')
    monkeypatch.setenv("DELIVERY_CONFIG", str(profile))
    assert load(repo).review.pr == "/open-pr"
    assert source_warnings(profile, repo) == []

@pytest.mark.parametrize("scripts", [
    {"lint": "eslint . && npm run build"},
    {"lint": "eslint .", "prelint": "npm run build"},
    {"lint": "eslint .", "postlint": "npm run build"},
    {"lint": "npm run lint"},
    {"typecheck": "tsc"},
])
def test_script_name_alone_does_not_make_a_check(scripts):
    assert classify("npm run " + next(iter(scripts)), scripts) is None


def test_forwarded_fix_flag_is_not_a_check():
    assert classify("npm run lint -- --fix", {"lint": "eslint ."}) is None


def test_documented_ruff_candidate_and_generic_contributing(tmp_path):
    repo = make_repo(tmp_path / "repo", {
        "AGENTS.md": "### Linting\n- `uv run --group dev ruff check sqlparse/` or `make lint`\n",
        ".github/workflows/test.yml": "  run: uv run --group dev ruff check sqlparse/\n  run: ruff check . && touch marker\n",
        "CONTRIBUTING.md": "Thanks! See our discussions about the next release.",
    })
    proposal = detect(repo)
    assert "deliver.doc" not in proposal.keys
    assert "checks.run" not in proposal.keys
    notes = "\n".join(proposal.notes)
    assert "uv run --group dev ruff check sqlparse/" in notes
    assert "AGENTS.md:2" in notes and ".github/workflows/test.yml:1" in notes
    assert "candidate" in notes and "touch marker" not in notes
    assert not (repo / "marker").exists()


def test_scope_and_ci_context(tmp_path):
    root = make_repo(tmp_path / "mono", {
        "AGENTS.md": "Before committing, run `make lint`.\n- `uv run --project scripts pytest scripts/tests/`\n",
        "scripts/tests/test_x.py": "",
        "pyproject.toml": "[tool.ruff]\n",
        "py/pyproject.toml": '[tool.ruff]\nextend = "../pyproject.toml"\n',
        "py/AGENTS.md": "You must run `ruff check src`.\n",
        "py/tests/test_ok.py": "",
        "go/go.mod": "module example\n",
        ".github/workflows/test.yml": """jobs:
  verify:
    if: github.event_name == 'push'
    steps:
      - run: make check
      - run: go vet ./...
        working-directory: ./go
        if: runner.os == 'Linux'
        env:
          GOARCH: "386"
      - name: shared consumer
        working-directory: go
        run: ruff check ../py
      - run: ruff check . && touch marker
""",
    })
    all_checks = to_json(detect(root))
    assert "go vet ./..." in all_checks and "GOARCH=386" in all_checks and "runner.os" in all_checks
    py = detect(root / "py")
    text = to_json(py)
    assert "go vet" not in text and "scripts/tests" not in text and "touch marker" not in text
    assert "make check" in text and "ruff check ../py" in text and "github.event_name" in text
    assert "py/AGENTS.md" in text and "py/pyproject.toml" in text and "pytest tests" in text
    assert "ruff check src" in text and "cwd=py" in text
    assert "checks.run" not in py.keys
    assert "go vet" in to_json(detect(root / "go"))
    assert not (root / "marker").exists()


def test_job_defaults_and_package_rules(tmp_path):
    root = make_repo(tmp_path / "mono", {
        "client/package.json": '{"scripts":{"lint":"eslint ."}}',
        "client/src/index.js": "",
        "go/go.mod": "",
        ".github/workflows/check.yml": """jobs:
  checks:
    defaults:
      run:
        working-directory: client
    steps:
      - run: npm run lint
      - run: go vet ./...
        working-directory: go
      - run: make check
        working-directory: ../outside
""",
    })
    choice = detect(root / "client/src")
    notes = "\n".join(choice.notes)
    assert "client/package.json" in notes and "check.yml:7, cwd=client" in notes
    assert "go vet" not in notes and "outside" not in notes
    assert "checks.run" not in choice.keys
    assert "npm run lint" not in to_json(detect(root / "go"))


def test_preview_preserves_explicit_consumer_and_excludes_sibling_only_trigger(tmp_path):
    root = make_repo(tmp_path / "paths", {
        "schema/pyproject.toml": "[tool.ruff]\n",
        "client/go.mod": "module example\n",
        ".github/workflows/consumer.yml": """on:
  pull_request:
    paths:
      - 'schema/**'
jobs:
  verify:
    steps:
      - run: go test ./...
        working-directory: client
""",
        ".github/workflows/other.yml": """on:
  push:
    paths: [client/**]
jobs:
  verify:
    steps:
      - run: make lint
""",
    })
    preview = setup_preview(root / "schema")
    assert [(c["kind"], c["command"], c["cwd"]) for c in preview["checks"]] == [
        ("layout", "ruff check .", "schema"),
        ("CI", "go test ./...", "client"),
    ]
    layout, consumer = preview["checks"]
    assert layout["source"] == "schema/pyproject.toml:1"
    assert consumer["source"] == ".github/workflows/consumer.yml:8"
    assert "schema/**" in consumer["trigger"]
    assert "make lint" not in to_json(detect(root / "schema"))
    assert not any(c["command"] == "go test ./..." for c in setup_preview(root / "client")["checks"])
    assert "checks.run" not in detect(root / "schema").keys


def test_literal_ci_directory_and_preview_only_script_evidence(tmp_path):
    root = make_repo(tmp_path / "r", {
        "packages/ui/package.json": json.dumps({"scripts": {
            "test-types": "tsc", "format:check": "oxfmt --check .", "test": "vitest run",
            "lint": "oxlint --fix", "check": "tsc && touch marker",
        }}),
        "packages/ui/CONTRIBUTING.md": "Run `npm\nrun test-types` before submitting pull requests.",
        ".github/workflows/client.yml": """on: pull_request
jobs:
  unit:
    defaults:
      run:
        working-directory: packages
    steps:
      - run: cd ./ui && npm test
      - run: cd ../untracked && npm test
      - run: cd ui && npm run test-types
      - run: cd ui && cd absent && npm test
""",
    })
    checks = setup_preview(root / "packages/ui")["checks"]
    assert [(c["command"], c["cwd"]) for c in checks if c["kind"] == "CI"] == [
        ("npm test", "packages/ui"), ("npm run test-types", "packages/ui")]
    assert any(c["source"].endswith("CONTRIBUTING.md:1-2") and c["command"] == "npm run test-types" for c in checks)
    assert any(c["command"] == "npm run format:check" for c in checks)
    assert not any(c["command"] in ("npm run lint", "npm run check") for c in checks)
    assert "checks.run" not in values(root)


def test_dev_group_preview_only_validates_literal_tracked_targets(tmp_path):
    root = make_repo(tmp_path / "r", {
        "tests/test_a.py": "",
        "package.json": json.dumps({"scripts": {"format:check": "oxfmt --write ."}}),
        ".github/workflows/simple.yml": """on: pull_request
jobs:
  verify:
    steps:
      - run: uv run --group dev pytest tests/
      - run: uv run --group dev --python 3.11 pytest tests/
      - run: uv run --group dev --python PRIVATE pytest tests/
      - run: uv run --group dev pytest tests/ --PRIVATE
      - run: uv run --group dev ruff check missing/
      - run: uv run --group PRIVATE pytest tests/
      - run: pytest --name PRIVATE
        if: inputs.PRIVATE
""",
    })
    checks = setup_preview(root)["checks"]
    assert [c["command"] for c in checks if c["command"]] == [
        "uv run --group dev pytest tests/", "uv run --group dev --python 3.11 pytest tests/"]
    assert all(c.get("verifiedTarget") for c in checks if c["command"])
    assert "PRIVATE" not in json.dumps(checks)
    git(root, "rm", "--cached", "-q", "tests/test_a.py")
    assert not any(c["command"] for c in setup_preview(root)["checks"])


def test_mixed_suites_and_workspace_sources_do_not_publish_recipes(tmp_path):
    root = make_repo(tmp_path / "pkg", {
        "ad/tests/unit/test_local.py": "", "ad/tests/functional/test_db.py": "",
        "ad/hatch.toml": '[envs.default.scripts]\nunit-tests="python -m pytest {args:tests/unit}"\n'
                         'integration-tests="python -m pytest {args:tests/functional}"',
        "AGENTS.md": "hatch run unit-tests\nhatch run integration-tests\n",
        "pnpm-workspace.yaml": "packages:\n  - libs/*\n",
        "mise.toml": '[tools]\npnpm="latest"\n[tasks.types]\nrun="PRIVATE"\n',
        "libs/ui/mise.toml": '[tasks."test/unit"]\nrun="PRIVATE"\n[tasks."test/browser"]\nrun="PRIVATE"\n'
                             '[tasks."test/tz"]\nrun="PRIVATE"\n',
        "libs/ui/package.json": '{"scripts":{"test":"vitest run"}}',
        "Makefile": "all: fmt test\nfmt:\n\t@echo PRIVATE\ntest: install_deps\ninstall_deps:\n\tgo get PRIVATE\n",
        "CONTRIBUTING.md": "Developer Certificate of Origin\n",
        ".github/workflows/test.yml": "on: [push, pull_request]\njobs:\n  secret:\n    if: PRIVATE\n"
                                      "    steps:\n      - run: touch PRIVATE\n",
    })
    base = setup_preview(root)
    assert "ad/hatch.toml" in base["manifests"]
    ad = setup_preview(root / "ad")
    assert all(c["command"] != "pytest tests" for c in ad["checks"])
    assert any(h["source"] == "AGENTS.md:1" and h["cwd"] == "ad" for h in ad["hints"])
    assert any("Integration" in h["label"] and h["source"] == "ad/hatch.toml:3" for h in ad["hints"])
    ui = setup_preview(root / "libs/ui")
    assert "pnpm test" in [c["command"] for c in ui["checks"]]
    assert any(h["cwd"] == "." and "types" in h["label"] for h in ui["hints"])
    for part in ["unit", "browser", "tz"]:
        assert any(h["cwd"] == "libs/ui" and "test/" + part in h["label"] for h in ui["hints"])
    for label in ["DCO", "make all", "make fmt", "go get", "CI job"]:
        assert any(label in h["label"] for h in base["hints"])
    assert "PRIVATE" not in json.dumps([ui, ad, base])
    assert not (root / "PRIVATE").exists()
    (root / "libs/ui/package.json").write_text('{"packageManager":"yarn@3","scripts":{"test":"vitest run"}}')
    assert "yarn test" in [c["command"] for c in setup_preview(root / "libs/ui")["checks"]]
