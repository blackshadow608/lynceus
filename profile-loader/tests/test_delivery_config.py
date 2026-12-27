"""Unit tests for skills/setup-delivery-skills/scripts/delivery_config.py."""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
FIXTURES = ROOT / "tests" / "fixtures"
SCRIPT = ROOT / "delivery_config.py"
sys.path.insert(0, str(SCRIPT.parent))

from delivery_config import ConfigError, load, load_with_source  # noqa: E402


def make_repo(tmp_path: Path, toml_text: str | None = None) -> Path:
    tmp_path.mkdir(parents=True, exist_ok=True)
    (tmp_path / ".git").mkdir()
    if toml_text is not None:
        config_dir = tmp_path / "docs" / "agents"
        config_dir.mkdir(parents=True)
        (config_dir / "delivery.toml").write_text(toml_text)
    return tmp_path


# ---------- defaults ----------

def test_missing_file_returns_generic_defaults(tmp_path, monkeypatch):
    monkeypatch.setenv("WORKTREE_BRANCH_PREFIX", "zz")
    repo = make_repo(tmp_path)
    config = load(repo)

    assert config.git.base == "origin/main"
    assert config.git.branch_prefix == "zz"
    assert config.ticket.pattern is None
    assert config.ticket.no_ticket_tags == ("DEV", "FIX")
    assert config.adr.dir == "docs/adr"
    assert config.adr.template is None
    assert config.worktree.parent == ".."
    assert config.worktree.name == "{repo}-{slug}"
    assert config.worktree.link is None      # absent: the worktree helper defaults it
    assert config.worktree.setup is None
    assert config.notes.work == ".claude/work"
    assert config.notes.ask_before_delete == ()
    assert config.prune.cache_dirs == ()
    assert config.prune.keep_in_worktree == ()
    assert config.prune.worktree_remove is None
    assert config.prune.leftovers_hint is None
    assert config.pr.body_spec is None
    assert config.pr.lint is None
    assert config.pr.test_rule == ()


def test_empty_toml_file_is_same_as_missing(tmp_path, monkeypatch):
    monkeypatch.setenv("WORKTREE_BRANCH_PREFIX", "zz")
    empty_text = (FIXTURES / "empty.delivery.toml").read_text()
    repo = make_repo(tmp_path, empty_text)
    assert load(repo) == load(make_repo(tmp_path / "bare"))


def test_an_explicit_empty_worktree_list_is_not_an_absent_one(tmp_path, monkeypatch):
    monkeypatch.setenv("WORKTREE_BRANCH_PREFIX", "zz")
    repo = make_repo(tmp_path, '[worktree]\nlink = []\n')
    config = load(repo)

    assert config.worktree.link == ()        # explicit: link nothing
    assert config.worktree.setup is None     # absent: the worktree helper defaults it


def test_path_outside_any_repo_still_returns_defaults(tmp_path, monkeypatch):
    monkeypatch.setenv("WORKTREE_BRANCH_PREFIX", "zz")
    no_git = tmp_path / "no-git-here"
    no_git.mkdir()
    config = load(no_git)
    assert config.git.base == "origin/main"


def test_finds_config_from_nested_path(tmp_path, monkeypatch):
    monkeypatch.setenv("WORKTREE_BRANCH_PREFIX", "zz")
    repo = make_repo(tmp_path, '[git]\nbase = "origin/develop"\n')
    nested = repo / "a" / "b" / "c"
    nested.mkdir(parents=True)
    config = load(nested)
    assert config.git.base == "origin/develop"


# ---------- override with the shop fixture ----------

def test_shop_fixture_round_trips(tmp_path, monkeypatch):
    monkeypatch.setenv("WORKTREE_BRANCH_PREFIX", "me")
    toml_text = (FIXTURES / "shop.delivery.toml").read_text()
    repo = make_repo(tmp_path, toml_text)
    config = load(repo)

    assert config.git.base == "origin/master"
    assert config.git.branch_prefix == "me"
    assert config.ticket.pattern == r"ABC-\d+"
    assert config.ticket.no_ticket_tags == ("DEV", "FIX")
    assert config.adr.dir == "docs/adr"
    assert config.adr.template == "docs/agents/adr-template.md"
    assert config.worktree.parent == ".."
    assert config.worktree.name == "{repo}-{slug}"
    assert config.worktree.link == (".claude", ".envrc", ".python-version")
    assert config.worktree.setup == ("direnv allow", "uv sync --all-extras")
    assert config.notes.work == ".claude/work"
    assert config.notes.ask_before_delete == (".claude/drafts", ".claude/runbooks", ".grill-context")
    assert config.prune.cache_dirs == (".pytest_cache", ".ruff_cache", "tasks/etl/target",
                                        "tasks/etl/logs", ".out")
    assert config.prune.keep_in_worktree == (".venv",)
    assert config.prune.worktree_remove == "scripts/new-worktree.sh --remove {name}"
    assert config.prune.leftovers_hint == "docs/agents/delivery-lifecycle.md"
    assert config.pr.body_spec == "docs/agents/pr-body.md"
    assert config.pr.lint == "uv run --extra dev ruff check"
    assert config.pr.lint_match == r"^(dags|tasks|utils)/.*\.py$"
    assert len(config.pr.test_rule) == 4
    assert config.pr.test_rule[0].match == r"^tasks/etl[^/]*/models/.*\.sql$"
    assert config.pr.test_rule[0].needs == "schema.yml or tests/*.sql"
    assert config.pr.test_rule[0].needs_pattern == r"^tasks/etl[^/]*/(models/.*\.ya?ml|tests/.*\.sql)$"
    assert config.pr.test_rule[0].severity == "FAIL"
    assert config.pr.test_rule[0].doc == "docs/agents/data-quality.md"
    assert config.pr.test_rule[1].match == r"^dags/.*\.py$"
    assert config.pr.test_rule[1].severity == "WARN"
    assert config.pr.test_rule[1].needs_pattern is None
    assert config.pr.test_rule[1].hunk_match == r">>|\bchain\(|trigger_rule"
    assert config.pr.test_rule[0].hunk_match is None


def test_invalid_hunk_match_regex_errors(tmp_path):
    repo = make_repo(tmp_path, '''
[[pr.test_rule]]
match = "^a$"
needs = "x"
severity = "FAIL"
doc = "d"
hunk_match = "([unclosed"
''')
    with pytest.raises(ConfigError, match=r"pr\.test_rule\[0\]\.hunk_match"):
        load(repo)


# ---------- unknown keys ----------

def test_unknown_top_level_key_errors_naming_it(tmp_path):
    repo = make_repo(tmp_path, '[bogus]\nx = 1\n')
    with pytest.raises(ConfigError, match="bogus"):
        load(repo)


def test_unknown_key_within_section_errors_dotted(tmp_path):
    repo = make_repo(tmp_path, '[git]\nbase = "origin/main"\nbogus = "y"\n')
    with pytest.raises(ConfigError, match=r"git\.bogus"):
        load(repo)


def test_unknown_key_within_test_rule_errors(tmp_path):
    repo = make_repo(tmp_path, '''
[[pr.test_rule]]
match = "^a$"
needs = "x"
severity = "FAIL"
doc = "d"
bogus = "y"
''')
    with pytest.raises(ConfigError, match=r"pr\.test_rule\[0\]\.bogus"):
        load(repo)


def test_test_rule_missing_required_key_errors(tmp_path):
    repo = make_repo(tmp_path, '''
[[pr.test_rule]]
match = "^a$"
needs = "x"
severity = "FAIL"
''')
    with pytest.raises(ConfigError, match=r"pr\.test_rule\[0\]\.doc"):
        load(repo)


# ---------- type errors ----------

def test_wrong_type_errors(tmp_path):
    repo = make_repo(tmp_path, '[git]\nbase = 7\n')
    with pytest.raises(ConfigError, match="git.base"):
        load(repo)


def test_section_must_be_a_table(tmp_path):
    repo = make_repo(tmp_path, 'git = "not a table"\n')
    with pytest.raises(ConfigError, match="git"):
        load(repo)


# ---------- regex validation ----------

def test_valid_ticket_pattern_compiles(tmp_path):
    repo = make_repo(tmp_path, '[ticket]\npattern = "ABC-\\\\d+"\n')
    config = load(repo)
    assert config.ticket.pattern == r"ABC-\d+"


def test_invalid_ticket_pattern_errors(tmp_path):
    repo = make_repo(tmp_path, '[ticket]\npattern = "ABC-\\\\d+("\n')
    with pytest.raises(ConfigError, match="ticket.pattern"):
        load(repo)


def test_invalid_test_rule_match_errors(tmp_path):
    repo = make_repo(tmp_path, '''
[[pr.test_rule]]
match = "("
needs = "x"
severity = "FAIL"
doc = "d"
''')
    with pytest.raises(ConfigError, match=r"pr\.test_rule\[0\]\.match"):
        load(repo)


# ---------- branch_prefix resolution ----------

def test_branch_prefix_literal_used_verbatim_even_with_env_set(tmp_path, monkeypatch):
    monkeypatch.setenv("WORKTREE_BRANCH_PREFIX", "zz")
    repo = make_repo(tmp_path, '[git]\nbranch_prefix = "me-"\n')
    config = load(repo)
    assert config.git.branch_prefix == "me-"


def test_branch_prefix_initials_prefers_env_over_git_config(tmp_path, monkeypatch):
    monkeypatch.setenv("WORKTREE_BRANCH_PREFIX", "zz")
    repo = make_repo(tmp_path)
    config = load(repo)
    assert config.git.branch_prefix == "zz"


def test_branch_prefix_initials_derives_from_git_config_user_name(tmp_path, monkeypatch):
    monkeypatch.delenv("WORKTREE_BRANCH_PREFIX", raising=False)
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    subprocess.run(["git", "-C", str(tmp_path), "config", "user.name", "Ada Lovelace"], check=True)
    config = load(tmp_path)
    assert config.git.branch_prefix == "al"


@pytest.fixture
def repo_with_no_git_identity(tmp_path, monkeypatch):
    """A git repo on a machine with no `git config user.name` and no WORKTREE_BRANCH_PREFIX (a fresh install)."""
    monkeypatch.delenv("WORKTREE_BRANCH_PREFIX", raising=False)
    empty = tmp_path / "empty.gitconfig"
    empty.write_text("")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(empty))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    repo = tmp_path / "repo"
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    return repo


def test_branch_prefix_initials_raises_when_undeterminable(repo_with_no_git_identity):
    repo = repo_with_no_git_identity
    # A profile that leaves `branch_prefix` out asks for the initials: with no name to derive them from, an error.
    (repo / "docs" / "agents").mkdir(parents=True)
    (repo / "docs" / "agents" / "delivery.toml").write_text('[git]\nbase = "main"\n')
    with pytest.raises(ConfigError, match="branch_prefix"):
        load(repo)


def test_no_profile_and_no_git_user_name_gives_the_defaults_with_no_prefix(repo_with_no_git_identity):
    config, source = load_with_source(repo_with_no_git_identity)
    assert source is None
    assert config.git.branch_prefix == ""


def test_invalid_needs_pattern_errors(tmp_path):
    repo = make_repo(tmp_path, """
[[pr.test_rule]]
match = "a"
needs = "a test"
needs_pattern = "([unclosed"
severity = "FAIL"
doc = "docs/x.md"
""")
    with pytest.raises(ConfigError, match=r"pr\.test_rule\[0\]\.needs_pattern"):
        load(repo)


def test_invalid_lint_match_errors(tmp_path):
    repo = make_repo(tmp_path, '[pr]\nlint_match = "([unclosed"\n')
    with pytest.raises(ConfigError, match=r"pr\.lint_match"):
        load(repo)


def test_no_toml_parser_is_only_a_problem_when_a_config_exists(tmp_path, monkeypatch):
    """The system python may be older than 3.11."""
    import delivery_config

    monkeypatch.setattr(delivery_config, "tomllib", None)
    assert load(make_repo(tmp_path / "bare")).git.base == "origin/main"
    with pytest.raises(ConfigError, match="Python 3.11"):
        load(make_repo(tmp_path / "configured", '[git]\nbase = "origin/master"\n'))


# ---------- profile lookup: repo keys, then profiles/<repo>.toml, then defaults ----------

def git_repo(path: Path) -> Path:
    subprocess.run(["git", "init", "-q", "-b", "main", str(path)], check=True)
    subprocess.run(["git", "-C", str(path), "commit", "-q", "--allow-empty", "-m", "init"],
                   check=True, env={**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t",
                                    "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"})
    return path


@pytest.fixture
def profiles(tmp_path, monkeypatch):
    monkeypatch.setenv("WORKTREE_BRANCH_PREFIX", "zz")
    monkeypatch.delenv("DELIVERY_CONFIG", raising=False)
    d = tmp_path / "profiles"
    d.mkdir()
    monkeypatch.setenv("DELIVERY_PROFILES", str(d))
    return d


def test_repo_own_file_beats_the_profiles_folder(tmp_path, profiles):
    repo = make_repo(tmp_path / "shop", '[git]\nbase = "origin/own"\n')
    (profiles / "shop.toml").write_text('[git]\nbase = "origin/profile"\n')
    config, source = load_with_source(repo)
    assert config.git.base == "origin/own"
    assert source == repo.resolve() / "docs" / "agents" / "delivery.toml"


def test_profiles_folder_fills_in_when_the_repo_has_no_file(tmp_path, profiles):
    repo = make_repo(tmp_path / "shop")
    (profiles / "shop.toml").write_text('[git]\nbase = "origin/profile"\n')
    config, source = load_with_source(repo)
    assert config.git.base == "origin/profile"
    assert source == profiles / "shop.toml"


def test_no_file_anywhere_gives_defaults_and_no_source(tmp_path, profiles):
    config, source = load_with_source(make_repo(tmp_path / "shop"))
    assert config.git.base == "origin/main"
    assert source is None


def test_a_worktree_finds_the_profile_of_its_main_repo(tmp_path, profiles):
    main = git_repo(tmp_path / "shop")
    tree = tmp_path / "shop-some-feature"
    subprocess.run(["git", "-C", str(main), "worktree", "add", "-q", "-b", "me-x", str(tree)], check=True)
    (profiles / "shop.toml").write_text('[git]\nbase = "origin/profile"\n')
    config, source = load_with_source(tree / ".")
    assert config.git.base == "origin/profile"
    assert source == profiles / "shop.toml"


def test_delivery_config_beats_both(tmp_path, profiles, monkeypatch):
    repo = make_repo(tmp_path / "shop", '[git]\nbase = "origin/own"\n')
    (profiles / "shop.toml").write_text('[git]\nbase = "origin/profile"\n')
    override = tmp_path / "override.toml"
    override.write_text('[git]\nbase = "origin/override"\n')
    monkeypatch.setenv("DELIVERY_CONFIG", str(override))
    config, source = load_with_source(repo)
    assert config.git.base == "origin/override"
    assert source == override


def test_json_prints_the_resolved_config_and_its_source(tmp_path, profiles):
    repo = make_repo(tmp_path / "shop")
    (profiles / "shop.toml").write_text((FIXTURES / "shop.delivery.toml").read_text())
    r = subprocess.run([sys.executable, str(SCRIPT), "--json", str(repo)],
                       capture_output=True, text=True, check=True)
    out = json.loads(r.stdout)
    assert out["source"] == str(profiles / "shop.toml")
    assert out["config"]["git"]["base"] == "origin/master"
    assert out["config"]["worktree"]["link"] == [".claude", ".envrc", ".python-version"]
    assert out["config"]["pr"]["test_rule"][0]["severity"] == "FAIL"


def test_json_with_defaults_has_a_null_source(tmp_path, profiles):
    r = subprocess.run([sys.executable, str(SCRIPT), "--json", str(make_repo(tmp_path / "shop"))],
                       capture_output=True, text=True, check=True)
    out = json.loads(r.stdout)
    assert out["source"] is None
    assert out["config"]["git"]["base"] == "origin/main"


def test_json_reports_a_bad_profile_on_stderr(tmp_path, profiles):
    repo = make_repo(tmp_path / "shop", '[bogus]\nx = 1\n')
    r = subprocess.run([sys.executable, str(SCRIPT), "--json", str(repo)],
                       capture_output=True, text=True)
    assert r.returncode == 1
    assert "bogus" in r.stderr


# ---------- flow sections: checks, review, deliver, monitor, done ----------

FLOW_TOML = '''
[checks]
run = ["uv run pytest", "ruff check ."]

[review]
pr = "/prepare-pr"

[deliver]
merge = "agent"
method = "squash"
doc = "docs/agents/delivery-lifecycle.md"

[monitor]
success = "the 06:00 run of dag_x is green"
tools = ["cron", "gh run list"]
doc = "docs/agents/monitor.md"

[done]
steps = ["/prune", "backlog task edit {id} -s Done"]
'''


def test_flow_sections_default_in_a_bare_repo(tmp_path):
    config = load(make_repo(tmp_path))

    assert config.checks.run == ()
    assert config.review.pr is None
    assert config.deliver.merge == "me"
    assert config.deliver.method is None
    assert config.deliver.doc is None
    assert config.monitor.success == "the first production run after the merge succeeded"
    assert config.monitor.tools == ()
    assert config.monitor.doc is None
    assert config.done.steps == ()


def test_flow_sections_parse_every_key(tmp_path):
    config = load(make_repo(tmp_path, FLOW_TOML))

    assert config.checks.run == ("uv run pytest", "ruff check .")
    assert config.review.pr == "/prepare-pr"
    assert config.deliver.merge == "agent"
    assert config.deliver.method == "squash"
    assert config.deliver.doc == "docs/agents/delivery-lifecycle.md"
    assert config.monitor.success == "the 06:00 run of dag_x is green"
    assert config.monitor.tools == ("cron", "gh run list")
    assert config.monitor.doc == "docs/agents/monitor.md"
    assert config.done.steps == ("/prune", "backlog task edit {id} -s Done")


def test_empty_review_pr_means_no_pr(tmp_path):
    config = load(make_repo(tmp_path, '[review]\npr = ""\n'))
    assert config.review.pr is None


@pytest.mark.parametrize("method", ["squash", "merge", "local"])
def test_every_deliver_method_is_accepted(tmp_path, method):
    config = load(make_repo(tmp_path, f'[deliver]\nmethod = "{method}"\n'))
    assert config.deliver.method == method


def test_bad_deliver_merge_errors(tmp_path):
    repo = make_repo(tmp_path, '[deliver]\nmerge = "robot"\n')
    with pytest.raises(ConfigError, match=r"deliver\.merge.*me, agent"):
        load(repo)


def test_bad_deliver_method_errors(tmp_path):
    repo = make_repo(tmp_path, '[deliver]\nmethod = "rebase"\n')
    with pytest.raises(ConfigError, match=r"deliver\.method.*squash, merge, local"):
        load(repo)


@pytest.mark.parametrize("section", ["checks", "review", "deliver", "monitor", "done"])
def test_unknown_key_in_flow_section_errors_dotted(tmp_path, section):
    repo = make_repo(tmp_path, f'[{section}]\nbogus = "y"\n')
    with pytest.raises(ConfigError, match=rf"{section}\.bogus"):
        load(repo)


@pytest.mark.parametrize("toml_text, label", [
    ('[checks]\nrun = "pytest"\n', "checks.run"),
    ('[review]\npr = 3\n', "review.pr"),
    ('[monitor]\ntools = [1]\n', "monitor.tools"),
    ('[monitor]\nsuccess = true\n', "monitor.success"),
    ('[done]\nsteps = "prune"\n', "done.steps"),
    ('[deliver]\ndoc = 1\n', "deliver.doc"),
])
def test_wrong_type_in_flow_section_errors(tmp_path, toml_text, label):
    with pytest.raises(ConfigError, match=label.replace(".", r"\.")):
        load(make_repo(tmp_path, toml_text))


def test_json_prints_the_flow_sections(tmp_path, profiles):
    repo = make_repo(tmp_path / "shop", FLOW_TOML)
    r = subprocess.run([sys.executable, str(SCRIPT), "--json", str(repo)],
                       capture_output=True, text=True, check=True)
    config = json.loads(r.stdout)["config"]
    assert config["checks"] == {"run": ["uv run pytest", "ruff check ."]}
    assert config["deliver"]["method"] == "squash"
    assert config["done"]["steps"][0] == "/prune"


# ---------- --json warnings: stale `# source:` comments ----------

def json_out(repo: Path) -> dict:
    r = subprocess.run([sys.executable, str(SCRIPT), "--json", str(repo)],
                       capture_output=True, text=True, check=True)
    return json.loads(r.stdout)


SOURCED = '[git]\n# source: RULES.md:2 "squash-merged"\nbase = "origin/main"\n'


def test_json_warnings_empty_for_a_clean_profile(tmp_path, profiles):
    repo = make_repo(tmp_path / "shop", SOURCED)
    (repo / "RULES.md").write_text("# Rules\nOne PR, squash-merged.\n")
    assert json_out(repo)["warnings"] == []


def test_json_warnings_for_a_moved_line(tmp_path, profiles):
    repo = make_repo(tmp_path / "shop", SOURCED)
    (repo / "RULES.md").write_text("# Rules\nintro\nOne PR, squash-merged.\n")
    [warning] = json_out(repo)["warnings"]
    assert "RULES.md:2" in warning and "now at line 3" in warning


def test_json_warnings_for_a_changed_line(tmp_path, profiles):
    repo = make_repo(tmp_path / "shop", SOURCED)
    (repo / "RULES.md").write_text("# Rules\nOne PR, rebased.\n")
    [warning] = json_out(repo)["warnings"]
    assert "not in the file" in warning


def test_json_warnings_for_a_gone_file(tmp_path, profiles):
    repo = make_repo(tmp_path / "shop", SOURCED)
    [warning] = json_out(repo)["warnings"]
    assert "file is gone" in warning


def test_json_warnings_accept_a_line_range(tmp_path, profiles):
    repo = make_repo(tmp_path / "shop",
                     '# source: RULES.md:2-3 "no human approval"\n[git]\nbase = "origin/main"\n')
    (repo / "RULES.md").write_text("# Rules\nMerge gate: CI green.\nNo human approval.\n".replace("No", "no"))
    assert json_out(repo)["warnings"] == []


def test_json_warnings_empty_without_a_profile(tmp_path, profiles):
    assert json_out(make_repo(tmp_path / "shop"))["warnings"] == []


def test_no_toml_parser_uses_defaults_and_a_note_for_a_profiles_folder(tmp_path, profiles, monkeypatch, capsys):
    import delivery_config

    monkeypatch.setattr(delivery_config, "tomllib", None)
    repo = make_repo(tmp_path / "shop")
    (profiles / "shop.toml").write_text('[git]\nbase = "origin/profile"\n')
    config, source = load_with_source(repo)
    assert config.git.base == "origin/main"
    assert source is None
    err = capsys.readouterr().err
    assert err.count("\n") == 1 and "Python 3.11" in err and "shop.toml" in err


def test_no_toml_parser_still_raises_for_the_repo_own_file(tmp_path, profiles, monkeypatch):
    import delivery_config

    monkeypatch.setattr(delivery_config, "tomllib", None)
    (profiles / "shop.toml").write_text('[git]\nbase = "origin/profile"\n')
    with pytest.raises(ConfigError, match="Python 3.11"):
        load(make_repo(tmp_path / "shop", '[git]\nbase = "origin/own"\n'))


def test_no_toml_parser_still_raises_for_delivery_config(tmp_path, profiles, monkeypatch):
    import delivery_config

    monkeypatch.setattr(delivery_config, "tomllib", None)
    (profiles / "shop.toml").write_text('[git]\nbase = "origin/profile"\n')
    monkeypatch.setenv("DELIVERY_CONFIG", str(profiles / "shop.toml"))
    with pytest.raises(ConfigError, match="Python 3.11"):
        load(make_repo(tmp_path / "shop"))


# ---------- source_warnings: wrapped quotes, bad ranges, unreadable comments ----------

def warnings_for(tmp_path: Path, comment: str, rules: str) -> list[str]:
    from delivery_config import source_warnings

    repo = tmp_path / "shop"
    repo.mkdir()
    (repo / "RULES.md").write_text(rules)
    profile = repo / "profile.toml"
    profile.write_text(f'[git]\n{comment}\nbase = "origin/main"\n')
    return source_warnings(profile, repo)


def test_a_quote_wrapped_across_lines_in_a_range_holds(tmp_path):
    assert warnings_for(tmp_path, '# source: RULES.md:2-3 "foo bar"', "x\nfoo\nbar\n") == []


def test_a_quote_wrapped_across_lines_is_found_when_it_moved(tmp_path):
    [warning] = warnings_for(tmp_path, '# source: RULES.md:2-3 "foo bar"', "x\ny\nz\nfoo\nbar\n")
    assert "now at line 4" in warning


def test_line_zero_is_a_bad_source_comment(tmp_path):
    [warning] = warnings_for(tmp_path, '# source: RULES.md:0 "foo"', "foo\n")
    assert "bad source comment" in warning and "line changed" not in warning


def test_a_reversed_range_is_a_bad_source_comment(tmp_path):
    [warning] = warnings_for(tmp_path, '# source: RULES.md:5-3 "foo"', "foo\n" * 6)
    assert "bad source comment" in warning and "line changed" not in warning


@pytest.mark.parametrize("comment", [
    '# source: RULES.md:1 foo',
    '# source: RULES.md:1 "foo',
    '# source: RULES.md 1 "foo"',
])
def test_a_malformed_source_comment_gives_a_warning(tmp_path, comment):
    [warning] = warnings_for(tmp_path, comment, "foo\n")
    assert "unreadable source comment" in warning and "profile.toml:2" in warning


def test_a_source_comment_after_a_value_gives_a_warning(tmp_path):
    from delivery_config import source_warnings

    profile = tmp_path / "profile.toml"
    profile.write_text('[git]\nbase = "origin/main"   # source: RULES.md:1 "foo"\n')
    [warning] = source_warnings(profile, tmp_path)
    assert "unreadable source comment" in warning and "profile.toml:2" in warning


def test_prose_naming_the_source_syntax_is_not_a_warning(tmp_path):
    from delivery_config import source_warnings

    profile = tmp_path / "profile.toml"
    profile.write_text('# `# source:` = the repo rule a value was copied from.\n[git]\nbase = "origin/main"\n')
    assert source_warnings(profile, tmp_path) == []


# ---------- the repo's own profile: docs/agents/delivery.toml of Lynceus ----------

OWN_PROFILE = ROOT.parent / "docs" / "agents" / "delivery.toml"


def test_own_profile_is_read_first_and_is_not_stale(monkeypatch):
    from delivery_config import find_repo_root, source_warnings

    monkeypatch.delenv("DELIVERY_CONFIG", raising=False)
    monkeypatch.setenv("DELIVERY_PROFILES", str(ROOT / "no-such-profiles"))
    config, source = load_with_source(ROOT)
    assert source == OWN_PROFILE.resolve()
    assert config.git.base == "main"
    assert source_warnings(source, find_repo_root(ROOT)) == []


# ---------- strict loading: a check must read the profile it reports ----------

def test_strict_load_raises_for_a_profiles_folder_without_tomllib(tmp_path, profiles, monkeypatch):
    import delivery_config

    monkeypatch.setattr(delivery_config, "tomllib", None)
    (profiles / "shop.toml").write_text('[git]\nbase = "origin/profile"\n')
    repo = make_repo(tmp_path / "shop")
    with pytest.raises(ConfigError, match="Python 3.11"):
        load_with_source(repo, strict=True)
    assert load_with_source(repo)[1] is None


def test_strict_load_without_tomllib_is_fine_when_no_profile_exists(tmp_path, profiles, monkeypatch):
    import delivery_config

    monkeypatch.setattr(delivery_config, "tomllib", None)
    assert load_with_source(make_repo(tmp_path / "shop"), strict=True)[1] is None


def test_json_without_tomllib_fails_for_a_profiles_folder(tmp_path, profiles, monkeypatch, capsys):
    import delivery_config

    monkeypatch.setattr(delivery_config, "tomllib", None)
    (profiles / "shop.toml").write_text('[git]\nbase = "origin/profile"\n')
    repo = make_repo(tmp_path / "shop")
    assert delivery_config.main(["--json", str(repo)]) == 1
    assert "Python 3.11" in capsys.readouterr().err


def test_an_empty_source_quote_is_a_bad_source_comment(tmp_path):
    [warning] = warnings_for(tmp_path, '# source: RULES.md:1 ""', "foo\n")
    assert "the quote is empty" in warning


def test_key_inheritance_preserves_explicit_empty_values_and_whole_arrays(tmp_path, profiles):
    repo = make_repo(tmp_path / "mix", '[git]\nbranch_prefix = ""\n[checks]\nrun = []\n'
                     '[review]\npr = ""\n[monitor]\ntools = ["server"]\n')
    (profiles / "mix.toml").write_text('[git]\nbase = "main"\nbranch_prefix = "local"\n'
                                       '[checks]\nrun = ["old"]\n[review]\npr = "open"\n'
                                       '[monitor]\ntools = ["local"]\nsuccess = "ready"\n')
    cfg = load(repo)
    assert cfg.git.base == "main" and cfg.git.branch_prefix == ""
    assert cfg.checks.run == () and cfg.review.pr is None
    assert cfg.monitor.tools == ("server",) and cfg.monitor.success == "ready"


@pytest.mark.parametrize("bad", ['[checks', '[checks]\nrun = "bad"', 'wrong = true'])
def test_bad_local_file_cannot_disable_repo_checks(tmp_path, profiles, bad):
    repo = make_repo(tmp_path / "mix", '[checks]\nrun = ["required"]\n')
    (profiles / "mix.toml").write_text(bad)
    out = json.loads(subprocess.check_output([sys.executable, SCRIPT, "--json", repo]))
    assert out["config"]["checks"]["run"] == ["required"]
    assert out["origins"]["checks.run"] == "repo"
    assert "Ignored local profile" in out["warnings"][0]


def test_worktree_inherits_main_checkout_local_keys(tmp_path, profiles):
    repo = git_repo(tmp_path / "app")
    tree = tmp_path / "app-feature"
    subprocess.run(["git", "-C", str(repo), "worktree", "add", "--detach", str(tree)], check=True)
    (tree / "docs/agents").mkdir(parents=True)
    (tree / "docs/agents/delivery.toml").write_text('[git]\nbase = "main"\n')
    (profiles / "app.toml").write_text('[git]\nbranch_prefix = "local"\n')
    cfg = load(tree)
    assert cfg.git.base == "main" and cfg.git.branch_prefix == "local"
