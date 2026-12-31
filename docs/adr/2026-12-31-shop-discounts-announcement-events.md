# The web Shop sends no discounts-announcement events

Accepted on 2026-12-31.

## Context

The earlier web Shop showed creators a one-time announcement that
discounts were available. It sent three events to the Shop's Segment
source: `Shop Discounts Announcement Shown`, `Shop Discounts
Announcement Dismissed` and `Shop Discounts Announcement Clicked`.

The web Shop in this repository has no such announcement. A creator
starts a discount from their store page, and that flow reports
`Shop Started Sale`, `Shop Reviewed Sale`, `Shop Created Sale` and
`Shop Abandoned Sale`. The store page still accepts the
`?discount=<collection>` link the announcement carried.

## Decision

The web Shop sends none of the three discounts-announcement events, and
no substitute is sent in their place. Sending them from another screen
would report an announcement nobody saw.

If an announcement of discounts is added later, it sends these three
events with the names and properties the earlier web Shop used.

## Consequences

The three events stop arriving from the web. Readers of the Shop's
Segment source see their history end at the move to this repository;
counts built on them go to zero and are not comparable after that date.

Discount adoption is measured from the sale events listed above, which
do not depend on the announcement.
