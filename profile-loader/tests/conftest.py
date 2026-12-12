import pytest


@pytest.fixture(autouse=True)
def branch_prefix_from_env(monkeypatch):
    """A profile that leaves out `branch_prefix` (default "initials") needs `git config user.name`, which a CI runner or
    a fresh container lacks (with no profile file the defaults need none). A test that checks the derivation deletes
    this variable itself."""
    monkeypatch.setenv("WORKTREE_BRANCH_PREFIX", "zz")
