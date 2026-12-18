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
   sending again cannot fix (no destination, a report the engine cannot read, an
   engine without the method), and a failed one, which it can.
2. The engine builds a Sentry envelope with one `feedback` item and posts it to
   the run's Sentry project. The player's words, the optional email, the version,
   the environment, the renderer and the entry always go. The session's details
   (the wallet as the Sentry user, whether it is a guest's, realm, position,
   session id, feature flags and their overrides, changed settings) and the log,
   as an `explorer.log` attachment, go only under the consent rule below. The
   details are the ones the crash snapshot keeps
   (`crates/analytics/src/session_details.rs`).
3. The log is the client's log ring (`console::log_ring`), which `/scene_logs`
   reads too: its newest 1000 warnings and errors and newest 1000 info lines,
   each at most 4 KiB, cut to the newest megabyte. Credentials are redacted and
   the home directory is written as `~`, since its path names the player's OS
   account. The web build has no log file, so the ring is the one source for both
   platforms.
4. The engine owns the report's limits (`system_api_types::bug_report_limits`)
   and exports them to the HUD. A send may take 20 seconds plus the envelope at
   32 KiB/s, at most 60 seconds; the HUD waits 10 seconds longer and then takes
   the report as failed. While a send is under way, and for 10 seconds after it
   ends with the envelope possibly delivered, the engine sends no other. Only a
   send that never connected counts as undelivered; the browser does not tell the
   two apart, so on the web every broken send may have arrived.

### Consent

Nothing the Explorer collects goes to Sentry before the terms are accepted:
session details, logs and automatic reports alike. Words the player types and
sends are their own act and may go before that. The engine enforces this, and the
form does not offer the details box until the terms are accepted. After that the
box is ticked by default, and a player who wants none of it sent unticks it.

### Destination

`crates/analytics/src/sentry_dsn.rs` is the only reader of `BEVY_SENTRY_DSN`,
which is compiled in like the Segment write key and is part of the web engine's
cache key. Every Sentry report of the Explorer takes its project from there. On
the desktop, `--sentry_dsn` names another project for the run; an invalid one
turns reports off rather than falling back to the build's. The web has no such
option, because a link could then send a player's session to a project of the
link's author. The DSN must be `https`; the engine sends its key in the
`X-Sentry-Auth` header, never in the URL. A run without a DSN refuses every
report, and the form keeps the text and offers the help page.

The report has its own small transport, one HTTP request. The `sentry` crate's
transport does not build for the web, and the browser SDK runs in the page, while
a report leaves from the engine on both platforms.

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

- The session's details are attached by default because they are what make a
  report actionable. The log can name other players' addresses seen in the
  session; it is not redacted further, since addresses are also how scenes,
  contracts and rooms appear in it.
- A run that never accepts the terms (a guest the welcome page is not shown to, a
  scene preview) can send words only.
- Reading the log costs nothing until a report is sent: the ring is kept for
  `/scene_logs` already.
- The form can be closed while a report is being sent; the outcome then comes as a
  toast, which brings the text back when the send failed.
- The engine ignores fields of a report it does not know, so a newer HUD's report
  still reaches an older engine. One it cannot read at all is refused.
