"""Propose a repo profile from what the repository itself states. Read-only, offline, deterministic.

    python3 detect.py [--json] [dir]      # Python 3.11 or newer; `npm run profile:detect -- <dir>` picks one

It reads tracked files and git refs of one checkout. It runs no command it finds there and it follows no link out of the
checkout. A key gets a value only when one line of a file or one git fact settles it; every other key becomes a
`# not detected:` line that says what the default then does. The rules are in docs/profiles.md, "The detector".
"""

from __future__ import annotations

import argparse
import json
import os
import posixpath
import re
import shlex
import subprocess
import sys
from pathlib import Path, PurePosixPath

sys.path.insert(0, str(Path(__file__).resolve().parent))
from check_scope import ci_path_scope, ci_runs, ci_trigger, package_evidence, preview_run, related, tracked_dir, setup_sources, workspace_manager  # noqa: E402
from delivery_config import CONFIG_RELPATH, DEFAULT_MONITOR_SUCCESS, _squash  # noqa: E402

SECTIONS = ("git", "worktree", "checks", "review", "deliver", "monitor", "done")
NO_QUESTION = "No question needed."
MAX_BYTES = 1_000_000
QUOTE_CHARS = 160
CONTROL = re.compile(r"[\x00-\x08\x0a-\x1f\x7f]")
# Paths that show an example of a rule, not a rule of this repo.
SAMPLE_DIRS = {"test", "tests", "fixtures", "examples", "example", "node_modules", "vendor", "third_party", "templates"}
DELIVER_DOCS = ("docs/agents/delivery-lifecycle.md", "CONTRIBUTING.md", "RELEASING.md")


class DetectError(Exception):
    """The folder is no git working tree."""


# ---------- the repository ----------

class Repo:
    def __init__(self, start: str | Path):
        self.root = Path(start).resolve()
        top = self.git("rev-parse", "--show-toplevel")
        if not top:
            raise DetectError("this folder has no git working tree")
        self.start = self.root
        self.root = Path(top).resolve()
        if not self.start.is_relative_to(self.root):
            raise DetectError("the selection is outside the working tree")
        self.scope = self.start.relative_to(self.root).as_posix()
        if not self.scope.isprintable():
            raise DetectError("unsupported control character in selection")
        listed = self.git("ls-files", "-z")
        self.tracked = sorted({f for f in listed.split("\0") if f})
        self._lines: dict[str, list[str]] = {}

    def git(self, *args: str) -> str:
        """stdout, or "" when git fails. No hook, monitor or signature program of the repo's git config runs."""
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        env.update(GIT_OPTIONAL_LOCKS="0", GIT_NO_LAZY_FETCH="1", LC_ALL="C")
        r = subprocess.run(["git", "-c", "core.fsmonitor=false", "-C", str(self.root), *args], env=env,
                           capture_output=True, check=False)
        return r.stdout.decode("utf-8", "surrogateescape").strip() if r.returncode == 0 else ""

    def lines(self, rel: str) -> list[str]:
        """The lines of a file, [] when it is gone, not text, too big or a link that leaves the checkout."""
        if rel not in self._lines:
            self._lines[rel] = self._read(rel)
        return self._lines[rel]

    def _read(self, rel: str) -> list[str]:
        try:
            path = (self.root / rel).resolve()
            if not path.is_relative_to(self.root) or not path.is_file() or path.stat().st_size > MAX_BYTES:
                return []
            return path.read_text(encoding="utf-8").splitlines()
        except (OSError, UnicodeDecodeError, RuntimeError):
            return []

    def main_checkout(self) -> Path:
        """A linked worktree gets its links from the main checkout."""
        first = self.git("worktree", "list", "--porcelain").split("\n")[0]
        return Path(first.removeprefix("worktree ")) if first.startswith("worktree ") else self.root


def source(repo: Repo, rel: str, number: int, around: str | None = None) -> dict | None:
    """The citation of one line, short enough to read, or None when the loader could not check it."""
    line = _squash(repo.lines(rel)[number - 1])
    words = line
    if len(line) > QUOTE_CHARS:
        around = _squash(around or "")
        at = max(line.find(around), 0)
        start = line.rfind(" ", 0, max(at - 30, 0)) + 1
        end = max(start + QUOTE_CHARS, at + len(around))
        if end < len(line):
            cut = line.rfind(" ", at + len(around), end)
            end = cut if cut > 0 else line.find(" ", at + len(around))
            end = len(line) if end < 0 else end
        words = line[start:end].strip()
    if not words or CONTROL.search(words) or re.search(r"\s", rel):
        return None
    return {"file": rel, "line": number, "words": words}


# ---------- documents ----------

def is_sample(rel: str) -> bool:
    return any(part.lower() in SAMPLE_DIRS for part in PurePosixPath(rel).parts[:-1])


def doc_files(repo: Repo) -> list[str]:
    """The documents that hold rules, most binding first. A link to another one of them is read once."""
    groups = [r"AGENTS\.md", r"(\.claude/)?CLAUDE\.md", r"(\.github/|docs/)?CONTRIBUTING[^/]*", r"README[^/]*",
              r"docs/agents/.*\.md"]
    out, seen = [], set()
    for group in groups:
        for rel in repo.tracked:
            if not re.fullmatch(group, rel, re.I) or re.search(r"\s", rel) or is_sample(rel):
                continue
            real = os.path.realpath(repo.root / rel)
            if real not in seen and repo.lines(rel):
                seen.add(real)
                out.append(rel)
    return out


# A skill is a procedure for one step, not a rule of the repo.
def rule_docs(repo: Repo) -> list[str]:
    return [rel for rel in doc_files(repo) if "/skills/" not in f"/{rel}"]


MUST = re.compile(r"\b(must|required?|requires|mandatory|always|have to|has to|needs? to|make sure|ensure|before|CI (fails|runs|checks))\b", re.I)
ABOUT = re.compile(r"\b(lint\w*|checks?|CI|tests?|format\w*|type\w*|push\w*|commit\w*|merg\w*|pull requests?|PRs?)\b", re.I)
SHELL_FENCE = {"", "sh", "bash", "shell", "zsh", "console", "shell-session"}


def states_requirement(text: str) -> bool:
    return any(MUST.search(s) and ABOUT.search(s) for s in re.split(r"(?<=[.!?:;])\s+|\n", text))


def prose(repo: Repo, rel: str) -> list[tuple[int, str]]:
    """(number, line) of the lines outside code blocks."""
    out, fence = [], None
    for number, line in enumerate(repo.lines(rel), 1):
        mark = re.match(r"\s*(`{3,}|~{3,})", line)
        if fence is None and mark:
            fence = mark[1]
        elif fence is None:
            out.append((number, line))
        elif mark and mark[1].startswith(fence):
            fence = None
    return out


def commands_in(repo: Repo, rel: str, *, preview=False) -> list[dict]:
    """Commands of one document: lines of a shell block, and inline code that the sentence, list item or table row
    presents as something to run (a tool that prose only mentions is no command)."""
    found, section, sections = [], [], []
    fence = None
    lines = repo.lines(rel)
    for number, line in enumerate(lines, 1):
        mark = re.match(r"\s*(`{3,}|~{3,})\s*([\w-]*)", line)
        if fence is None and mark:
            fence = (mark[1], mark[2].lower())
            continue
        if fence is not None:
            if mark and mark[1].startswith(fence[0]) and not mark[2]:
                fence = None
            elif fence[1] in SHELL_FENCE:
                text = re.sub(r"^\s*[$>%]\s+", "", line).strip()
                if text and not text.startswith("#") and not text.endswith("\\"):
                    found.append({"cmd": re.sub(r"\s+#\s.*$", "", text), "line": number, "raw": text, "local": False,
                                  "section": len(sections)})
            continue
        if re.match(r"#{1,6}\s", line):
            sections.append("\n".join(section))
            section = []
        section.append(line)
        # One soft wrap inside an inline package command. Keep physical source lines.
        if (preview and number < len(lines) and line.count("`") % 2
                and re.search(r"`(?:npm|pnpm|yarn|bun)(?: run)?\s*$", line)
                and re.match(r"^\s*(?:run )?[\w:-]+`", lines[number])):
            line = line.rstrip() + " " + lines[number].lstrip()
        for m in re.finditer(r"`([^`]+)`", line):
            before, after = re.sub(r"`[^`]*`", "``", line[:m.start()]), line[m.end():]
            shown = (re.match(r"\s*\|", line) or re.fullmatch(r"\s*([-*+]|\d+[.)])\s+", before)
                     or re.search(r"\b(run|runs|execute|pass|passes|use|with|before)\b|\blocally\b", before, re.I)
                     or re.match(r"\s+(must |should )?pass", after))
            refused = re.search(r"\b(do not|don't|never|no longer|instead of|optional\w*)\b[^.]*$", before, re.I)
            if shown and not refused and " " in m[1].strip():
                end = number + int(m.end() > len(lines[number - 1]))
                found.append({"end": end, "cmd": m[1].replace("\\|", "|").strip(), "line": number, "raw": m[0],
                              "local": bool(re.search(r"\blocally:?\s*$", before, re.I)), "section": len(sections)})
    sections.append("\n".join(section))
    for c in found:
        c.update(file=rel, required=states_requirement(sections[c["section"]]))
    return found


# ---------- classification of a command ----------

def _has(*flags):
    return lambda a: any(x.split("=")[0] in flags for x in a)


def _sub(*names):
    return lambda a: bool(a) and a[0] in names


WRITES = _has("--fix", "--fix-only", "--write", "-w", "--apply", "-i", "--in-place", "--autocorrect", "-a", "-A", "--update")
ANY = lambda a: True  # noqa: E731
# The explicit table: tool -> what its arguments must be. A static check reads files and changes none.
STATIC = {
    **dict.fromkeys(("flake8", "pylint", "pyright", "basedpyright", "mypy", "vulture", "bandit", "yamllint", "shellcheck",
                     "hadolint", "actionlint", "markdownlint", "markdownlint-cli2", "codespell", "typos", "lint-imports",
                     "eslint", "stylelint", "oxlint", "standard", "knip", "staticcheck", "rubocop", "tflint",
                     "detect-secrets-hook"), ANY),
    "ruff": lambda a: _sub("check")(a) or (_sub("format")(a) and _has("--check", "--diff")(a)),
    "ty": _sub("check"),
    "black": _has("--check", "--diff"),
    "isort": _has("--check", "--check-only", "-c", "--diff"),
    "sqlfluff": _sub("lint"),
    "biome": _sub("check", "lint", "ci"),
    "prettier": _has("--check", "-c", "-l", "--list-different"),
    "tsc": _has("--noEmit"),
    "node": lambda a: _has("--check", "-c")(a) and len(a) > 1,
    "go": _sub("vet"),
    "gofmt": _has("-l", "-d"),
    "golangci-lint": _sub("run"),
    "cargo": lambda a: _sub("clippy", "check")(a) or (_sub("fmt")(a) and _has("--check")(a)),
    "gitleaks": _sub("detect", "protect", "git", "dir"),
    "terraform": lambda a: _sub("fmt")(a) and _has("-check")(a),
    "make": _sub("lint", "typecheck", "type-check", "format-check", "fmt-check", "check-format"),
}
SUITE = {
    **dict.fromkeys(("pytest", "py.test", "tox", "nox", "unittest", "jest", "vitest", "mocha", "ava", "rspec", "phpunit",
                     "ctest", "cypress"), ANY),
    **dict.fromkeys(("go", "deno", "bun", "dotnet", "swift", "mix", "bazel", "playwright", "rake"), _sub("test")),
    "node": _has("--test"),
    "cargo": _sub("test", "nextest"),
    "make": _sub("test", "tests", "check"),
    **dict.fromkeys(("mvn", "gradle", "./gradlew"), lambda a: bool({"test", "check", "verify"} & set(a))),
}
# Steps that only feed a check.
HELPERS = {"cd": ANY, "echo": ANY, "true": ANY, "xargs": lambda a: False, "git": _sub("ls-files", "diff", "merge-base")}
PLACEHOLDER = re.compile(r"<[^<>]*[A-Za-z][^<>]*>|\{[\w-]+\}|(?<!/)\.\.\.|…|\bpath/to\b|\$\{?[A-Za-z_]|\bYOUR_|\[[A-Za-z][\w -]*\]")
ONE_FILE = re.compile(r"\.(py|js|mjs|cjs|ts|tsx|jsx|sql|go|rs|rb|sh|java|kt|css|md)$", re.I)
CHECK_WORDS = {"lint", "linter", "linters", "check", "checks", "typecheck", "secret", "secrets", "unused"}
VALUE_FLAGS = {"--with", "--group", "--extra", "--python", "-p", "--package", "--project", "--directory", "--env-file"}
PACKAGE_MANAGERS = ("npm", "pnpm", "yarn", "bun")


def _unwrap(tokens: list[str]) -> tuple[str, list[str], bool]:
    """(tool, arguments, a project runner starts it). `uv run -m a.b x` -> ("-m a.b", ["x"], True)."""
    runner = False
    t = list(tokens)
    while t:
        if re.fullmatch(r"[A-Za-z_]\w*=.*", t[0]):
            t = t[1:]
        elif (t[0] in ("uv", "poetry", "pdm", "hatch", "pipenv", "rye") and t[1:2] == ["run"]) or (
                t[0] in ("pnpm", "yarn", "npm") and t[1:2] == ["exec"]):
            t, runner = t[2:], True
            while t and t[0].startswith("-") and t[0] != "-m":
                t = t[2:] if t[0] in VALUE_FLAGS else t[1:]
        elif t[0] in ("npx", "bunx", "uvx"):
            t, runner = t[1:], True
            while t and t[0].startswith("-"):
                t = t[1:]
        elif re.fullmatch(r"python[\d.]*", t[0]) and t[1:2] == ["-m"]:
            t = t[1:]
        elif t[0] == "-m" and len(t) > 1:
            module = t[1]
            return (module if "." not in module else f"-m {module}"), t[2:], runner
        elif re.fullmatch(r"python[\d.]*|sh|bash", t[0]) and len(t) > 1 and not t[1].startswith("-"):
            t = t[1:]
        else:
            return t[0], t[1:], runner
    return "", [], runner


def classify(command: str, scripts: dict[str, str] | None = None, depth: int = 0) -> dict | None:
    """{"kind": "static" | "suite", "key": what it runs, "runner": bool}, or None for a command that is neither."""
    if not command or CONTROL.search(command) or PLACEHOLDER.search(command):
        return None
    kinds, keys, runner = [], [], False
    # Only && propagates each failure. Leave shell expansion and redirection to manual review.
    for part in command.split("&&"):
        if any(c in part for c in "&;|<>`$()"):
            return None
        try:
            tokens = shlex.split(part)
        except ValueError:
            return None
        tool, args, by_runner = _unwrap(tokens)
        runner = runner or by_runner
        one = _package_script(tool, args, scripts or {}, depth) if tool in PACKAGE_MANAGERS else _tool(tool, args)
        if one is None:
            return None
        if one[0] != "helper":
            kinds.append(one[0])
            keys.append(one[1])
    if not kinds:
        return None
    return {"kind": "suite" if "suite" in kinds else "static", "key": " + ".join(keys), "runner": runner}


def _tool(tool: str, args: list[str]) -> tuple[str, str] | None:
    name = tool if tool.startswith(("-m ", "./")) else tool.rsplit("/", 1)[-1]
    if tool in HELPERS:
        return ("helper", tool) if HELPERS[tool](args) else None
    if name in SUITE and SUITE[name](args):
        return "suite", name
    if WRITES(args):
        return None
    if name in STATIC:
        ok = STATIC[name](args) and not any(ONE_FILE.search(a) for a in args)
        return ("static", f"{name} {args[0]}" if args and STATIC[name] is not ANY else name) if ok else None
    # A module or script of the project whose own name says it is a check: `-m tools.unused`, `scripts/lint.sh`.
    last = re.split(r"[./]", re.sub(r"\.(py|sh|js|mjs)$", "", tool.removeprefix("-m ")))[-1]
    if (tool.startswith("-m ") or "/" in tool) and CHECK_WORDS & set(re.split(r"[_-]", last.lower())):
        return "static", tool
    return None


def _package_script(tool: str, args: list[str], scripts: dict[str, str], depth: int) -> tuple[str, str] | None:
    if WRITES(args):
        return None
    name = args[1] if args[:1] == ["run"] and len(args) > 1 else args[0] if args else ""
    if name in ("t", "tst"):
        name = "test"
    body = scripts.get(name)
    if body is None or depth > 5:
        return ("suite", "test") if name == "test" and "no test specified" not in (body or "") else None
    if any(scripts.get(hook + name) for hook in ("pre", "post")):
        return None
    inner = classify(body, scripts, depth + 1)
    if inner:
        return inner["kind"], inner["key"]
    if "no test specified" in body or WRITES(body.split()):
        return None
    if name == "test":
        return "suite", "test"
    return None


# ---------- the keys ----------

class Proposal:
    def __init__(self):
        self.keys: dict[str, dict] = {}
        self.missing: list[dict] = []
        self.notes: list[str] = []

    def put(self, key, value, src=None, detected=None):
        self.keys[key] = {"value": value, "source": src, "detected": None if src else detected}

    def put_list(self, key, items):
        """items: [(value, source or None, detected or None)]"""
        first = items[0]
        self.put(key, [i[0] for i in items], first[1], first[2])
        self.keys[key]["items"] = [{"value": v, "source": s, "detected": None if s else d} for v, s, d in items]

    def miss(self, key, why):
        self.missing.append({"key": key, "why": why})


def detect_git(repo: Repo, out: Proposal) -> str | None:
    """git.base; returns the base to read history from."""
    out.notes.append("git.branch_prefix is left out: the default \"initials\" gives each user their own prefix.")
    remotes = repo.git("remote").split()
    if not remotes:
        first = repo.git("worktree", "list", "--porcelain").split("\n\n")[0]
        branch = re.search(r"^branch refs/heads/(\S+)$", first, re.M)
        if branch and repo.git("rev-parse", "--verify", "--quiet", f"refs/heads/{branch[1]}"):
            out.put("git.base", branch[1], detected="no remote; the branch the main checkout is on")
            return branch[1]
        out.miss("git.base", "no remote, and the main checkout is on no branch with a commit. The default origin/main "
                             "does not exist here, so a new worktree is refused.")
        return None
    remote = "origin" if "origin" in remotes else remotes[0] if len(remotes) == 1 else None
    if remote:
        exists = lambda ref: bool(repo.git("rev-parse", "--verify", "--quiet", f"refs/remotes/{ref}"))  # noqa: E731
        head = repo.git("symbolic-ref", "--quiet", "--short", f"refs/remotes/{remote}/HEAD")
        if head and exists(head):
            out.put("git.base", head, detected=f"{remote}/HEAD points to it")
            return head
        both = [b for b in (f"{remote}/main", f"{remote}/master") if exists(b)]
        if len(both) == 1:
            out.put("git.base", both[0], detected=f"{remote}/HEAD is not set; of {remote}/main and {remote}/master only this one exists")
            return both[0]
        why = "both main and master exist on the remote and its HEAD is not set" if both else "no main or master branch of the remote is fetched"
    else:
        why = "several remotes and none is named origin"
    out.miss("git.base", f"{why}. The default origin/main is used, and a new worktree is refused when it does not exist.")
    return None


def detect_worktree(repo: Repo, out: Proposal) -> None:
    """Mirrors `defaultLinks` and `defaultSetup` in src/worktree.mjs."""
    main = repo.main_checkout()
    has = lambda rel: (main / rel).exists()  # noqa: E731
    ignored = lambda rel: bool(repo.git("-C", str(main), "check-ignore", rel))  # noqa: E731
    links = [rel for rel in (".claude", ".envrc", ".python-version") if has(rel) and ignored(rel)]
    setup = []
    if ".envrc" in links or (has(".envrc") and not ignored(".envrc")):
        setup.append("`direnv allow` (if direnv is installed)")
    if has("uv.lock"):
        setup.append("`uv sync --all-extras` (if uv is installed)")
    out.notes.append(f"[worktree] defaults for this checkout: link {', '.join(links) or 'nothing'}; run {', '.join(setup) or 'nothing'}.")
    locks = [f for f in ("package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock") if f in repo.tracked]
    if locks:
        out.miss("worktree.setup", f"{locks[0]} exists, but the default installs no JavaScript packages, so a check that "
                                   "needs them fails in a new worktree until something installs them.")


def package_scripts(repo: Repo, prefix: str = "") -> tuple[str, dict[str, str], dict[str, int]]:
    """(package manager, scripts, line of each script) of the selected package.json."""
    manager = next((m for m, f in (("pnpm", "pnpm-lock.yaml"), ("yarn", "yarn.lock"), ("bun", "bun.lock")) if prefix + f in repo.tracked), "npm")
    if prefix + "package.json" not in repo.tracked:
        return manager, {}, {}
    lines = repo.lines(prefix + "package.json")
    try:
        raw = json.loads("\n".join(lines)).get("scripts")
        scripts = {k: v for k, v in raw.items() if isinstance(v, str)}
    except (ValueError, AttributeError):
        return manager, {}, {}
    start = next((i for i, text in enumerate(lines) if '"scripts"' in text), 0)
    where = {}
    for name in scripts:
        where[name] = next((i + 1 for i in range(start, len(lines)) if re.search(rf"{re.escape(json.dumps(name))}\s*:", lines[i])), 0)
    return manager, scripts, where


def check_kind(command, scripts, preview):
    kind = classify(command, scripts)
    if kind or preview is None:
        return kind
    # Script evidence only. In particular tsc without --noEmit can write files.
    match = re.fullmatch(r"(?:npm|pnpm|yarn|bun) run (lint|typecheck|test-types|format:check)", command)
    if not match or any(scripts.get(h + match[1]) for h in ("pre", "post")):
        return None
    body = scripts.get(match[1], "")
    for part in body.split("&&"):
        part = part.strip()
        if not (re.fullmatch(r"tsc(?: (?:--?p|--project) [\w.-]+\.json)?|oxfmt --check \.", part)
                or (re.fullmatch(r"oxlint(?: --[\w-]+(?:=[\w-]+)?)*(?: \.)?", part) and classify(part))):
            return None
    return {"kind": "script", "key": match[1], "runner": False}


def setup_preview(start):
    """Use only the check pass of the detector, without proposing any profile changes."""
    repo, out = Repo(start), Proposal()
    result = {"scope": repo.scope, "head": repo.git("rev-parse", "--verify", "--quiet", "HEAD"),
              "remote": bool(repo.git("remote")), "manifests": [], "rules": [], "checks": []}
    detect_checks(repo, out, result)
    setup_sources(repo, result)
    for check in result["checks"]:
        command = check["command"]
        target = re.fullmatch(r"uv run --group dev (?:ruff check ([\w.-]+(?:/[\w.-]+)*)"
                              r"|(?:--python [0-9]{1,2}(?:\.[0-9]{1,2}){0,2} )?pytest (tests))/", command)
        if target and tracked_dir(repo, str(PurePosixPath(check["cwd"]) / (target[1] or target[2]))):
            check["verifiedTarget"] = True
        else:
            # The internal JSON is also inspectable. Do not copy unknown shell arguments to it.
            relative = posixpath.relpath(repo.scope, check["cwd"])
            scoped_test = relative != "." and command == f"pytest {relative}/tests"
            if not scoped_test and not re.fullmatch(
                r"(?:npm|pnpm|yarn|bun) (?:test|run (?:lint|check|typecheck|test|test-types|format:check))"
                r"|make (?:check|lint|test)|go (?:test|vet) \./\.\.\.|node --test"
                r"|(?:uv run )?(?:ruff check|pytest)(?: \.| src| tests)?", command
            ):
                check["command"] = ""
    return result


def detect_checks(repo: Repo, out: Proposal, preview=None) -> None:
    scoped = repo.scope != "."
    found = []
    if scoped:
        out.notes.append(f"Check scope: {repo.scope} relative to the Git root. Git and delivery policies remain repository-wide. "
                         "Candidates do not replace configured checks.")
    if scoped or preview is not None:
        package_evidence(repo, out, preview)
    # A local rule supplements the policies at its ancestors. Neither a
    # package script nor a scoped command is a repository-wide queue check.
    scope = PurePosixPath(repo.scope)
    for folder in (scope, *scope.parents):
        cwd = str(folder)
        prefix = "" if cwd == "." else cwd + "/"
        manager, scripts, where = package_scripts(repo, prefix)
        docs = rule_docs(repo) if not prefix else [
            prefix + f for f in ("AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", "README.md")
            if prefix + f in repo.tracked]
        if preview is not None:
            manager = workspace_manager(repo, prefix, manager)
            for name in ("hatch.toml", "mise.toml", "pnpm-workspace.yaml", "pyproject.toml", "go.mod", "package.json", "pnpm-lock.yaml", "package-lock.json",
                         "yarn.lock", "uv.lock", "Cargo.toml", "Makefile"):
                if prefix + name in repo.tracked:
                    preview["manifests"].append(prefix + name)
            preview["rules"].extend(docs)
        for order, rel in enumerate(docs):
            for c in commands_in(repo, rel, preview=preview is not None):
                kind = check_kind(c["cmd"], scripts, preview)
                if kind and related(repo.scope, cwd, c["cmd"]):
                    found.append({**c, **kind, "order": order, "cwd": cwd})
        names = ("lint", "typecheck", "check", "test")
        if preview is not None:
            names += ("test-types", "format:check")
        for name in names:
            if manager and where.get(name):
                cmd = f"{manager} test" if name == "test" else f"{manager} run {name}"
                kind = check_kind(cmd, scripts, preview)
                if kind:
                    found.append({**kind, "cmd": cmd, "file": prefix + "package.json", "line": where[name],
                                  "raw": f'"{name}"', "local": False, "required": True, "order": 1000, "cwd": cwd})
    if preview is not None:
        for c in found:
            # A script name or a requirement elsewhere in the section is not a mandate.
            first = c["line"]
            end = c.get("end", first)
            location = str(first) if end == first else f"{first}-{end}"
            line = " ".join(repo.lines(c["file"])[first - 1:end])
            doc = not c["file"].endswith("package.json")
            rule = doc and states_requirement(line)
            when = re.search(r"\b(?:before|after|on) (?:each )?(?:committing|commit|push|review|merge|release|delivery|PR|submitting pull requests?)\b",
                             line, re.I) if doc else None
            preview["checks"].append(dict(command=c["cmd"], cwd=c["cwd"], source=f'{c["file"]}:{location}',
                                          kind=c["kind"], rule=rule, trigger=when[0] if when else None,
                                          script=not doc))
    # One command per tool: the one said to be for a local run, then one started by the project's runner, then the
    # shortest (an example with paths is longer), then the most binding document.
    rank = lambda c: (not c["local"], not c["runner"], len(c["cmd"].split()), c["order"], c["line"])  # noqa: E731
    best = {}
    for c in sorted((c for c in found if not scoped and c["kind"] == "static" and c["required"]), key=rank):
        src = source(repo, c["file"], c["line"], c["raw"])
        if src and c["key"] not in best:
            best[c["key"]] = {**c, "src": src}
    chosen = sorted(best.values(), key=lambda c: (c["order"], c["line"], c["cmd"]))
    if scoped:
        out.miss("checks.run", "a package selection cannot set repository-wide automatic checks.")
    elif chosen:
        out.put_list("checks.run", [(c["cmd"], c["src"], None) for c in chosen])
    else:
        out.miss("checks.run", "no document requires a static check and package.json has no lint, typecheck or check "
                               "script. The default runs no command after a queue item.")
    # Report optional examples and single-line CI commands separately. CI may
    # use a different OS or working directory. Never promote it to checks.run.
    candidates = {}
    for c in sorted(found, key=rank):
        if scoped or (c["kind"] == "static" and c["key"] not in best):
            candidates.setdefault(c["cmd"], []).append(f'{c["file"]}:{c["line"]}, cwd={c["cwd"]}')
    for rel in repo.tracked:
        if not re.fullmatch(r"\.github/workflows/[\w.-]+\.ya?ml", rel):
            continue
        if not rel.isprintable():
            continue
        lines = repo.lines(rel)
        trigger = ci_trigger(lines)
        targeted = ci_path_scope(trigger, repo.scope)
        if targeted is False:
            continue
        for number, cmd, cwd, context in ci_runs(lines, preview=preview is not None):
            if preview is not None:
                run = preview_run(repo, cmd, cwd, context)
                if not run:
                    continue
                cmd, cwd, context = run
            if not targeted and not related(repo.scope, cwd, cmd):
                continue
            local_scripts = package_scripts(repo, cwd + "/")[1] if cwd != "." else scripts
            kind = check_kind(cmd, local_scripts, preview)
            if kind and preview is not None:
                preview["checks"].append(dict(command=cmd, cwd=cwd, source=f"{rel}:{number}",
                                              kind="CI", trigger=trigger, context=context))
            if kind and (scoped or kind["kind"] == "static"):
                detail = f", {context}" if context else ""
                if targeted:
                    detail += f", on {trigger}"
                candidates.setdefault(cmd, []).append(f"CI {rel}:{number}, cwd={cwd}{detail}")
    for cmd, sources in candidates.items():
        out.notes.append(f"checks.run candidate (not proposed or run): {cmd} ({', '.join(sources)}). "
                         "Verify its directory and requirements before approval.")
    if scoped:
        return
    suites = sorted((c for c in found if c["kind"] == "suite"), key=lambda c: (len(c["cmd"].split()), c["order"], c["line"]))
    if suites:
        s = suites[0]
        out.miss("checks.run (test suite)", f"{s['cmd']} found at {s['file']}:{s['line']}; add it only after timing it: a check "
                 f"runs after every queue item and stops the queue after 10 minutes. {NO_QUESTION}")
    for number, entry in local_hooks(repo):
        kind = classify(entry, scripts)
        if kind and kind["kind"] == "static" and kind["key"] not in best:
            out.notes.append(f".pre-commit-config.yaml:{number} runs `{entry}` at commit time; it is not proposed for "
                             "checks.run, because no document requires it.")


def local_hooks(repo: Repo) -> list[tuple[int, str]]:
    """(line, entry) of each hook under `repo: local`."""
    name = ".pre-commit-config.yaml"
    out, local = [], False
    for number, line in enumerate(repo.lines(name) if name in repo.tracked else [], 1):
        block = re.match(r"\s*-\s*repo:\s*(\S+)", line)
        if block:
            local = block[1].strip("'\"") == "local"
        entry = re.match(r"\s*(?:-\s*)?entry:\s*(.+?)\s*(?:\s#.*)?$", line)
        if local and entry:
            out.append((number, entry[1].strip("'\"")))
    return out


def skills(repo: Repo) -> dict[str, tuple[str, bool]]:
    """name -> (path of SKILL.md, tracked). A tracked one wins over an untracked one of the same name."""
    out = {}
    for rel in repo.tracked:
        m = re.search(r"(?:^|/)skills/(?:[^/]+/)?([A-Za-z0-9][\w-]*)/SKILL\.md$", rel)
        if m and not is_sample(rel) and repo.lines(rel):
            out.setdefault(m[1], (rel, True))
    for base in (".claude/skills", ".agents/skills"):
        try:
            names = sorted(os.listdir(repo.root / base)) if (repo.root / base).resolve().is_relative_to(repo.root) else []
        except OSError:
            names = []
        for name in names:
            rel = f"{base}/{name}/SKILL.md"
            if re.fullmatch(r"[A-Za-z0-9][\w-]*", name) and repo.lines(rel):
                out.setdefault(name, (rel, False))
    return out


def put_skill(repo: Repo, out: Proposal, key: str, name: str, rel: str, tracked: bool, number: int, as_list=False) -> None:
    src = source(repo, rel, number, "gh pr create") if tracked else None
    detected = f"{rel} is in this checkout, but git does not track it"
    if as_list:
        out.put_list(key, [(f"/{name}", src, detected)])
    else:
        out.put(key, f"/{name}", src, detected)
    if not (repo.root / ".claude" / "skills" / name / "SKILL.md").exists():
        out.notes.append(f"{key}: {rel} is not linked at .claude/skills/{name} in this checkout, so /{name} does not exist in "
                         "Claude Code here unless the user has it in their home folder (not checked).")


PR_NAMES = {"pr", "prs", "pullrequest"}
PR_JOB = re.compile(r"^(open|create|prepare|draft|raise|submit|push|ship|run|commit)\w*\b[^.]*\b(PRs?|pull requests?)\b", re.I)


def description(repo: Repo, rel: str) -> str:
    return next((re.sub(r"^description:\s*[>|\"']*\s*", "", t) for t in repo.lines(rel)[:20] if t.startswith("description:")), "")


def detect_review(repo: Repo, out: Proposal, found: dict) -> None:
    hits = []
    for name, (rel, tracked) in sorted(found.items()):
        for number, line in enumerate(repo.lines(rel), 1):
            if "gh pr create" in line and not re.search(r"\b(do not|don't|never|not)\b[^.]*gh pr create", line, re.I):
                hits.append((name, rel, tracked, number))
                break
    # A skill for another job can open a PR as its last step: the name or the description must say that the PR is its job.
    pick = [h for h in hits if PR_NAMES & set(re.split(r"[-_]", h[0].lower()))] or [h for h in hits if PR_JOB.search(description(repo, h[1]))]
    if len(pick) == 1:
        put_skill(repo, out, "review.pr", *pick[0])
    elif hits:
        why = "several skills open a PR" if pick else "a skill opens a PR, but not as its own job"
        out.miss("review.pr", f"{why}: {', '.join('/' + h[0] for h in pick or hits)}. The default shows no \"Open PR\" button.")
    elif repo.git("remote"):
        out.miss("review.pr", "no skill in this checkout contains `gh pr create`. The default shows no \"Open PR\" button.")
    else:
        out.miss("review.pr", f"no remote, so there is no PR to open. {NO_QUESTION}")


SQUASH_RULE = re.compile(r"\bsquash[ -]?(and[ -])?merg\w* only\b|\bonly squash\b|\bsquash[ -]only\b|\bgh pr merge\b.*--squash\b"
                         r"|\b(always|must|we|use|uses|are|is|get|gets|takes?|please)\b[^.,;]{0,40}\bsquash", re.I)
NO_SQUASH = re.compile(r"\b(not|never|don't|no|instead of|without|avoid)\b[^.]{0,30}\bsquash", re.I)


def detect_method(repo: Repo, out: Proposal, base: str | None) -> None:
    docs = rule_docs(repo) + [d for d in doc_files(repo) if "/skills/" in f"/{d}"]
    lines = [(rel, n, text) for rel in docs for n, text in enumerate(repo.lines(rel), 1)
             if re.search(r"\bsquash", text, re.I) and re.search(r"\bmerg|\bPRs?\b|pull request|branch", text, re.I)]
    against = [x for x in lines if NO_SQUASH.search(x[2])]
    rules = [x for x in lines if SQUASH_RULE.search(x[2]) and x not in against]
    default = "By default the deliver session follows the repository instructions or asks who merges and how."
    if rules and against:
        out.miss("deliver.method", f"{rules[0][0]}:{rules[0][1]} and {against[0][0]}:{against[0][1]} disagree about squash. {default}")
        return
    for rel, number, text in rules:
        src = source(repo, rel, number, SQUASH_RULE.search(text)[0])
        if src:
            out.put("deliver.method", "squash", src)
            return
    if against:
        out.miss("deliver.method", f"{against[0][0]}:{against[0][1]} speaks against squash, and no line names the method. {default}")
        return
    if not repo.git("remote"):
        out.miss("deliver.method", f"no remote: \"local\" is the method that works without one. {default}")
        return
    log = repo.git("log", "--no-show-signature", "--first-parent", "-n", "30", "--format=%P%x09%s", base, "--") if base else ""
    commits = [c.split("\t", 1) for c in log.split("\n") if "\t" in c]
    squashed = sum(1 for parents, subject in commits if len(parents.split()) == 1 and re.search(r"\(#\d+\)$", subject.strip()))
    if squashed >= 20:
        out.put("deliver.method", "squash", detected=f"{squashed} of the last {len(commits)} commits on {base} have one parent and a subject that ends in (#number)")
    else:
        out.miss("deliver.method", f"no document states it, and {squashed} of the last {len(commits)} commits on the base look like a squash merge. {default}")


def detect_docs(repo: Repo, out: Proposal) -> None:
    releases = sorted(f for f in repo.tracked if re.fullmatch(r"docs/release[^/]*\.md", f))
    doc = None
    for name in (*DELIVER_DOCS, *releases):
        if name not in repo.tracked or not repo.lines(name):
            continue
        if name == "CONTRIBUTING.md" and not any(
            re.search(r"\b(?:deliver|deploy|publish|release|merge) (?:from|to|with|using|the|a|by|via|into|on)\b"
                      r"|\b(?:squash merges only|must (?:merge|squash)|gh release create)\b", line, re.I)
            for _, line in prose(repo, name)
        ):
            out.notes.append("CONTRIBUTING.md: no delivery instructions detected. Skipped for deliver.doc.")
            continue
        doc = name
        break
    if not doc:
        out.miss("deliver.doc", f"no delivery instructions detected in {', '.join(DELIVER_DOCS)} or docs/release*.md. No document is named in the deliver step. {NO_QUESTION}")
        out.miss("monitor.doc", f"no delivery document. No document is named in the monitor step. {NO_QUESTION}")
        return
    out.put("deliver.doc", doc, detected="first matching delivery guide")
    for pattern in (r"\bmonitor(s|ed|ing)?\b", r"\bdeliver(s|ed|ing)?\b"):
        for number, text in enumerate(repo.lines(doc), 1):
            m = re.search(pattern, text, re.I)
            src = source(repo, doc, number, m[0]) if m else None
            if src:
                out.put("monitor.doc", doc, src)
                return
    out.miss("monitor.doc", f"{doc} has no line about delivering or monitoring. {NO_QUESTION}")


NOT_A_NAME = {"the", "a", "an", "this", "that", "our", "your", "each", "every", "any", "no", "use", "using", "via", "with", "through",
              "local", "remote", "read-only", "and", "or", "of", "in", "to", "for", "from", "by", "one", "its", "their", "both", "all", "upstream", "attach", "add"}
MCP = re.compile(r"((?:`[A-Za-z][\w.-]*`|[A-Z][\w.-]*)(?: [A-Z][\w.-]*){0,2}) MCP\b(?!\s+(?:services?|SDK|protocol|clients?|registration|config\w*)\b)")
PROOF = re.compile(r"\b(delivery|release|deploy|deployment|change)\s+(is|counts as)\s+(proven|delivered|verified|successful)\s+(only\s+)?(when|once)\s+\S", re.I)


def detect_monitor(repo: Repo, out: Proposal) -> None:
    # A tool counts only when the delivery document names it: a server named for tickets or for a glossary
    # elsewhere is not a way to watch a delivery. Those are listed as candidates, for one question.
    doc = (out.keys.get("deliver.doc") or {}).get("value")
    tools, elsewhere, proofs = {}, {}, []
    for rel in rule_docs(repo):
        for number, line in prose(repo, rel):
            for m in MCP.finditer(line):
                words = m[1].replace("`", "").split()
                while words and words[0].lower() in NOT_A_NAME:
                    words = words[1:]
                src = source(repo, rel, number, m[0]) if words else None
                if src:
                    (tools if rel == doc else elsewhere).setdefault(" ".join(words).lower(), (f"{' '.join(words)} MCP", src, None))
            m = PROOF.search(line)
            if m:
                sentence = re.split(r"(?<=[.!?])\s", line[m.start():])[0]
                src = source(repo, rel, number, sentence)
                if src:
                    proofs.append((_squash(sentence).rstrip("."), src))
    if tools:
        out.put_list("monitor.tools", [tools[k] for k in sorted(tools)])
    elif elsewhere:
        names = ", ".join(f"{v[0]} ({v[1]['file']}:{v[1]['line']})" for v in (elsewhere[k] for k in sorted(elsewhere)))
        where = f"{doc} names no MCP server" if doc else "there is no delivery document"
        out.miss("monitor.tools", f"{where}. Named elsewhere, pick those that can show a delivery worked: {names}.")
    else:
        out.miss("monitor.tools", f"no document names an MCP server. The monitor step then names no tool. {NO_QUESTION}")
    if len(proofs) == 1:
        out.put("monitor.success", *proofs[0])
    else:
        why = "several lines say" if proofs else "no single line says"
        out.miss("monitor.success", f"{why} what proves a delivery. The default is \"{DEFAULT_MONITOR_SUCCESS}\".")


def detect_done(repo: Repo, out: Proposal, found: dict) -> None:
    names = [n for n in ("prune", "cleanup", "clean-up") if n in found]
    if len(names) != 1:
        why = f"several cleanup skills: {', '.join('/' + n for n in names)}" if names else "no skill named prune, cleanup or clean-up"
        out.miss("done.steps", f"{why}. The default runs no extra step after the merge.")
        return
    rel, tracked = found[names[0]]
    lines = repo.lines(rel)
    number = next((n for n, text in enumerate(lines, 1) if re.match(r"name:\s*\S", text)),
                  next(n for n, text in enumerate(lines, 1) if text.strip()))
    put_skill(repo, out, "done.steps", names[0], rel, tracked, number, as_list=True)


def detect(start: str | Path) -> Proposal:
    repo, out = Repo(start), Proposal()
    if CONFIG_RELPATH.as_posix() in repo.tracked:
        out.notes.append(f"{CONFIG_RELPATH.as_posix()} exists: each key it sets wins over a local profile.")
    base = detect_git(repo, out)
    detect_worktree(repo, out)
    detect_checks(repo, out)
    found = skills(repo)
    detect_review(repo, out, found)
    out.notes.append("deliver.merge is left out: the default \"me\" keeps the merge with the user.")
    detect_method(repo, out, base)
    detect_docs(repo, out)
    detect_monitor(repo, out)
    detect_done(repo, out, found)
    return out


# ---------- output ----------

def _comment(src: dict | None, detected: str | None) -> str:
    return f'# source: {src["file"]}:{src["line"]} "{src["words"]}"' if src else f"# detected: {detected}"


def _toml(text: str) -> str:
    return json.dumps(text, ensure_ascii=False)


def to_toml(p: Proposal) -> str:
    lines = ["# Proposed profile (profile-loader/detect.py). Nothing was written and no command of the repository was run.",
             *(f"# note: {n}" for n in p.notes)]
    for section in SECTIONS:
        keys = [k for k in p.keys if k.startswith(f"{section}.")]
        missing = [m for m in p.missing if m["key"].startswith(f"{section}.")]
        if not keys and not missing:
            continue
        lines += ["", f"[{section}]"]
        for key in keys:
            entry, name = p.keys[key], key.split(".")[1]
            if "items" in entry:
                lines.append(f"{name} = [")
                for item in entry["items"]:
                    lines += [f"  {_comment(item['source'], item['detected'])}", f"  {_toml(item['value'])},"]
                lines.append("]")
            else:
                lines += [_comment(entry["source"], entry["detected"]), f"{name} = {_toml(entry['value'])}"]
        lines += [f"# not detected: {m['key']} — {m['why']}" for m in missing]
    return "\n".join(lines) + "\n"


def to_json(p: Proposal) -> str:
    return json.dumps({"keys": p.keys, "not_detected": p.missing, "notes": p.notes}, indent=2, ensure_ascii=False) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Propose a repo profile from what the repository states. Writes nothing.")
    parser.add_argument("--setup-preview", action="store_true", help="only check evidence for Repo profiles, as JSON")
    parser.add_argument("--json", action="store_true", help="print keys, sources, not_detected and notes as JSON")
    parser.add_argument("dir", nargs="?", default=".", help="any path inside the checkout")
    args = parser.parse_args(argv)
    if sys.version_info < (3, 11):
        print("detect: needs Python 3.11 or newer", file=sys.stderr)
        return 1
    try:
        if args.setup_preview:
            print(json.dumps(setup_preview(args.dir)))
            return 0
        proposal = detect(args.dir)
    except DetectError as e:
        print(f"detect: {e}", file=sys.stderr)
        return 1
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stdout.write(to_json(proposal) if args.json else to_toml(proposal))
    return 0


if __name__ == "__main__":
    sys.exit(main())
