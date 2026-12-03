---
name: service-reliability-reviewer
description: Use when reviewing a dcl-one service, pull request or fleet against a reliability issue covering replica availability, shared state or recovery after a failure.
---

# Review service reliability

Run the review in the coordinating session. Follow the [service reliability reviewer instructions](../../../services/catalyst/.claude/agents/service-reliability-reviewer.md) with the tracking issue and target revision.

If you delegate the review, use the `service-reliability-reviewer` subagent type in a session started in `services/catalyst/`. From the repository root, pass the linked instructions to a general-purpose agent. If the reviewer cannot delegate, it runs the dcl-one tree search itself, lists the web research questions it could not run in the report, and marks the dependent criteria unverified.
