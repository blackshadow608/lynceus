"""Read only the requested project decisions. Never return the config contents."""
import sys
import tomllib


def decision(project):
    if not isinstance(project, dict):
        return "invalid"
    if "trust_level" not in project:
        return "unknown"
    level = project["trust_level"]
    if not isinstance(level, str):
        return "invalid"
    return "trusted" if level == "trusted" else "declined"


try:
    with open(sys.argv[1], "rb") as stream:
        projects = tomllib.load(stream).get("projects", {})
except (OSError, ValueError):
    # A working parser read an invalid document. Trying another Python won't help.
    print("invalid")
    sys.exit(0)

if isinstance(projects, dict):
    # A refusal under either the requested name or a real path wins.
    answers = {decision(projects.get(folder, {})) for folder in sys.argv[2:]}
    print(next(value for value in ("declined", "invalid", "trusted", "unknown") if value in answers))
else:
    print("invalid")
