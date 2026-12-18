# Opt-in read-only Shop catalogue

Status: Proposed

Date: 2026-12-18

## Context

An operator can run a Shop without importing Marketplace offers or content.
A visitor may still want to inspect a public offer, including the art, model
or sound for an item that the node has never stored. A local miss says
nothing about permission to display that content.

## Decision

Sites owns a separate read-only view. The operator must enable
`SHOP_ORG_CATALOG_ENABLED` and the visitor must select `catalog=org`. Ordinary
Shop reads, caches and checkout keep their existing source. The selector
follows browse links and expires when the visitor leaves the view. It is
never a wallet preference or a background import.

Sites requests public primary listings, Ethereum LAND orders, content and
map images from fixed services. It forwards only the fields needed for those
reads. It checks the asset identity, public offer, network and expiry before
using a listing. It sends neither client credentials nor a profile to those
services. A fixed mannequin lets the visitor inspect a wearable or emote
without reading an inventory.

The Shop module in Catalyst checks collection approval and local moderation
for the pointer, entity and referenced files. A private, bounded batch read
lets Sites check those identities without requiring a local deployment or
any local bytes. The public gateway blocks the route. Sites rechecks policy
on file requests even with a warm manifest. A failed policy lookup makes
the collectible unavailable. LAND and creator discounts retain their existing
Shop feature gates.

## Consequences

An installation can disable the upstream reads independently of settlement
and mirrors. Enabling the view adds outbound traffic and discloses search
terms and public identifiers to the upstream services. The website needs
private connectivity to a compatible Catalyst API and a published Polygon
collection index for collectibles. A website-only preview against a shared
public gateway cannot provide that connectivity.

Upstream failures are visible within the view. A missing model can still
leave an approved thumbnail. Page offsets follow the live catalogue, so
orders can repeat between pages. Checkout and personal try-on remain outside
the preview. See [operator instructions](../../infra/containers/README.md#optional-shop-catalogue-preview).
