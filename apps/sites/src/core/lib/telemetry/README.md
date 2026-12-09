# Travel telemetry

Place detail, world-scene Visit links and the Jump In controls on a profile's Places cards share the `jump-in` story:

- `jump_in_started`: the visitor activates a travel control.
- `jump_in_completed`: a valid launch URL is handed to browser navigation.
- `jump_in_failed`: the destination could not be resolved and no navigation is offered.

Completion records the handoff, not arrival or successful Explorer loading.
For a ready link, started and completed occur on the same click. Their ratio
measures destination-resolution availability, not an Explorer loading funnel.
Use Explorer loading telemetry to measure arrival and loading failures.

World-scene Visit links use the selected scene's ID as `place_id`, rather than
the aggregate world's ID. Genesis realm observations are reused for five
minutes. Concurrent public lookups share a three-second upstream budget, with
independent request cancellation. Failed lookups are cached for ten seconds;
explicit Retry bypasses that failure cache, then returns to the clean detail URL.

# Error reports

The pages report their uncaught errors, and the errors React caught for an error screen, to Sentry with
`core/lib/error-reports` ([decision](../../../../../../docs/adr/2026-12-09-sites-error-reports-to-sentry.md)). It
is separate from Segment: no consent or opt-out gate exists for either, and both stay quiet for a robot. Set the DSN with
`SITES_SENTRY_DSN` on the Sites container, or `VITE_SITES_SENTRY_DSN` at build time; with neither set the pages load no SDK and send nothing.

- An event is an error of this site's own scripts; `console.error`, a handled failed request, a route's own response
  (a 404 or a refusal) and an extension's or a third party's error are not.
- It carries the tags `route` (the route id), `area`, `session_id` (the id of the page views), `wallet` (the
  `userId` the page views name) and `flow`, the release and the environment. It never carries a URL, query, request, user,
  cookie or breadcrumb.
- A boundary reports with `reportCaughtError(error)`; `captureError` does it for the creators' flows. The web
  Explorer (`/play`) reports to its own project, and server render errors are not reported.

