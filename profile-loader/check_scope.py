"""Path evidence for check suggestions. No evaluation of CI expressions or shell input."""
from __future__ import annotations

import posixpath
import re
import shlex
import tomllib
from pathlib import PurePosixPath


def related(scope, cwd, command):
    """Match directory components, including explicit references across package boundaries."""
    if scope == ".":
        return True
    here = PurePosixPath(scope)

    def overlaps(p):
        return p.is_relative_to(here) or here.is_relative_to(p)

    try:
        args = shlex.split(command)
    except ValueError:
        return False
    targets = []
    for i, arg in enumerate(args):
        if arg.startswith("-") or arg.startswith(("/", "http:", "https:")):
            continue
        if i and args[i - 1] == "cd":
            cwd = posixpath.normpath(posixpath.join(cwd, arg))
        elif "/" in arg or (i and args[i - 1] in ("--project", "--dir", "--prefix", "-C")):
            targets.append(PurePosixPath(posixpath.normpath(posixpath.join(cwd, arg))))
    if targets:
        return any(overlaps(target) for target in targets)
    return overlaps(PurePosixPath(cwd))


def ci_trigger(lines):
    """Cite a simple Actions event block. Never infer that a job ran or is required."""
    for i, line in enumerate(lines):
        if not re.match(r"""^['"]?on['"]?:""", line):
            continue
        parts = [line.split(":", 1)[1].strip()]
        for child in lines[i + 1:]:
            text = child.strip()
            if not text or text.startswith("#"):
                continue
            if child == child.lstrip():
                break
            if len(parts) >= 9 or not re.match(r"^(?:[\w-]+:|[-] )", text):
                parts.append("…")
                break
            if text.startswith(("inputs:", "secrets:", "outputs:")):
                break
            parts.append(text)
        summary = " ".join(parts).strip()
        if summary and re.fullmatch(r"""[\w .,'":*/!?_\[\]{}…-]{1,240}""", summary):
            return summary
    return "unknown (inspect workflow)"


def ci_path_scope(trigger, scope):
    """Only a single positive directory filter is unambiguous. Leave other patterns for review."""
    if scope == ".":
        return None
    match = re.fullmatch(r"""(?:pull_request|push): paths: (?:- |\[\s*)['"]?([\w./-]+)/\*\*['"]?\s*\]?""", trigger)
    if not match:
        return None
    target, package = PurePosixPath(match[1]), PurePosixPath(scope)
    if target.is_absolute() or ".." in target.parts:
        return None
    return package.is_relative_to(target) or target.is_relative_to(package)


def tracked_dir(repo, directory):
    """Only show literal directories backed by the index and still present without redirects."""
    if directory == ".":
        return True
    if not re.fullmatch(r"\w[\w.-]*(?:/\w[\w.-]*)*", directory):
        return False
    if not any(f.startswith(directory + "/") for f in repo.tracked):
        return False
    path = repo.root / directory
    try:
        return path.resolve() == path and path.is_dir()
    except (OSError, RuntimeError):
        return False


def preview_run(repo, cmd, cwd, context):
    """Resolve just one literal cd. Never evaluate shell syntax or guess where a chain ends."""
    if not tracked_dir(repo, cwd):
        return None
    if re.match(r"cd\b", cmd):
        move = re.fullmatch(r"cd\s+((?:\./)?[\w.-]+(?:/[\w.-]+)*/?)\s*&&\s*([^&;|<>$`()]+)", cmd)
        if not move or ".." in PurePosixPath(move[1]).parts:
            return None
        target = posixpath.normpath(posixpath.join(cwd, move[1]))
        if not tracked_dir(repo, target):
            return None
        context = context.replace("cwd source=", "start cwd source=")
        cmd, cwd, context = move[2], target, f"{context}, start cwd={cwd}, then cd"
    elif re.search(r"&&\s*cd\b", cmd):
        return None
    return cmd, cwd, context


def ci_runs(lines, preview=False):
    """Simple block-style Actions steps. Retain job and step metadata in either order."""
    # Keep references to the enclosing mappings until their last line. Do not
    # attribute a later step's settings to a previous run.
    root = {}
    stack = [(-1, "", root)]
    runs = []
    for number, line in enumerate(lines, 1):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        indent = len(line) - len(line.lstrip())
        while len(stack) > 1 and indent <= stack[-1][0]:
            stack.pop()
        text = line.strip()
        if text.startswith("- "):
            stack.append((indent, "-", {}))
            indent += 2
            text = text[2:].strip()
        match = re.fullmatch(r"([\w.-]+):(?:\s+(.*))?", text)
        if not match:
            continue
        key, value = match.groups()
        value = (value or "").split(" #", 1)[0].strip()
        parent = stack[-1][2]
        if not value:
            child = {}
            parent[key] = child
            stack.append((indent, key, child))
        elif key == "run":
            if value not in ("|", ">", "|-", ">-"):
                runs.append((number, value, list(stack)))
        elif key in ("working-directory", "GOARCH", "GOOS", "if", "runs-on"):
            quoted = len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"')
            parent[key] = value[1:-1] if quoted else value

    for number, cmd, parents in runs:
        context, cwd, declared = {}, ".", False
        for _, name, block in parents:
            defaults = block.get("defaults", {}).get("run", {})
            declared |= "working-directory" in block or "working-directory" in defaults
            cwd = block.get("working-directory", defaults.get("working-directory", cwd))
            if isinstance(block.get("if"), str):
                context["step if" if name == "-" else "job if"] = block["if"]
            if isinstance(block.get("runs-on"), str):
                context["runs-on"] = block["runs-on"]
            for key in ("GOARCH", "GOOS"):
                val = block.get("env", {}).get(key)
                if isinstance(val, str) and re.fullmatch(r"[\w.-]+", val):
                    context[key] = val
        if preview:
            # Expose the presence of conditions, never the expressions or arbitrary environment values.
            safe = {"GOARCH": {"386", "amd64", "arm", "arm64"}, "GOOS": {"linux", "windows", "darwin"},
                    "runs-on": {"ubuntu-latest", "windows-latest", "macos-latest"}}
            context = {k: v if isinstance(v, str) and v in safe.get(k, ()) else "verify" for k, v in context.items()}
            context["cwd source"] = "declared" if declared else "assumed default"
        if any(not isinstance(value, str) or "secrets." in value for value in context.values()):
            continue
        if not isinstance(cwd, str) or not re.fullmatch(r"[\w./ -]+", cwd):
            continue
        if preview and ".." in PurePosixPath(cwd).parts:
            continue
        cwd = posixpath.normpath(cwd)
        if cwd.startswith("/") or ".." in PurePosixPath(cwd).parts:
            continue
        yield number, cmd, cwd, ", ".join(f"{k}={v}" for k, v in context.items())


def package_evidence(repo, out, preview=None):
    """Report configuration and test layout, without assuming a runnable environment."""
    prefix = "" if repo.scope == "." else repo.scope + "/"
    config = prefix + "pyproject.toml"
    if config not in repo.tracked:
        return
    lines = repo.lines(config)
    try:
        settings = tomllib.loads("\n".join(lines)).get("tool", {}).get("ruff")
    except (ValueError, AttributeError):
        settings = None
    if isinstance(settings, dict):
        line = next((i for i, t in enumerate(lines, 1) if t.strip().startswith("[tool.ruff")), 1)
        origin = f"{config}:{line}"
        extend = settings.get("extend")
        if isinstance(extend, str):
            target = posixpath.normpath(posixpath.join(repo.scope, extend))
            if target in repo.tracked and repo.lines(target):
                origin += f" extends {target}"
                line = next((i for i, t in enumerate(repo.lines(target), 1) if t.strip() == "[tool.ruff]"), None)
                if line:
                    origin += f":{line}"
            else:
                origin += " (unresolved extend)"
        if preview is not None:
            preview["checks"].append(dict(command="ruff check .", source=origin, cwd=repo.scope, kind="layout"))
        out.notes.append(f"Ruff candidate (not proposed or run): ruff check . ({origin}, cwd={repo.scope}).")
    sample = next((f for f in repo.tracked if f.isprintable() and f.startswith(prefix + "tests/") and
                   re.match(r"test_.*\.py$", PurePosixPath(f).name)), None)
    if sample:
        if preview is not None:
            preview["checks"].append(dict(command="pytest tests", source=sample, cwd=repo.scope, kind="layout"))
        out.notes.append(f"Test candidate (not proposed or run): pytest tests ({sample}, cwd={repo.scope}). "
                         "Verify the project runner, plugins and dependencies.")
