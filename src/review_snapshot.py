"""Bounded content snapshot. No Git status, diff, filters, hooks, user configuration or code output."""
import hashlib
import resource
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile


def check(ok):
    if not ok:
        raise ValueError()


def read_small(p):
    check(not p.is_symlink() and p.is_file() and p.stat().st_nlink == 1 and p.stat().st_size <= 4096)
    return p.read_text().strip()


def snapshot(root, repo, folder, branch, executable):
    root = Path(root).resolve(strict=True)
    main, tree = root / repo, root / folder
    for p in (tree, main, main / ".git"):
        check(p.parent in (root, main) and p.resolve(strict=True) == p and p.is_dir())
    common = main / ".git"
    admin = common
    if tree != main:
        # Only a registered, reciprocal worktree of this specific checkout.
        ptr = read_small(tree / ".git")
        check(ptr.startswith("gitdir: "))
        admin = Path(ptr[8:])
        check(admin.parent == common / "worktrees" and admin.resolve(strict=True) == admin)
        check(read_small(admin / "commondir") == "../..")
        check(read_small(admin / "gitdir") == str(tree / ".git"))
    else:
        check(not branch)
    for p in (admin / "HEAD", admin / "index", common / "config", common / "objects", common / "refs"):
        check(not p.is_symlink())
    # Do not let repository configuration redirect reads through includes,
    # alternates, on-disk links or a different worktree/index.
    for p in (common / "info", common / "info/exclude", common / "objects/info",
              common / "packed-refs", common / "refs/heads"):
        check(not p.is_symlink())
    for p in (common / "objects/info/alternates", common / "objects/info/http-alternates", admin / "config.worktree"):
        check(not os.path.lexists(p))
    cfg = common / "config"
    check(cfg.is_file() and cfg.stat().st_nlink == 1 and cfg.stat().st_size <= 256 * 1024)
    check(not re.search(rb"(?im)^\s*(?:\[\s*include|worktree\s*=)", cfg.read_bytes()))
    head = read_small(admin / "HEAD")
    check(head.startswith("ref: refs/heads/") and (not branch or head == "ref: refs/heads/" + branch))
    ref = common
    for part in head[5:].split("/"):
        check(part not in ("", ".", ".."))
        ref = ref / part
        check(not ref.is_symlink())
    # No status, diff, external text conversion or clean filter.
    env = dict(PATH=os.environ["PATH"], LC_ALL="C", GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1",
               GIT_OPTIONAL_LOCKS="0", GIT_NO_LAZY_FETCH="1", GIT_ALLOW_PROTOCOL="", GIT_TERMINAL_PROMPT="0")
    def git(*args):
        with tempfile.TemporaryFile() as output:
            subprocess.run([executable, "--no-pager", "--no-replace-objects", "--git-dir=" + str(admin),
                            "--work-tree=" + str(tree), "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
                            "-c", "core.excludesFile=/dev/null", "-c", "core.untrackedCache=false", *args],
                           cwd=tree, env=env, stdin=subprocess.DEVNULL, stdout=output,
                           stderr=subprocess.DEVNULL, timeout=1.5, check=True)
            check(output.tell() <= 2_000_000)
            output.seek(0)
            return output.read()
    sha = git("rev-parse", "--verify", "HEAD").strip()
    check(re.fullmatch(rb"[0-9a-f]{40}(?:[0-9a-f]{24})?", sha))
    # A GitHub head covers committed bytes only. Compare the index with the
    # tree and hash raw blobs without running clean/smudge filters.
    committed = {}
    tree_list = git("ls-tree", "-rz", "--full-tree", "HEAD").split(b"\0")
    check(len(tree_list) <= 8001 and not tree_list[-1])
    for entry in tree_list[:-1]:
        meta, name = entry.split(b"\t", 1)
        committed[name] = meta.replace(b" blob ", b" ")
    clean = True
    h = hashlib.sha256()
    def add(data):
        h.update(len(data).to_bytes(8, "big"))
        h.update(data)
    for part in (repo, folder, head, str(admin.stat().st_ino), str(tree.stat().st_ino)):
        add(os.fsencode(part))
    add(sha)
    entries = git("ls-files", "-v", "-z", "--stage", "--cached", "--others", "--exclude-standard").split(b"\0")
    check(len(entries) <= 8001 and not entries[-1])
    budget = 64 * 1024 * 1024
    for entry in entries[:-1]:
        add(entry)
        if entry.startswith(b"? "):
            name = entry[2:]
            clean = False
        else:
            meta, name = entry.split(b"\t", 1)
            check(re.fullmatch(rb"H 100(?:644|755) [0-9a-f]{40,64} 0", meta))
            clean &= committed.pop(name, None) == meta[2:-2]
        parts = name.split(b"/")
        check(all(p not in (b"", b".", b"..", b".git") for p in parts))
        # Never follow a changed ancestor, a link to a secret, a FIFO or a device.
        fd = os.open(tree, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            for part in parts[:-1]:
                child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                os.close(fd)
                fd = child
            before = os.stat(parts[-1], dir_fd=fd, follow_symlinks=False)
            check(stat.S_ISREG(before.st_mode) and before.st_nlink == 1 and before.st_size <= budget)
            with os.fdopen(os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd), "rb") as stream:
                info = os.fstat(stream.fileno())
                check(os.path.samestat(before, info) and info.st_size <= budget)
                data = stream.read(info.st_size + 1)
                check(len(data) == info.st_size and os.fstat(stream.fileno()).st_ctime_ns == before.st_ctime_ns)
                budget -= len(data)
                add(b"x" if info.st_mode & 0o111 else b"f")
                add(data)
                if clean:
                    blob = hashlib.new("sha1" if len(sha) == 40 else "sha256", b"blob %d\0" % len(data))
                    blob.update(data)
                    mode = b"100755" if info.st_mode & 0o111 else b"100644"
                    clean = meta[2:-2] == mode + b" " + blob.hexdigest().encode()
        except FileNotFoundError:
            clean = False
            check(not entry.startswith(b"? "))
            add(b"missing")
        finally:
            os.close(fd)
    return sha.decode() + "." + h.hexdigest() + (".clean" if clean and not committed else ".local")


if __name__ == "__main__":
    try:
        resource.setrlimit(resource.RLIMIT_FSIZE, (2_000_000, 2_000_000))
        first = snapshot(*sys.argv[1:])
        check(first == snapshot(*sys.argv[1:]))
        print(first)
    except Exception:
        sys.exit(1)
