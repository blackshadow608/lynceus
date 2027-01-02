"""Load and validate the repo profile: the per-repo settings Lynceus reads for every step.

Every delivery script calls `load(path)` with any path inside the repo. For each section key, use the repository's
docs/agents/delivery.toml, then profiles/<main checkout>.toml (DELIVERY_PROFILES selects the
folder), then the built-in default. Lists replace as a unit. DELIVERY_CONFIG isolates a single
file for tests, including the no-file case.

A `profiles/` profile on a Python without `tomllib` (< 3.11) gives the defaults and one stderr line;
the repo's own file or $DELIVERY_CONFIG there raises ConfigError, and so does any profile for
`load_with_source(strict=True)`, which `delivery_config.py --json` uses.

No file, or a missing key within it, falls back to a generic default that works in a bare repo:
origin/main, no ticket pattern, plain git worktree add, no test rules, no checks, no PR step,
the human merges. A bad secondary local file is ignored with a warning so repository
checks still apply. Errors in the primary file raise ConfigError.

Sections: git, ticket, adr, worktree, notes, prune, pr (prepare-pr's inputs) and, for the whole
flow, checks (commands to prove the work), review (the step that opens the PR), deliver (who
merges, how), monitor (how to see the change work in production), done (cleanup steps).

    from delivery_config import load
    config = load(".")
    config.git.base            # "origin/main" unless overridden
    config.git.branch_prefix   # resolved: "initials" becomes real initials, everything else verbatim

`uv run python delivery_config.py --json [dir]` prints the resolved config, input files, per-key origins and
`warnings`: the profile's `# source: <file>:<line> "<words>"` comments that no longer hold in the repo.
"""

from __future__ import annotations

import argparse
import dataclasses
import json
import os
import re
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path

try:
    import tomllib
except ModuleNotFoundError:      # Python < 3.11: a repo with no config file needs no parser
    tomllib = None

CONFIG_RELPATH = Path("docs") / "agents" / "delivery.toml"
# profile-loader/ -> the Lynceus repo
PROFILES_DIR = Path(os.path.realpath(__file__)).parents[1] / "profiles"


class ConfigError(Exception):
    """delivery.toml has a bad type, an invalid regex, or a key the schema does not know."""


@dataclass(frozen=True)
class GitConfig:
    base: str = "origin/main"
    branch_prefix: str = "initials"
    base_explicit: bool = False


@dataclass(frozen=True)
class TicketConfig:
    pattern: str | None = None
    no_ticket_tags: tuple[str, ...] = ("DEV", "FIX")


@dataclass(frozen=True)
class AdrConfig:
    dir: str = "docs/adr"
    template: str | None = None


@dataclass(frozen=True)
class WorktreeConfig:
    """`link` and `setup` are None when the key is absent, so the worktree helper can tell
    "not configured" (fill in its own defaults) from an explicit [] (do nothing)."""

    parent: str = ".."
    name: str = "{repo}-{slug}"
    link: tuple[str, ...] | None = None
    setup: tuple[str, ...] | None = None


@dataclass(frozen=True)
class NotesConfig:
    work: str = ".claude/work"
    ask_before_delete: tuple[str, ...] = ()


@dataclass(frozen=True)
class PruneConfig:
    cache_dirs: tuple[str, ...] = ()
    keep_in_worktree: tuple[str, ...] = ()
    worktree_remove: str | None = None
    leftovers_hint: str | None = None


@dataclass(frozen=True)
class TestRule:
    match: str
    needs: str
    severity: str
    doc: str
    needs_pattern: str | None = None
    hunk_match: str | None = None


@dataclass(frozen=True)
class PrConfig:
    body_spec: str | None = None
    lint: str | None = None  # must accept `--stdin-filename <path> -` (e.g. `ruff check`)
    lint_match: str = r"\.py$"
    test_rule: tuple[TestRule, ...] = ()


MERGE_WHO = ("me", "agent")
MERGE_METHODS = ("squash", "merge", "local")
DEFAULT_MONITOR_SUCCESS = "the first production run after the merge succeeded"


@dataclass(frozen=True)
class ChecksConfig:
    run: tuple[str, ...] = ()  # shell commands, run in the worktree root


@dataclass(frozen=True)
class ReviewConfig:
    pr: str | None = None  # skill or command that pushes and opens the PR; None = no remote, no PR


@dataclass(frozen=True)
class DeliverConfig:
    merge: str = "me"  # who merges: "me" (the human) or "agent"
    method: str | None = None  # "squash", "merge" or "local"; None = ask the human
    doc: str | None = None  # lifecycle doc or skill that says how to deliver


@dataclass(frozen=True)
class MonitorConfig:
    success: str = DEFAULT_MONITOR_SUCCESS
    tools: tuple[str, ...] = ()  # MCP servers or commands a check may use
    doc: str | None = None


@dataclass(frozen=True)
class DoneConfig:
    steps: tuple[str, ...] = ()  # cleanup list, run after the merge


@dataclass(frozen=True)
class Config:
    git: GitConfig = field(default_factory=GitConfig)
    ticket: TicketConfig = field(default_factory=TicketConfig)
    adr: AdrConfig = field(default_factory=AdrConfig)
    worktree: WorktreeConfig = field(default_factory=WorktreeConfig)
    notes: NotesConfig = field(default_factory=NotesConfig)
    prune: PruneConfig = field(default_factory=PruneConfig)
    pr: PrConfig = field(default_factory=PrConfig)
    checks: ChecksConfig = field(default_factory=ChecksConfig)
    review: ReviewConfig = field(default_factory=ReviewConfig)
    deliver: DeliverConfig = field(default_factory=DeliverConfig)
    monitor: MonitorConfig = field(default_factory=MonitorConfig)
    done: DoneConfig = field(default_factory=DoneConfig)


def find_repo_root(start: Path) -> Path:
    """Walk up from `start` looking for `.git`. Falls back to `start` itself so a directory
    outside any repo still gets the generic defaults instead of an error."""
    start = start.resolve()
    for candidate in (start, *start.parents):
        if (candidate / ".git").exists():
            return candidate
    return start


def load(start: str | Path) -> Config:
    return load_with_source(start)[0]


def _defaults(repo_root: Path) -> Config:
    """The config with no profile file. A machine with no `git config user.name` (a fresh install) has no
    initials to derive: the defaults then have no branch prefix instead of an error."""
    try:
        return _build({}, repo_root, repo_root / CONFIG_RELPATH)
    except ConfigError:
        return _build({"git": {"branch_prefix": ""}}, repo_root, repo_root / CONFIG_RELPATH)


def load_with_source(start: str | Path, strict: bool = False) -> tuple[Config, Path | None]:
    """Keep the original API: source is the highest-priority file, if any."""
    config, files, _, _ = _resolve(start, strict)
    return config, next(iter(files.values()), None)


def _resolve(start: str | Path, strict: bool):
    repo_root = find_repo_root(Path(start))
    files = _profile_files(repo_root)
    if not files:
        return _defaults(repo_root), {}, {}, []
    config_path = next(iter(files.values()))
    if tomllib is None:
        version = sys.version.split()[0]
        if not strict and not os.environ.get("DELIVERY_CONFIG") and config_path.parent == _profiles_dir():
            print(f"delivery_config: {config_path} needs Python 3.11 or newer (this is {version}); "
                  f"using defaults", file=sys.stderr)
            return _defaults(repo_root), {}, {}, []
        raise ConfigError(f"reading {config_path} needs Python 3.11 or newer — this is {version}")
    raw, origins, warnings = {}, {}, []
    for layer, file in files.items():
        try:
            with file.open("rb") as f:
                data = tomllib.load(f)
            # Validate the optional lower layer independently. A broken personal file
            # must never discard valid repository checks or supply partial commands.
            if layer == "local" and "repo" in files:
                validation = dict(data)
                if isinstance(data.get("git", {}), dict):
                    # Only the winning prefix needs Git identity to resolve "initials".
                    git = validation["git"] = dict(data.get("git", {}))
                    if "branch_prefix" not in git or (git["branch_prefix"] == "initials"
                                                      and "branch_prefix" in raw.get("git", {})):
                        git["branch_prefix"] = ""
                _build(validation, repo_root, file)
        except (ConfigError, ValueError, OSError) as exc:
            if layer != "local" or "repo" not in files:
                raise ConfigError(f"{file}: {exc}") from exc
            warnings.append(f"Ignored local profile {file}: {exc}")
            continue
        for section, values in data.items():
            if not isinstance(values, dict):
                raise ConfigError(f"{section}: expected a table in {file}")
            target = raw.setdefault(section, {})
            for key, value in values.items():
                if key not in target:
                    target[key] = value
                    origins[f"{section}.{key}"] = layer
    return _build(raw, repo_root, config_path), files, origins, warnings


SOURCE_RE = re.compile(r'^\s*#\s*source:\s*(?P<file>\S+?):(?P<first>\d+)(?:-(?P<last>\d+))?\s+"(?P<words>.*)"\s*$')
# also finds `key = 1  # source: ...`; a backtick before the `#` (prose naming the syntax) is not a start
SOURCE_START_RE = re.compile(r'(?:^|\s)#\s*source:')


def source_warnings(profile: Path, repo_root: Path) -> list[str]:
    """One warning per `# source: <file>:<line> "<words>"` comment of the profile whose file is
    gone or whose line (or line range) no longer holds the quoted words, and one per `# source:`
    comment that cannot be read (no quotes, quote not closed, after a value on the same line).
    A quote may wrap across a line break: lines are joined with one space. Never raises: a stale profile is a warning, not an error."""
    warnings = []
    for number, text in enumerate(profile.read_text().splitlines(), 1):
        m = SOURCE_RE.match(text)
        if not m:
            if SOURCE_START_RE.search(text):
                warnings.append(f"{profile.name}:{number}: unreadable source comment, "
                                f'expected # source: <file>:<line> "<words>"')
            continue
        name, words = m["file"], _squash(m["words"])
        first = int(m["first"])
        last = int(m["last"] or first)
        where = f"{profile.name}:{number}: source {name}:{m['first']}" + (f"-{last}" if m["last"] else "")
        if first < 1 or last < first:
            warnings.append(f"{where}: bad source comment, the line range is empty")
            continue
        if not words:
            warnings.append(f"{where}: bad source comment, the quote is empty")
            continue
        try:
            lines = (repo_root / name).read_text().splitlines()
        except (OSError, UnicodeDecodeError):
            warnings.append(f"{where}: file is gone")
            continue
        if words in _squash(" ".join(lines[first - 1:last])):
            continue
        moved = next((i for i in range(1, len(lines) + 1)
                      if words in _squash(" ".join(lines[i - 1:i - 1 + last - first + 1]))), None)
        hint = f"the words are now at line {moved}" if moved else "the words are not in the file"
        warnings.append(f'{where}: line changed, no longer holds "{m["words"]}"; {hint}')
    return warnings


def _squash(text: str) -> str:
    return " ".join(text.split())


def find_profile(repo_root: Path) -> Path | None:
    """Highest-priority file for callers that only need the primary path."""
    return next(iter(_profile_files(repo_root).values()), None)


def _profile_files(repo_root: Path) -> dict[str, Path]:
    override = os.environ.get("DELIVERY_CONFIG")
    if override:
        return {"override": Path(override)} if Path(override).is_file() else {}
    candidates = {"repo": repo_root / CONFIG_RELPATH,
                  "local": _profiles_dir() / f"{main_repo_name(repo_root)}.toml"}
    return {layer: file for layer, file in candidates.items() if file.is_file()}


def _profiles_dir() -> Path:
    return Path(os.environ.get("DELIVERY_PROFILES") or PROFILES_DIR)


def main_repo_name(repo_root: Path) -> str:
    """Folder name of the main checkout: a git worktree's common dir is `<main>/.git`.
    Falls back to `repo_root`'s own name when git does not see `repo_root` as a checkout."""
    r = subprocess.run(["git", "-C", str(repo_root), "rev-parse", "--path-format=absolute",
                        "--show-toplevel", "--git-common-dir"],
                       capture_output=True, text=True, check=False)
    lines = r.stdout.splitlines()
    if r.returncode != 0 or len(lines) != 2 or Path(lines[0]).resolve() != repo_root.resolve():
        return repo_root.name
    common = Path(lines[1])
    return common.parent.name if common.name == ".git" else common.name.removesuffix(".git")


def _build(raw: dict, repo_root: Path, config_path: Path) -> Config:
    raw = dict(raw)
    git_raw = _pop_table(raw, "git", config_path)
    ticket_raw = _pop_table(raw, "ticket", config_path)
    adr_raw = _pop_table(raw, "adr", config_path)
    worktree_raw = _pop_table(raw, "worktree", config_path)
    notes_raw = _pop_table(raw, "notes", config_path)
    prune_raw = _pop_table(raw, "prune", config_path)
    pr_raw = _pop_table(raw, "pr", config_path)
    checks_raw = _pop_table(raw, "checks", config_path)
    review_raw = _pop_table(raw, "review", config_path)
    deliver_raw = _pop_table(raw, "deliver", config_path)
    monitor_raw = _pop_table(raw, "monitor", config_path)
    done_raw = _pop_table(raw, "done", config_path)
    _reject_unknown(raw, "", config_path)

    return Config(
        git=_parse_git(git_raw, repo_root, config_path),
        ticket=_parse_ticket(ticket_raw, config_path),
        adr=_parse_adr(adr_raw, config_path),
        worktree=_parse_worktree(worktree_raw, config_path),
        notes=_parse_notes(notes_raw, config_path),
        prune=_parse_prune(prune_raw, config_path),
        pr=_parse_pr(pr_raw, config_path),
        checks=_parse_checks(checks_raw, config_path),
        review=_parse_review(review_raw, config_path),
        deliver=_parse_deliver(deliver_raw, config_path),
        monitor=_parse_monitor(monitor_raw, config_path),
        done=_parse_done(done_raw, config_path),
    )


# ---------- section parsers ----------

def _parse_git(d: dict, repo_root: Path, config_path: Path) -> GitConfig:
    base_explicit = "base" in d
    base = _pop_str(d, "base", "origin/main", config_path, "git.base")
    branch_prefix = _pop_str(d, "branch_prefix", "initials", config_path, "git.branch_prefix")
    _reject_unknown(d, "git", config_path)
    return GitConfig(base=base, base_explicit=base_explicit, branch_prefix=_resolve_branch_prefix(branch_prefix, repo_root))


def _parse_ticket(d: dict, config_path: Path) -> TicketConfig:
    pattern = _pop_str(d, "pattern", None, config_path, "ticket.pattern")
    no_ticket_tags = _pop_str_list(d, "no_ticket_tags", ("DEV", "FIX"), config_path, "ticket.no_ticket_tags")
    _reject_unknown(d, "ticket", config_path)
    if pattern is not None:
        _check_regex(pattern, config_path, "ticket.pattern")
    return TicketConfig(pattern=pattern, no_ticket_tags=no_ticket_tags)


def _parse_adr(d: dict, config_path: Path) -> AdrConfig:
    dir_ = _pop_str(d, "dir", "docs/adr", config_path, "adr.dir")
    template = _pop_str(d, "template", None, config_path, "adr.template")
    _reject_unknown(d, "adr", config_path)
    return AdrConfig(dir=dir_, template=template)


def _parse_worktree(d: dict, config_path: Path) -> WorktreeConfig:
    parent = _pop_str(d, "parent", "..", config_path, "worktree.parent")
    name = _pop_str(d, "name", "{repo}-{slug}", config_path, "worktree.name")
    link = _pop_opt_str_list(d, "link", config_path, "worktree.link")
    setup = _pop_opt_str_list(d, "setup", config_path, "worktree.setup")
    _reject_unknown(d, "worktree", config_path)
    return WorktreeConfig(parent=parent, name=name, link=link, setup=setup)


def _parse_notes(d: dict, config_path: Path) -> NotesConfig:
    work = _pop_str(d, "work", ".claude/work", config_path, "notes.work")
    ask_before_delete = _pop_str_list(d, "ask_before_delete", (), config_path, "notes.ask_before_delete")
    _reject_unknown(d, "notes", config_path)
    return NotesConfig(work=work, ask_before_delete=ask_before_delete)


def _parse_prune(d: dict, config_path: Path) -> PruneConfig:
    cache_dirs = _pop_str_list(d, "cache_dirs", (), config_path, "prune.cache_dirs")
    keep_in_worktree = _pop_str_list(d, "keep_in_worktree", (), config_path, "prune.keep_in_worktree")
    worktree_remove = _pop_str(d, "worktree_remove", None, config_path, "prune.worktree_remove")
    leftovers_hint = _pop_str(d, "leftovers_hint", None, config_path, "prune.leftovers_hint")
    _reject_unknown(d, "prune", config_path)
    return PruneConfig(cache_dirs=cache_dirs, keep_in_worktree=keep_in_worktree,
                       worktree_remove=worktree_remove, leftovers_hint=leftovers_hint)


def _parse_pr(d: dict, config_path: Path) -> PrConfig:
    body_spec = _pop_str(d, "body_spec", None, config_path, "pr.body_spec")
    lint = _pop_str(d, "lint", None, config_path, "pr.lint")
    lint_match = _pop_str(d, "lint_match", r"\.py$", config_path, "pr.lint_match")
    rules_raw = d.pop("test_rule", [])
    if not isinstance(rules_raw, list):
        raise ConfigError(f"pr.test_rule: expected an array of tables in {config_path}")
    test_rule = tuple(_parse_test_rule(r, i, config_path) for i, r in enumerate(rules_raw))
    _reject_unknown(d, "pr", config_path)
    _check_regex(lint_match, config_path, "pr.lint_match")
    return PrConfig(body_spec=body_spec, lint=lint, lint_match=lint_match, test_rule=test_rule)


def _parse_checks(d: dict, config_path: Path) -> ChecksConfig:
    run = _pop_str_list(d, "run", (), config_path, "checks.run")
    _reject_unknown(d, "checks", config_path)
    return ChecksConfig(run=run)


def _parse_review(d: dict, config_path: Path) -> ReviewConfig:
    pr = _pop_str(d, "pr", None, config_path, "review.pr")
    _reject_unknown(d, "review", config_path)
    return ReviewConfig(pr=pr or None)


def _parse_deliver(d: dict, config_path: Path) -> DeliverConfig:
    merge = _pop_str(d, "merge", "me", config_path, "deliver.merge")
    method = _pop_str(d, "method", None, config_path, "deliver.method")
    doc = _pop_str(d, "doc", None, config_path, "deliver.doc")
    _reject_unknown(d, "deliver", config_path)
    _check_choice(merge, MERGE_WHO, config_path, "deliver.merge")
    if method is not None:
        _check_choice(method, MERGE_METHODS, config_path, "deliver.method")
    return DeliverConfig(merge=merge, method=method, doc=doc)


def _parse_monitor(d: dict, config_path: Path) -> MonitorConfig:
    success = _pop_str(d, "success", DEFAULT_MONITOR_SUCCESS, config_path, "monitor.success")
    tools = _pop_str_list(d, "tools", (), config_path, "monitor.tools")
    doc = _pop_str(d, "doc", None, config_path, "monitor.doc")
    _reject_unknown(d, "monitor", config_path)
    return MonitorConfig(success=success, tools=tools, doc=doc)


def _parse_done(d: dict, config_path: Path) -> DoneConfig:
    steps = _pop_str_list(d, "steps", (), config_path, "done.steps")
    _reject_unknown(d, "done", config_path)
    return DoneConfig(steps=steps)


def _parse_test_rule(raw, index: int, config_path: Path) -> TestRule:
    label = f"pr.test_rule[{index}]"
    if not isinstance(raw, dict):
        raise ConfigError(f"{label}: expected a table in {config_path}")
    d = dict(raw)
    match = _require_str(d, "match", config_path, label)
    needs = _require_str(d, "needs", config_path, label)
    severity = _require_str(d, "severity", config_path, label)
    doc = _require_str(d, "doc", config_path, label)
    needs_pattern = _pop_str(d, "needs_pattern", None, config_path, f"{label}.needs_pattern")
    hunk_match = _pop_str(d, "hunk_match", None, config_path, f"{label}.hunk_match")
    _reject_unknown(d, label, config_path)
    _check_regex(match, config_path, f"{label}.match")
    if needs_pattern is not None:
        _check_regex(needs_pattern, config_path, f"{label}.needs_pattern")
    if hunk_match is not None:
        _check_regex(hunk_match, config_path, f"{label}.hunk_match")
    return TestRule(match=match, needs=needs, severity=severity, doc=doc,
                    needs_pattern=needs_pattern, hunk_match=hunk_match)


# ---------- primitives ----------

def _pop_table(raw: dict, key: str, config_path: Path) -> dict:
    v = raw.pop(key, {})
    if not isinstance(v, dict):
        raise ConfigError(f"{key}: expected a table in {config_path}")
    return dict(v)


def _pop_str(d: dict, key: str, default: str | None, config_path: Path, label: str) -> str | None:
    v = d.pop(key, default)
    if v is not None and not isinstance(v, str):
        raise ConfigError(f"{label}: expected a string, got {type(v).__name__} in {config_path}")
    return v


def _require_str(d: dict, key: str, config_path: Path, label: str) -> str:
    if key not in d:
        raise ConfigError(f"{label}.{key}: required in {config_path}")
    return _pop_str(d, key, None, config_path, f"{label}.{key}")


def _pop_str_list(d: dict, key: str, default: tuple[str, ...], config_path: Path, label: str) -> tuple[str, ...]:
    v = d.pop(key, None)
    if v is None:
        return tuple(default)
    if not isinstance(v, list) or not all(isinstance(x, str) for x in v):
        raise ConfigError(f"{label}: expected a list of strings in {config_path}")
    return tuple(v)


def _pop_opt_str_list(d: dict, key: str, config_path: Path, label: str) -> tuple[str, ...] | None:
    """None when the key is absent; an empty list stays an empty tuple."""
    if key not in d:
        return None
    return _pop_str_list(d, key, (), config_path, label)


def _reject_unknown(d: dict, section: str, config_path: Path) -> None:
    if not d:
        return
    key = next(iter(d))
    dotted = f"{section}.{key}" if section else key
    raise ConfigError(f"unknown key '{dotted}' in {config_path}")


def _check_regex(pattern: str, config_path: Path, label: str) -> None:
    try:
        re.compile(pattern)
    except re.error as e:
        raise ConfigError(f"{label}: invalid regex {pattern!r} in {config_path} ({e})") from e


def _check_choice(value: str, choices: tuple[str, ...], config_path: Path, label: str) -> None:
    if value not in choices:
        raise ConfigError(f"{label}: {value!r} is not one of {', '.join(choices)} in {config_path}")


def initials_of(name: str) -> str:
    """"Ada Lovelace" -> "al". Empty when the name is empty."""
    return "".join(w[0] for w in name.split() if w).lower()


def _resolve_branch_prefix(raw: str, repo_root: Path) -> str:
    """The literal "initials" derives from WORKTREE_BRANCH_PREFIX or `git config user.name`;
    anything else is the prefix itself."""
    if raw != "initials":
        return raw
    env = os.environ.get("WORKTREE_BRANCH_PREFIX")
    if env:
        return env
    r = subprocess.run(["git", "-C", str(repo_root), "config", "user.name"],
                        capture_output=True, text=True, check=False)
    initials = initials_of(r.stdout.strip())
    if not initials:
        raise ConfigError("git.branch_prefix: \"initials\" could not be derived — "
                           "set git config user.name or WORKTREE_BRANCH_PREFIX")
    return initials


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Print a repo's resolved delivery profile.")
    parser.add_argument("--snapshot", action="store_true", help="read effective values without following source comments")
    parser.add_argument("--json", action="store_true", required=True,
                        help="print {\"source\": <file or null>, \"warnings\": [...], \"config\": {...}}")
    parser.add_argument("dir", nargs="?", default=".", help="any path inside the repo")
    args = parser.parse_args(argv)
    try:
        if args.snapshot:
            root = Path(args.dir).resolve()
            for layer, file in _profile_files(root).items():
                boundary = root if layer == "repo" else _profiles_dir().resolve()
                if not file.resolve().is_relative_to(boundary):
                    raise ConfigError("profile outside its root")
        config, files, origins, warnings = _resolve(args.dir, strict=True)
    except ConfigError as e:
        print(f"delivery_config: {e}", file=sys.stderr)
        return 1
    root = find_repo_root(Path(args.dir))
    for file in (() if args.snapshot else files.values()):
        try:
            warnings.extend(source_warnings(file, root))
        except (OSError, UnicodeError) as exc:
            warnings.append(f"{file}: {exc}")
    paths = {layer: str(file) for layer, file in files.items()}
    values = dataclasses.asdict(config)
    for section, fields in values.items():
        for key in fields:
            origins.setdefault(f"{section}.{key}", "default")
    out = {"source": next(iter(paths.values()), None), "files": paths,
           "origins": origins, "warnings": warnings, "config": values}
    print(json.dumps(out, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
