# ADR: Area ownership contracts live in `docs/ownership/`

- Status: Accepted
- Date: 2026-12-28
- Related: [Organizing `library/`, `services/` and the top-level folders](2026-10-19-organizing-library-services-folders.md)

## Context

Root `AGENTS.md` is loaded into every agent session and subagent, whatever the task. Its
"Ownership" section held the column-level contracts between the backend areas: 70 KB of an
86 KB file. A change to a web page or a script paid for all of it, and a change to one area
had to find its paragraphs among those of the others.

## Decision

- Ownership contracts are in one file per backend area, `docs/ownership/<area>.md`. The
  root crate's is `root.md`.
- An area file states what the area owns, the tables and columns it shares with other areas
  by SQL, and its triggers, jobs, leases and processes. `docs/table-edges.toml` stays the
  checked list of the tables one module names in another's schema, within the limits its
  header states.
- Root `AGENTS.md` "Ownership" keeps one line per area file, the rule that says when to read
  them, and the rules that hold in every area.
- A contract between two areas can sit in either one's file. A search of the folder for the
  table, trigger, job or adapter finds most of what is written down. It misses a table that
  is named by a pattern, such as `social.livekit_webhook_*`, and an edge without a written
  contract, so a miss is checked against `docs/table-edges.toml`.

## Consequences

- A session loads the index, and an area's contracts only when its task needs them.
- A change that affects a contract updates the area file, not root `AGENTS.md`. The index
  changes when an area's subjects do.
- Nothing checks that a reader opened the right file. The index line and the folder search
  are what lead there, so an index line names the main subjects of its file, and the rules
  other areas must not break.
- `content`, `camera_reel`, `land_authz`, `price` and `chain_index` have no file yet. What is
  written about their tables is in the files of the areas that use them.
