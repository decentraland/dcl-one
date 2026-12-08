# Explorer error reports to Sentry

- Status: Accepted
- Date: 2026-12-08

The desktop Explorer reports errors and panics to Sentry through `analytics::error_reports`.
Segment keeps the `Explorer Error` crash event: the next run sends the log of a run that left its
crash marker, and the web crash path is unchanged. The two answer different questions: Segment
counts crashes for the warehouse, Sentry groups errors with their tags and breadcrumbs.

The DSN is a build-time value (`BEVY_SENTRY_DSN`, a repository variable), as the Segment write key
is. A build without it starts no client and records nothing. The web build links the same calls as
no-ops; its reporting is later work, as are freeze detection, a player feedback form and load
timings.

Consent is the Segment rule, `terms_accepted()`. Before the terms are accepted an error is kept as
a breadcrumb and a panic is dropped, not held, because a held event cannot outlive the crash it
describes, and the transport refuses every envelope, session updates included, until consent. A first run that crashes before
the terms is reported only through Segment on the next run. Breadcrumbs stay in memory and go out
with the first event after consent.

An `error!` line is an event; `warn!` and `info!` lines are breadcrumbs. A scene's own lines, the
line that records a scene ending in error, and everything the crates that run scene code log are
breadcrumbs at every level: scene authors' errors are not the client's. Those lines cannot tell a
scene's fault from a host's, so a host fault there is a breadcrumb unless it panics. Events carry the tags `category`, `session_id` (the
Segment session), `wallet`, `current_scene.*` and `base_{catalyst,content,lambda}_url`, so events
from every Explorer client group the same way. Repeats of one error within a session are dropped
(at most 100 distinct events); a full disk and network failures while a scene is in development
are breadcrumbs.

The layer, the breadcrumbs and the tags live in `analytics` rather than in Sentry's `tracing`
integration, because Sentry keeps breadcrumbs and scope per thread and the engine logs from many.

Crashes outside Rust code (a driver or C library) are not captured. Capturing them needs Sentry's
minidump integration, which starts a crash-reporter process by re-running the Explorer's own
executable, so `main` would have to start it before anything else, and its signal and exception
handlers would have to coexist with the scene runtime's. It would also need debug symbols uploaded
from the release pipeline for each platform. That is a separate decision.
