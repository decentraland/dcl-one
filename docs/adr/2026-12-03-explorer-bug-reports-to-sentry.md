# Explorer bug reports go to Sentry User Feedback

- Status: Accepted
- Date: 2026-12-03

## Decision

The Explorer's Report Bug entries (the System panel, the lobby's profile menu,
the loading screen and the debug panel's Session section) open a form in the
HUD. The engine, not the HUD, sends the report:

1. The HUD hands the form to the engine through the bridge scene as
   `SystemApi::SendBugReport`. The report is a `BugReport` and the answer a
   `BugReportResult`, both Rust types in `system_api_types` generated into the
   HUD's bindings, so the form and the engine share one definition. The answer
   tells a sent report (with Sentry's event id) from a refused one, which
   sending again cannot fix (an engine without the method answers this too), and a
   failed one, which it can. The HUD treats no answer within 75 seconds as failed.
2. The engine builds a Sentry envelope with one `feedback` item and posts it to
   the project that `BEVY_SENTRY_DSN` names. The player's words, the optional
   email, the version, the environment and the entry always go. The session's
   details (the wallet as the Sentry user, realm, position, session id, feature
   flags, changed settings) and the newest megabyte of its log, as an
   `explorer.log` attachment, go only while the form's "Attach session details
   and logs" box is ticked (`includeSessionDetails`), as it is by default. A send
   may take 20 seconds plus the envelope at 32 KiB/s, so a megabyte of log goes
   out on a slow link. While a send is in flight, and for 10 seconds after it
   ends with the envelope possibly delivered (Sentry answered, whatever it said,
   or stopped answering), the engine sends no other; a send that never reached
   Sentry does not hold the next one.
3. Every log event at INFO and above is also recorded, raw, in an in-memory
   tail (`crates/analytics/src/log_tail.rs`), on the desktop and on the web
   alike. Only when a report takes the tail, in the send's task, are its events
   written as the benchmark log's lines (`perf_output::layer::RecordedEvent`),
   with the credentials the engine's strings are known to carry redacted and
   the player's home directory written as `~`, since its path names their OS
   account, so logging pays for no scrub or formatting. The web build has no log file, and
   the desktop log file is shared with other writers, so the tail is the one
   source for both. A build with no destination keeps no tail.

`BEVY_SENTRY_DSN` is compiled in like the Segment write key and is part of the
web engine's cache key. A build without it refuses every report, and the form
offers the help page instead. The DSN must be `https`; the engine sends its key
in the `X-Sentry-Auth` header, never in the URL.

## Reasons

- Sentry User Feedback is where the other Decentraland clients' in-app reports
  go, so triage stays in one tool.
- Sending from the engine keeps the log inside the process that writes it: the
  HUD never copies a megabyte through the bridge, and the same code
  serves the web and the desktop HUD hosts, through the same typed `SystemApi`
  path the HUD's other engine requests take.
- A Sentry DSN is a public ingest key (it can only submit events), so compiling
  it in exposes nothing that the browser builds of other clients don't already
  expose.

## Consequences

- A report is the player's own act, so it is sent before the terms are
  accepted too, unlike analytics and crash reports.
- The session's details are attached by default because they are what make a
  report actionable. The box's label and hint say what ticking it sends, and a
  player who wants none of it sent unticks it. The log can name other players'
  addresses seen in the session; it is not redacted further, since addresses
  are also how scenes, contracts and rooms appear in it.
- The tail costs at most 1 MiB of recorded events, and each INFO+ event the
  recording of its fields and one lock. On the web nothing waits for the lock,
  because the browser's page thread may not block: an event from a thread that
  cannot take it at once is dropped, and the tail notes the count where they
  were; a report made while it is taken carries a note instead of the log.
- The engine ignores fields of a report it does not know, so a newer HUD's
  report still reaches an older engine.
