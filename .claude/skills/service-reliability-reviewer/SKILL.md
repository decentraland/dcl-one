---
name: service-reliability-reviewer
description: Use when reviewing a dcl-one service, pull request or fleet against a reliability issue covering replica availability, shared state or recovery after a failure.
---

# Review service reliability

Follow the [service reliability reviewer instructions](../../../services/catalyst/.claude/agents/service-reliability-reviewer.md) with the tracking issue and target revision. The `service-reliability-reviewer` subagent type is registered only when the session starts in `services/catalyst/`; from the repository root, pass the linked file's contents to a general-purpose agent instead. Use the same instructions in either mode. If the reviewer cannot delegate, it runs the dcl-one tree search itself, lists the web research questions it could not run in the report, and marks the dependent criteria unverified.
