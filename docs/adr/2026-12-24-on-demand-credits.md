# On-demand Credits grants use a signed operation and a single daily budget

**Status** — Accepted

**Date** — 2026-12-24

## Context

An operator can approve an individual grant or a batch of grants. The browser
may lose a response after the database commits. Another replica may handle
the retry. A second intentional grant can have the same recipient, amount
and reason as the first. The service must distinguish those cases, account
for each decision once and enforce one allowance across operators.

## Decision

Shop owns issuance of non-expiring USD Credits. A grant adds to the paid
balance. Receiving a grant leaves enrollment and the rules governing
spending unchanged. Purchases, studio budgets and scene rewards retain their own
authority and accounting.

### Authorize the confirmed operation

The operator tool signs a POST to `/users/{address}/credits` with the current
signed-fetch format. Verify the one public route-local path, method, timestamp,
delegation and root signer. Require a current write administrator and refuse
self-grants. Verify the exact signed metadata bytes with the v6 policy. Accept
exactly four string fields.

| Field | Contract |
|---|---|
| `intent` | Exact grant operation identifier, `credits-grant-v1` |
| `audience` | Exact configured service and environment identifier |
| `operationId` | Canonical lowercase hyphenated UUIDv4 per confirmed grant |
| `bodySha256` | SHA-256 of the entire transmitted body, encoded as 64 lowercase hex characters |

Check the digest before parsing the body. Require whole positive Credits,
a reason and optional annotation. Apply the shared signed-fetch time window
and check freshness again after lock waits. Refuse ambiguous inputs.
Keep free text and identities out of application telemetry.

The client retains the operation ID and a fingerprint before sending each
row. A retry preserves the ID and exact inputs across timeouts and reloads.
A separately confirmed grant gets a new ID. Require reconciliation when the
outcome is uncertain and the original intent cannot be recovered.

### Commit one effect

Serialize by operation ID on the primary and use a permanent, unique
receipt bound to the verified operator, recipient, intent, audience and
body digest. Under current authorization, a matching receipt returns
the original success response, even across a UTC day boundary or after
exhaustion. Conflicting reuse returns a generic conflict. Within its
validity window a repeated proof can complete an uncommitted intent once.
The receipt prevents a second financial effect even after re-signing.

One policy row holds the issuer switch and ceiling in integer USD cents.
Only audited policy changes may update them. Lock that row and use one
database instant taken after lock acquisition for day attribution, the
ledger and the receipt. For a new operation check the recipient's
multi-account flag in the transaction. A later flag applies to subsequent
decisions. Reserve positive principal in one guarded update against the
locked policy. An exact fit is allowed. Reversals never replenish the
allowance.

Commit the balance increment, paid ledger movement, daily spend, receipt,
one operator audit through `shared::audit::record` and one player notification
intent in the same transaction. A failed write aborts all effects. Return
success only after commit acknowledgment. Deliver external notifications
asynchronously with a stable event identity.

### Keep one issuance authority

A bearer credential cannot issue discretionary grants. The operator
console uses the authenticated session wallet and requires explicit
confirmation of the grant and operation ID. It retains the session,
origin, write authorization and service configuration checks. The signed
endpoint requires separate release authorization and starts disabled.

Every entry point checks Credits write administrator membership. A
console operator also needs write access through the current session.
All operators share one receipt store and daily budget. Require the
environment ceiling to match the locked policy before any grant.
Restrict discretionary handlers without
disabling the store used by legitimate purchases. Payment evidence determines
the beneficiary and value of a purchase.

Before enabling signing, retire the former production writer and verify
that no environment accepts the same operators' signed requests under a
weaker policy. Keep that boundary through allowlist changes and rollback.
Pause issuance during administrator changes until all replicas have the
new configuration.

Seed the activation day once from reconciled, frozen positive USD grant
principal in the same UTC interval. Preserve actual prior spending, even
above the ceiling. At or above the ceiling the day has no remaining
allowance. Unknown or contradictory evidence keeps issuance disabled.
Reconcile all effects and outstanding requests before transferring
authority again.

## Consequences

The tool and issuer require a coordinated release. A permanent receipt
adds one record per successful grant. The policy lock serializes the small
volume of operator grants. Keep network calls outside the transaction.
Operators can pause grants centrally. A lost response is recoverable without
a second grant, and unverified payment recovery cannot authorize issuance.
