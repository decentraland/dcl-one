# Events of the earlier account and blog sites that are not sent

Accepted on 2027-01-01.

## Context

The earlier account site and the earlier blog sent events to Segment
that have no counterpart in the pages of this repository. The Account
pages (`/account`) send the rest: the account menu's
`Unified Dropdown Menu Display`, `Unified Dropdown Menu Item Click`,
`Unified Dropdown Menu Balance Click` and
`Unified Dropdown Menu Sign Out`, `Connect Wallet`, and the card
purchase's `Purchase Started`, `Purchase Complete`, `Purchase Failed`,
`Purchase Cancelled` and `Purchase Refunded`.

`Click on Navbar` reported a click on a link of the top bar, and
carried a fixed name for each link. The top bar here has other links,
so there is no name to send for them.

`activity` reported a click on the marketplace activity icon of the
earlier top bar. The top bar here has no such control.

`download` and `jump_in` reported a click on the Download or Jump In
button beside the account menu. The top bar here has no such button.

`profile`, `my_assets`, `wallet`, `settings`, `sign_in`, `sign_out` and
`balance` were an earlier naming of the account menu's clicks. The
earlier site itself replaced them with
`Unified Dropdown Menu Item Click`, whose `type` names the option,
`Unified Dropdown Menu Balance Click` and
`Unified Dropdown Menu Sign Out`, and sent each click once.

`share_fallback` reported the fallback of the earlier blog's share
button. It had not been sent for years, and the blog's share buttons
here send nothing.

## Decision

None of these twelve events is sent, and no substitute is sent in
their place.

A name for a link that did not exist would be invented. An event for a
control that is not on the page would report something nobody did.
Sending the earlier names of the menu's clicks beside the current ones
would report one click twice.

If the top bar gains an activity icon or a Download button, its click
is reported under the name the earlier site used.

## Consequences

The twelve events do not arrive from these pages. Readers of the Sites
Segment source see their history end at or before the move to this
repository; counts built on them go to zero and are not comparable
after that date.

A click on an option of the account menu is counted from
`Unified Dropdown Menu Item Click` by its `type`: `profile`,
`my_assets`, `account`, `marketplace_authorizations`, `sign_in` or
`sign_out`.
