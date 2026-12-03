---
name: service-reliability-reviewer
description: Use when reviewing a dcl-one service, pull request or fleet against a reliability issue covering replica availability, shared state or recovery after a failure.
---

# Review service reliability

Run the review in the coordinating session. Follow the [service reliability reviewer instructions](../../../services/catalyst/.claude/agents/service-reliability-reviewer.md) with the tracking issue and target revision.

If you delegate the review, use the `service-reliability-reviewer` subagent type in a session started in `services/catalyst/`. From the repository root, pass the linked instructions to a general-purpose agent. If only the coordinator can launch agents, start the web researchers alongside the reviewer and give it their findings before it returns a verdict. Give the reviewer read access to code, issues and research sources. Scope any write access to the designated reporting workspace.
