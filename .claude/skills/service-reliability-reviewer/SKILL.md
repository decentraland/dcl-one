---
name: service-reliability-reviewer
description: Use when reviewing a dcl-one service, pull request or fleet against a reliability issue covering replica availability, shared state or recovery after a failure.
---

# Review service reliability

Run the review in the coordinating session. Follow the [service reliability reviewer instructions](../../../services/catalyst/.claude/agents/service-reliability-reviewer.md) with the tracking issue and target revision.

If you delegate the review, use the `service-reliability-reviewer` subagent type in a session started in `services/catalyst/`. From the repository root, pass the linked instructions to a general-purpose agent. When only the coordinator can launch agents, run the web researchers in parallel first and include their findings in the reviewer's launch prompt.

Give the reviewer read access to code, issues and research sources. Name a fresh directory in the private review workspace before delegation. Its `report.md` holds restricted findings, and any raw captures go in separate files there. Limit writes to that workspace for restricted reports and raw captures, and to the repository root's ignored `.agent-work/` for the shareable summary if a file is needed. After each run, check that directory for `report.md` and reconcile any restricted report with the shareable verdict. If the summary calls for private follow-up and the report is missing, rerun the affected review in the coordinating session with a writable private destination.
