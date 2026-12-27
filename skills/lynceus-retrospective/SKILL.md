---
name: lynceus-retrospective
description: Review anonymized Lynceus queue outcomes for a repository. Use to investigate pauses, retries, failed checks or possible workflow improvements.
---

# Lynceus Retrospective

Resolve the skill directory symlink before following relative links. The Lynceus installation is two levels above the real skill directory. Confirm it matches the running board before editing.

Follow [the retrospective guide](../../docs/guides/workflow-retrospective.md) in this conversation. Confirm the repository and time window. Use only the read-only MCP `evidence` tool for history. If unavailable, explain how to [connect](../../docs/agent-skills.md) and stop. Never read raw logs or reproduce prompts, tickets or session identifiers.

Answer in the user's language. Define an attempt, show counts with denominators, distinguish observed stops from hypotheses and name missing evidence. With insufficient data, suggest one safe observation instead of guessing. For a confirmed gap, explain what would change on the next task and respect per-key sources. Only an explicitly approved local diff may be applied. Recheck inputs and verify the outcome. On silence or rejection, state that nothing will be applied.

Use the current conversation by default. Only if the user requests a separate session, choose an explicit authorized provider and invoke `guide_retrospective` with `repo` and `provider` once. Never launch another guide from a worker.
