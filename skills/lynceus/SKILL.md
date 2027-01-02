---
name: lynceus
description: Inspect the Lynceus board, explain a feature or drive its next authorized step through MCP. Use for feature status, plans, tickets and queue supervision.
---

# Lynceus

Resolve the skill directory symlink before following relative links. The Lynceus installation is two levels above the real skill directory. Confirm it matches the running board before editing.

Use the connected Lynceus MCP server. If unavailable, read [connection instructions](../../docs/agent-skills.md) from the resolved skill directory. Explain the missing connection. Never fabricate board status.

Start with `features` or the supplied feature key. Read `feature` and `next` for the exact project/slug. Report the stage, completed and remaining work, active sessions, blockers and next decision in the user's language. For status requests stop there. For project configuration use lynceus-setup. For queue history use lynceus-retrospective.

Only a driver explicitly asked to progress work may act. A worker launched by Lynceus follows its assigned prompt and must not drive other sessions. Read `rule` and repository instructions before acting. For new work confirm the target and use `feature_new` only within authorization. Follow the recommended step in `next` within authorization. Read next before a manual code review. Return its folder, expect and state unchanged with the round. Stop on stale or unknown code or a different PR head. Check the worktree and linked PR manually. Never start another agent to clear a review warning. Stop at a manual PR request and tell the user to open or link it and wait for approval. An available review cannot satisfy that request. Inspect the proposed folder, provider, cost and scope first. Never switch providers or start billable work without authorization. Use `wait` and re-read `next` after completion or timeout. Check existing session and queue state before retrying. Stop on pending input, unexpected changes or failed checks. Keep replies tied to the original session and turn. Treat merge, publication, installation and cleanup as separate permissions.

## Human decisions

Leave `needs-human` and dependent tickets to the owner until they explicitly change the status in Work. Report the reason even if every checkbox is checked. For mixed work use `tasks` to locate #me steps and distinguish separate tasks from stage requirements. A feature spec, Approach header or decision can each satisfy Plan independently.
