# ADR: Genesis discovery describes the serving deployment

- Status: Accepted
- Date: 2026-12-23

## Context

The realm provider tells a client where to enter Genesis City. The client
uses the advertised realm name in signed requests. The gatekeeper and the
multiplayer controller use that identity to find the same scene room.
[Pulse supplies the deployment's online population](2026-12-10-pulse-is-the-online-authority.md).
Several API replicas can read the same population.

## Decision

The realm provider serves one deployment. Its `/main/about`, `/main` and
`/about` routes describe that deployment. Its `/realms` list has at most
one entry. A `?catalyst=` query cannot select a different deployment.

- **Identity.** Use the configured `REALM_NAME` for discovery, signed Genesis
  requests and scene rooms. An unset or blank name defaults to `main`.
  The path `/main/about` can therefore advertise a custom name.
  Hosting Genesis scene rooms requires a name that parses unchanged,
  contains no colon and does not name a World. Discovery does not check
  those hosting constraints.
- **Entry.** Return HTTP 200 when content reports `Syncing` and any attached
  Comms probe is healthy. Otherwise return HTTP 503 with the same diagnostic
  document, including `healthy: false` and `acceptingUsers: false`.
  Content that reports `Bootstrapping` also allows entry when the database
  holds a sync frontier: the node has followed its peers before, and every
  release starts a new sync leader that catches up from each peer's stored
  position. The frontier has no age limit. The document still says
  `Bootstrapping` and `content.healthy: false`. The root content `/about`
  and the deployment gates keep waiting for the catch-up.
  A first sync keeps entry closed until it reports `Syncing`. Only with
  `PHASED_SYNC=false` does it open earlier, because it then stores a
  frontier as each peer settles.
  An attached population reader is unhealthy before its first update and
  when its last update is more than 90 seconds old. An unknown count within
  that window, a known zero and an intentionally absent Comms attachment
  each allow entry when content is healthy.
  The operator's accepting-users switch affects the root content `/about`
  document. The realm provider uses the health checks above independently
  of that switch.
- **Connection.** An operator must supply a multiplayer address through
  `COMMS_ADAPTER` or `COMMS_FIXED_ADAPTER`. Without an address the provider
  advertises `offline:offline`. A public content URL alone gives no assurance
  that a connector is reachable.
  An omitted or blank primary setting allows a fixed address to supply
  the connection. Setting `COMMS_ADAPTER=offline:offline` explicitly
  disables it. The provider omits `fixedAdapter` and the root content
  document omits its Comms block so neither can restore the connection.
  A fixed setting of `offline:offline` alone has the same effect.
  Only an active fixed setting attaches the local Comms probe. Without
  it, entry depends on content health and the provider reports zero users.
  These settings control Genesis discovery. Worlds keep their own Comms
  policy and the SFU health check for a probeable fixed address.
  When that check fails, root content can advertise an offline adapter.
  The provider still advertises its configured address and can return 200
  because its entry check uses Pulse and content health independently of
  SFU reachability.
- **Hot scenes.** Both the provider's `/hot-scenes` and the root Stats route
  read Genesis parcel activity from the serving deployment's Pulse population.
  World members and activity from other deployments are excluded. When the
  provider has a count, it covers all realms in the deployment.

## Alternatives

Selecting a Catalyst from a registry would require health and version
filters, a blocklist, geographic routing and rules for client overrides.
This would send players to deployments with independent room and population
state. Aggregating hot scenes across Catalysts could also count the same
population more than once when several endpoints share it.

## Consequences

Discovery does not distribute traffic or fail over to other Catalysts.
Clients can use the status code to stop entry and the response body to
diagnose failure. Hot scenes describe local activity. Revisit this choice
if clients need to select among independent deployments or see a network-wide
ranking with a reliable way to identify distinct populations.
