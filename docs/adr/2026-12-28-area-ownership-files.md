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

- Each backend area with ownership contracts has one file, `docs/ownership/<area>.md`. The
  root crate's is `root.md`.
- An area file states what the area owns, the tables and columns it shares with other areas
  by SQL, and its triggers, jobs, leases and processes. `docs/table-edges.toml` stays the
  complete, checked list of the tables one module reaches in another's schema.
- Root `AGENTS.md` "Ownership" keeps one line per area file, the rule that says when to read
  them, and the rules that hold in every area.
- A contract between two areas can sit in either one's file. A search of the folder for the
  table, trigger, job or adapter finds it.

## Consequences

- A session loads the index, and an area's contracts only when its task needs them.
- A change that affects a contract updates the area file, not root `AGENTS.md`. The index
  changes when an area's subjects do.
- Nothing checks that a reader opened the right file. The index line and the folder search
  are what lead there, so an index line names every subject its file covers.
- `content`, `camera_reel` and `land_authz` have no file yet. Their contracts are in the files
  of the areas that use their tables, until one of them needs its own.
