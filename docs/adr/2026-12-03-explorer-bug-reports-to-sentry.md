# Explorer bug reports go to Sentry User Feedback

- Status: Accepted
- Date: 2026-12-03

## Decision

The Explorer's Report Bug entries (the System panel, the lobby's profile menu,
the loading screen and the debug panel's Session section) open a form in the
HUD. The engine, not the HUD, sends the report:

1. The HUD hands the form to the engine console as `/bug_report <base64>`: a
   description, an optional email, whether to attach the log, and the entry it
   came from.
2. The engine builds a Sentry envelope with one `feedback` item and, when the
   player leaves the box checked, the newest megabyte of the session's log as an
   `explorer.log` attachment, and posts it to the project that
   `BEVY_SENTRY_DSN` names. The feedback carries the session's context: version,
   environment, realm, position, session id, feature flags, changed settings,
   and the wallet as the Sentry user when the player is signed in.
3. Every log line also goes to an in-memory tail
   (`crates/analytics/src/log_tail.rs`), on the desktop and on the web alike.
   The web build has no log file, and the desktop log file is shared with other
   writers, so the tail is the one source for both.

`BEVY_SENTRY_DSN` is compiled in like the Segment write key and is part of the
web engine's cache key. A build without it refuses the command, and the form
offers the help page instead.

## Reasons

- Sentry User Feedback is where the other Decentraland clients' in-app reports
  go, so triage stays in one tool.
- Sending from the engine keeps the log inside the process that writes it: the
  HUD never copies a megabyte through the console bridge, and the same code
  serves the web and the desktop HUD hosts.
- A Sentry DSN is a public ingest key (it can only submit events), so compiling
  it in exposes nothing that the browser builds of other clients don't already
  expose.

## Consequences

- A report sent with logs can include whatever the log holds: realms, positions
  and the wallet address. The form says so next to the checkbox.
- The tail costs at most 1 MiB of memory and one lock per log line. On the web a
  line from a thread that cannot take the lock at once is dropped, because the
  browser's page thread may not block.
