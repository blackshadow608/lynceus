---
name: lynceus-setup
description: Set up Lynceus for a project or explain which local and repository settings control the next task. Use for onboarding, profile changes and workflow choices.
---

# Lynceus Setup

Resolve the skill directory symlink before following relative links. The Lynceus installation is two levels above the real skill directory. Confirm it matches the running board before editing.

For first installation, follow [INSTALL.md](../../INSTALL.md) from the resolved skill directory. Check existing installation, client and settings first. Explain local files, optional downloads and MCP access before making changes. Link and verify the four bundled skills for the active client. Verify the background board from another shell, then confirm MCP registration and tool discovery separately. Resolve any missing permission before starting the workflow interview. Never register another server or start a duplicate instance by default.

For project setup, follow [the setup guide](../../docs/guides/workflow-setup.md) in this conversation. Identify the active Lynceus installation and target Git root separately. Read the effective settings and sources. Run the profile detector and start from its output.

Keep the requested package separate from the Git root. Use “Choose checks and gates” in the guide to match the stack and repository rules to the next change. Show what Lynceus enforces, what the host checks and what a person must verify.

Explain one next task in the user's language, reuse prior answers and ask only what the detector left open, one question at a time. For each command name the trigger, directory and effect. Preserve explicit repository keys, including empty lists. Keep personal settings in the active Lynceus profile outside the managed checkout. Preview the minimal diff and side effects, wait for explicit approval, recheck inputs, then verify the approved result. Silence or rejection leaves files unchanged.

Use the current conversation by default. Only if the user requests a separate session, choose an explicit authorized provider and invoke `guide_setup` with `repo` and `provider` once. Never launch another guide from a worker.
