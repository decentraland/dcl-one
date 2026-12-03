# Explorer bug reports go to Sentry User Feedback

- Status: Accepted
- Date: 2026-12-03

## Decision

The Explorer's Report Bug entries (the System panel, the lobby's profile menu,
the loading screen and the debug panel's Session section) open a form in the
HUD. The engine, not the HUD, sends the report:

1. The HUD hands the form to the engine console as `/bug_report <base64>`. The
   payload is a `BugReport` and the reply a `BugReportResult`, both Rust types
   in `system_api_types` generated into the HUD's bindings, so the form and the
   engine share one definition. The reply tells a sent report (with Sentry's
   event id) from a refused one, which sending again cannot fix, and a failed
   one, which it can.
2. The engine builds a Sentry envelope with one `feedback` item and posts it to
   the project that `BEVY_SENTRY_DSN` names. The player's words, the optional
   email, the version, the environment and the entry always go. The session's
   details (the wallet as the Sentry user, realm, position, session id, feature
   flags, changed settings) and the newest megabyte of its log, as an
   `explorer.log` attachment, go only while the form's "Attach session details
   and logs" box is ticked, as it is by default. The engine sends at most one
   report every 10 seconds.
3. Every log line at INFO and above also goes to an in-memory tail
   (`crates/analytics/src/log_tail.rs`), on the desktop and on the web alike,
   with the credentials the engine's strings are known to carry redacted by the
   benchmark log's scrub (`perf_output::scrub`). The web build has no log file,
   and the desktop log file is shared with other writers, so the tail is the
   one source for both.

`BEVY_SENTRY_DSN` is compiled in like the Segment write key and is part of the
web engine's cache key. A build without it refuses every report, and the form
offers the help page instead.

## Reasons

- Sentry User Feedback is where the other Decentraland clients' in-app reports
  go, so triage stays in one tool.
- Sending from the engine keeps the log inside the process that writes it: the
  HUD never copies a megabyte through the console bridge, and the same code
  serves the web and the desktop HUD hosts. The console is the HUD's existing
  path to the engine on both hosts; the generated types are what make it a
  contract.
- A Sentry DSN is a public ingest key (it can only submit events), so compiling
  it in exposes nothing that the browser builds of other clients don't already
  expose.

## Consequences

- A report is the player's own act, so it is sent before the terms are
  accepted too, unlike analytics and crash reports. A player who wants none of
  the session's details sent unticks the box; the form says what it covers.
- The tail costs at most 1 MiB of memory and one lock per log line. On the web
  a line from a thread that cannot take the lock at once is dropped, because
  the browser's page thread may not block; the attachment starts with the count
  of lines dropped.
