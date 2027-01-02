"""The production isolated snapshot helper. Real linked worktree, no remote."""
from pathlib import Path
import shutil
import subprocess
import sys

from test_detect import git, make_repo

HELPER = Path(__file__).resolve().parents[2] / "src/review_snapshot.py"


def test_feature_checkout_and_byte_identity(tmp_path, monkeypatch):
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    root = make_repo(tmp_path / "main", {"a": "original", ".gitignore": "ignored\n"}, remote=None)
    w = tmp_path / "linked"
    git(root, "worktree", "add", "-qb", "feature", str(w))

    def observe(branch="feature"):
        r = subprocess.run([sys.executable, "-I", "-B", HELPER, tmp_path, "main", "linked", branch, shutil.which("git")],
                           timeout=5, capture_output=True, text=True)
        assert not r.stderr and str(tmp_path) not in r.stdout
        return r.stdout.strip()

    a = w / "a"
    base = observe()
    assert base.startswith(git(w, "rev-parse", "HEAD") + ".") and base.endswith(".clean")
    (root / "a").write_text("different")
    (w / "ignored").write_text("ignored")
    assert observe() == base and not observe("wrong")
    a.write_text("aaa")
    first = observe()
    a.write_text("bbb")
    second = observe()
    git(w, "add", "a")
    third = observe()
    a.write_text("ccc")
    git(root, "config", "core.fsmonitor", "touch PRIVATE")
    git(root, "config", "filter.untrusted.clean", "touch PRIVATE")
    (w / ".gitattributes").write_text("a filter=untrusted")
    fourth = observe()
    assert not (w / "PRIVATE").exists()
    x = w / "extra"
    x.write_text("123")
    fifth = observe()
    x.write_text("456")
    states = {base, first, second, third, fourth, fifth, observe()}
    assert len(states) == 7 and all(s.endswith(".local") for s in states - {base})
    with x.open("wb") as stream:
        stream.truncate(65 * 1024 * 1024)
    assert not observe()
    x.unlink()
    x.symlink_to(root / "a")
    assert not observe()
    x.unlink()
    git(root, "config", "include.path", "../external")
    assert not observe()
