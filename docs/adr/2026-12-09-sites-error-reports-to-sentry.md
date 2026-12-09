# Sites page errors to Sentry

- Status: Accepted
- Date: 2026-12-09

The Sites pages (landing, What's On and discovery, `/shop`, `/create`, `/docs` and the rest of the site's routes) report
the errors their code raises in the browser to Sentry, in a project of their own: its DSN is `SITES_SENTRY_DSN`, and the
web Explorer keeps its own ([Explorer error reports](2026-12-08-explorer-error-reports-to-sentry.md)). The server's own
errors are not reported: no server SDK runs, so a failure while rendering a page or in a loader reaches Sentry only
as the error the browser shows afterwards (the root error screen), without the server's stack.

## What is an event

Only a real failure of a page is an event, and nothing is sent when nothing failed.

- An uncaught error or an unhandled rejection whose stack names a script served from this site's origin (the page's
  or the one its chunks load from). An error of a payment form, a wallet, analytics or a browser extension, a script
  error that tells nothing and a rejection with no stack are dropped before the SDK is fetched.
- An error React caught and the page shows an error screen or a closed dialog for. Each boundary decides: a route's
  own response (a 404, a refusal, a thrown `Response`) and an expected outcome a route renders as a page (a profile or a
  community that is not found or unavailable) are pages, not events; an unexpected `Error` is an event. The root boundary
  reports every error it shows except a route response; the profile and community boundaries rethrow what they do not
  expect to the root; the reels boundary, which shows every failure as its unavailable screen, reports an error and not a
  response; the creators boundary and the Shop's dialog boundary report what they catch. `captureError`, the creators'
  failure log, keeps its log line and also hands the failure to the reporter, with its flow as a tag.
- Not events: `console.error` and `console.warn`, a failed request the code handles, a repeat of an error already
  sent (at most 100 distinct ones a page load), and a robot or a driven browser's errors.

## One owner for the page's handlers, one client per reporter

`/play/app.html`, the document the web Explorer runs in, is a Sites route, so the Sites reporter and the Explorer's share
a document and can both be loaded in it. The SDK's global handlers and scopes hold one client, and a second `init` would
replace the first and mix the two projects. Neither reporter therefore uses the SDK's globals: each has a client and a
scope of its own (`createBrowserSdk`), installs no SDK integration, and keeps its tags and breadcrumbs on that scope, so
an event carries nothing of the other's.

The page's `error` and `unhandledrejection` handlers have one owner, `library/explorer-core/lib/pageErrors.ts`. A reporter
adds a sink; an error goes to the sink that owns the page's path, by the path at the moment it is raised. Sites' sink owns
every path but `/play` and `/play/...`; the Explorer's takes the rest. A document that moves between the two by a client
navigation, in either direction, reports each error to the project of the page it happened on. Sites' sink is added even
when it has nothing to send (no DSN, a robot), so a `/play` document that leaves for a site page never sends a site
error to the Explorer's project. The errors of the `/play` shell page (its own document, with no engine) are reported by
neither reporter.

The shared rules (credential scrubbing, the repeat bound, the stripping of an event, the SDK seam) stay in
`library/explorer-core/lib` beside the Explorer's reporter: the Explorer's own build resolves that library and not
`library/web-core`, and Sites already compiles it for `/play`, so one copy serves both.

## Consent and what is sent

Sites tracking has no consent, Do Not Track or sign-in rule: it sends whenever a Segment write key is set and the
browser is not a robot. Error reports follow it: no DSN, no reports; a robot's user agent (`isbot`) or a driven browser
(`navigator.webdriver`, as the client-error endpoint already does) reports nothing.

An event carries the exception with its stack, the tags `route` (the matched route's id, never the address),
`area` (landing, discovery, shop, create, docs, auth or other), `session_id` (the Segment session, null on a response a shared
cache may keep), `wallet` (the verified wallet Segment already names as `userId`, never on the sign-in pages or while a
sign-out is under way) and, for a creators failure, `flow`; the release (`sites-` and the short commit the image was built
from, `COMMIT_HASH`); the environment (`dev` for a development build, `prod` otherwise); and, for a caught error, the
React component stack and the plain facts the caller gave, as extras.

Never sent: the page's URL or query string, the request, the user, the server name, an IP-derived user, cookies, storage,
form values, request or response bodies (a viem error is sent with its short message, which leaves out the request it made),
breadcrumbs of any kind and sessions. Text is scrubbed of Sites' credentials (`access_token` and the other query
values `track.ts` removes, a stream key or confirmation code in a path, a bearer token, a wallet signature, a key), of
e-mail addresses, and of every URL's query and fragment; the file of a stack frame loses its query and fragment too,
since an inline script's file is the page's own address.

## Loading and configuration

The SDK is not in the entry bundle and is fetched on the first error that is the site's own, with the errors raised
until it is up held in memory (twenty at most) and sent after it. A page that fails nowhere downloads and sends nothing.
The cost is that a failure caused by a bad deploy or a dead network can stop the SDK's own chunk from loading, and that
report is lost.

The DSN is public configuration, delivered like the Segment write key: the deployment sets `SITES_SENTRY_DSN` on the Sites
container (or bakes `VITE_SITES_SENTRY_DSN` into the build), the root loader hands it to the page in
`window.__DCL_PUBLIC__`, and no value is in the tree. Sites sets no `connect-src`, so no header names the ingest host.
