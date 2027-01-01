# Events of the earlier web Shop that the web Shop does not send

Accepted on 2026-12-31.

## Context

The earlier web Shop sent five events to the Shop's Segment source that
have no counterpart in the web Shop in this repository.

Three belonged to a one-time announcement shown to creators that
discounts were available: `Shop Discounts Announcement Shown`,
`Shop Discounts Announcement Dismissed` and
`Shop Discounts Announcement Clicked`. This web Shop has no such
announcement. A creator starts a discount from their store page, and
that flow reports `Shop Started Sale`, `Shop Reviewed Sale`,
`Shop Created Sale` and `Shop Abandoned Sale`. The store page still
accepts the `?discount=<collection>` link the announcement carried.

`Shop Make Offer Tooltip Shown` reported the hint on a Make offer button
that was disabled. Offers work in this web Shop, so there is no disabled
button and no hint.

`Shop Profile Modal Opened` had stopped being sent before the move, and
its sender was not found in the earlier web Shop's code. What it
measured is not known.

## Decision

The web Shop sends none of these five events, and no substitute is sent
in their place. Sending them from another screen would report something
nobody saw.

If an announcement of discounts is added later, it sends its three
events with the names and properties the earlier web Shop used.

## Consequences

The five events do not arrive from the web. Readers of the Shop's
Segment source see their history end at or before the move to this
repository; counts built on them go to zero and are not comparable
after that date.

Discount adoption is measured from the sale events listed above, which
do not depend on the announcement.
