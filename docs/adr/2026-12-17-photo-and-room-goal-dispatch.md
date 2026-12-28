# Deliver photo and room events through the shared dispatcher

- Status: Accepted
- Date: 2026-12-17

Photo uploads already commit an event. Checking Credits eligibility and
signing a grant inside the upload would couple publication to those
services. Instead, successful uploads without a terminal receipt send a
best-effort `photo_taken` hint after commit. Only new verified room facts
schedule a `credits-room-event` hint after commit. Neither response waits
for a database connection to signal the handler.

Both producers share the bounded cache hint sender. It sends only a static
topic, coalesces bursts per pool and topic and permits four concurrent
sends, each with a one-second timeout. A dropped hint leaves committed work
intact.

Register `credits-photo-goals` and `credits-room-goals` with
`notification-dispatch` on eligible writers. Keep each lease key, separate
error handling, 100-event passes and five-second recovery scan. Mixed
versions therefore contend for the same lease. The receipt anti-join covers
late commits, missed hints and ranking repairs. Coalesce bursts on each
topic with a minimum gap of 1.25 seconds between successful passes. Trial
writers still record terminal receipts inline and can skip the recovery
handler after the documented fleet cutover.

Room processing must continue without new joins or leaves. A stay may reach
its required duration, a mirror may catch up, or a pending login may become
eligible for retry. Each room pass checks enrollment, room events and stay
timers independently. Retention remains on its own schedule.
