# events → catalyst

Source: `github.com/decentraland/events` at the `revision` in `source.toml`;
table shapes are the end state of `src/migrations/*` there.

## Authority

The import makes this node the authority for the catalogue: every imported
event is `explore.event.origin = 'local'`, shaped as `events/moderation.rs`
`create_as` shapes a local event (`raw` is the API document, RFC 3339 UTC
timestamps). The events mirror (`events/mirror.rs`) never overwrites or sweeps
a local row. A row the mirror already wrote is taken over, with any operator
moderation of it (`explore.event_moderation`) laid over the upstream flags the
way the mirror's upsert does; the `event_moderation` row stays and is inert
for a local event. A local event this node has edited since (an
`explore.events_local` row) is never overwritten by a re-run.

Use `run events --since last` to pick up events created after the initial
import. Current servers do not poll the upstream. Stop older importers before
the final import.

## Steps

| Step | Source table | Target | Key | Watermark |
| --- | --- | --- | --- | --- |
| `schedule` | `schedule` | `explore.schedules_local` | `id` | none (small; update path not verified to bump `updated_at`) |
| `event` | `events` | `explore.event` | `id` | `updated_at` (`EventModel.update` sets it on every write, attendee counts and the recurrence cron included) |
| `attendance` | `event_attendees` | `explore.event_attendance_local` (`going`) | `event_id, signer` | none (`created_at` nullable; a cancel deletes the row) |
| `attendance_reconcile` | whole normalized `event_attendees` set | unchanged imported attendance and its provenance | `event_id, signer` | whole set; upstream deletes cancel RSVPs |
| `profile_subscription` | `profile_subscriptions` | `explore.event_profile_subscriptions` | `endpoint` | whole set (source has no timestamps) |
| `profile_settings` | `profile_settings` | `explore.event_profile_settings` | `user` | none (updates keep the old `updated_at`) |

Notes:

- The recurrence worker sets `explore.event.recurrence_checked_at` locally. Each import of an event writes its ten source dates and clears the check time, so the worker extends them near their end, also after a second import.

- `raw.total_attendees` is 0 and `raw.latest_attendees` is empty: the RSVPs
  become local rows, which the read path counts on top of the preview.
  Attendees of events missing upstream are skipped (the mirror sweep deletes
  orphan RSVPs). An RSVP or cancel this node recorded later wins.
- Attendance loads record only rows actually written in
  `dcl_migration.event_attendance_loaded` (timestamp and payload). Run
  `attendance_reconcile` after attendance on every authoritative pass: it removes
  recorded upstream-missing `going` rows only while their imported values still
  match. Later local changes and unrelated local attendance remain. Empty source
  membership is refused while provenance exists unless the operator verifies it
  and uses `--allow-empty events/attendance_reconcile`.
- Before activating event jobs, reconcile deletions against the frozen source.
  An import made without attendance provenance cannot identify attendees already
  removed upstream: use an earlier authoritative attendance export to establish
  those exact imported rows and reconcile them, preserving later local changes.
  Do not infer ownership from payload shape. Without that evidence, historical
  cancellation coverage remains unverified and activation is not ready.
- Posters on the upstream bucket (`events-assets-<hex>.decentraland.*/poster[-vertical]/<file>`)
  become `/poster[-vertical]/<file>`, the path local writes store. Retain the
  original URL in the export so you can identify the source bucket after
  normalization. If several buckets supply the same path, compare their bytes
  and resolve any conflict before importing.
  `EVENTS_POSTER_UPSTREAM_URL` controls fallback independently of
  `EVENTS_MIRROR_UPSTREAM`. Set the URL to an empty string during verification
  so a request cannot fetch a missing poster from another server.
- Run `migrate.py blobs events` after each `run events` and before routing
  traffic to the node. It reads the source directly and indexes the files in
  `explore.poster` with `origin = 'upstream'`. It preserves local uploads and
  repairs upstream entries whose files are missing. For multiple approved
  buckets, assemble one export by path and use `--from-dir`. A missing source
  file leaves a new path unindexed. Run `blobs events --verify` to find named
  posters without an index entry or a stored file. See
  `services/catalyst/docs/events.md`, “Cutover by import”.
- `deleted_at` is `timestamp` (UTC) upstream; the other event and schedule
  timestamps are `timestamptz`. `profile_settings.created_at/updated_at` are
  `timestamp` (gatsby `Type.TimeStampTZ`) and are read as UTC.
- Profile `permissions` are trusted: upstream's admins (and
  `edit_any_profile` holders) are their only writers, so a non-empty list is
  imported with `permissions_granted = true`. `schemas/migrations/0014`
  revokes values the node's own profile endpoint let users write; it does
  not apply to imported rows. Each batch reports how many grants it imports,
  by permission, for operator review. A row saved on this node after
  upstream's last save keeps its own permissions and grant.
  `email_verified_at` and `email_updated_at` are also preserved as UTC, including nulls.
- `profile_subscription` imports the full snapshot in one transaction. Keep
  subscription writes on the target disabled throughout the import. The source
  has no timestamps. The target stamps first import and retains that timestamp
  when the browser rotates its keys.
- The importer fingerprints each endpoint and the row it wrote in
  `dcl_migration.event_subscription_loaded`. It refreshes and removes only
  unchanged imports. Local edits survive. Locally deleted rows stay absent
  while the source still lists them. A source deletion retires the receipt.
  Rows without receipts, including earlier imports, remain untouched even if
  their endpoints match. Compare owners and keys securely before cutover.
- An empty subscription snapshot with outstanding receipts stops the step.
  Verify the source before passing `--allow-empty events/profile_subscription`.
  The target retains these subscriptions for the settings and subscription
  APIs. It sends no browser pushes.
- Other source deletions outside attendance and subscriptions require manual
  review. Event soft-deletes remain flags in `raw`.

## Not migrated

- `event_categories`: the list is fixed in `events/categories.rs`.
- `jobs`, `notification_cursors`: upstream scheduler state.
- `events.textsearch`, `coordinates`: computed at read time / from `x`, `y`.
- `explore.events_local`, `explore.signed_actions`: upstream stores no signed
  payloads, and none are fabricated.
- `explore.moderators`: upstream admins are the `ADMIN_ADDRESSES` setting,
  not a table; seed it at the cut-over with `catalyst explore moderators-add`
  (`services/catalyst/docs/events.md`, "Events moderators").

## Left to the node

`social.event_notification_intents` (written by the node's own transitions and
occurrence scanner), `explore.mirror_state`, `explore.seen_nonces`.
`explore.poster` rows come from `blobs events`, uploads and the read-through,
not from `run`.
