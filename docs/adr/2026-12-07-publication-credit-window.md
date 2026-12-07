# ADR: A publication credit's signing window

- Status: Accepted
- Date: 2026-12-07

## Context

A creator who pays a collection's publication fee with credits sends one
`useCredits` carrying a node-issued credit and the node's co-signature of a
`createCollection` call (`shop/src/credits/publication.rs`). The `/create`
app builds that call, the node co-signs it, and the creator's wallet then has
to sign the transaction, sometimes after a MANA approval. Slow or hardware
wallets can take several minutes for that.

The call used to expire 4 minutes out, inside a credit that lived
`CREDITS_TTL_SECONDS` (300 by default), the life purchase credits share. A
creator whose wallet took longer had to start over.

## Decision

- **Its own life.** A publication credit lives
  `CREDITS_PUBLICATION_TTL_SECONDS`: 1800 by default, 30 to 3600 allowed.
  Purchase credits keep `CREDITS_TTL_SECONDS`.
- **The call never outlives its credit.** The node co-signs a
  `createCollection` call only when it expires no later than the credit it
  issues with it, and answers 400 otherwise. The co-signature cannot be
  revoked and does not cover the credit, so past the credit's life it could
  only pair with another credit.
- **30 minutes for the credit, 15 for the call.** The app signs its call for
  15 minutes and asks again when less than a minute is left. A draft's
  pledge is reused only when it expires after the new call, so with a credit
  twice the call's window every retry within the first 15 minutes takes the
  same pledge instead of holding the fee twice. A node whose publication
  credits live less than 15 minutes answers 503 naming the setting.

Costs accepted:

- an abandoned attempt keeps the fee held for up to 30 minutes, until its
  credit expires and the sweep releases it;
- the credit carries MANA sized at the node's rate when it was issued, so the
  treasury is exposed to MANA price drift over the credit's whole life, six
  times the purchase default.

## Rejected options

- **Raising `CREDITS_TTL_SECONDS`.** It would lengthen every purchase
  credit's hold and drift exposure to fix one flow.
- **A 24-hour credit.** It keeps a fee held for a day after an abandoned
  attempt and exposes the treasury to a day of MANA drift.
- **Letting the call outlive the credit.** A co-signature that cannot be
  revoked would stay valid after its credit expired, available to pair with
  any later credit the node issues to the same wallet.

## Rollout

The node and the web app deploy independently. Until every node runs this
setting, the app answers the older node's "outlives the credit" 400 by asking
once more with a 4-minute call; that fallback is removed after the node
release.
