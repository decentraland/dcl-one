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

### Delivery scope

The operator console is the first caller. The signed HTTP contract below
is a separate delivery. Until its handler and configuration are installed,
the balance path accepts reads only. Signed issuance requires a separate
activation even after installation.

### Authorize the confirmed operation

The signed client must sign a POST to `/users/{address}/credits` with the current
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

The console keeps the confirmed inputs and ID in tab session storage
for the signed-in operator until the outcome is known. Reloading restores
them without submitting. While pending, the fields are read-only and
revocation and ID replacement are disabled. A refused retry leaves the
original outcome uncertain. Clear a pending operation only after
reconciling it and confirming that it may have succeeded. Clearing
the tab record cannot cancel or reverse a grant. Closing a tab or
clearing its storage requires reconciliation if
the result is uncertain. The signed client retains the operation ID and a
fingerprint before sending each row. A retry preserves the ID and exact
inputs across timeouts and reloads.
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
intent in the same transaction. A failed write aborts all grant effects.
The console separately records a rejected submission after service admission
with the session actor and status, without the recipient or free text. Return
success only after commit acknowledgment. Deliver external notifications
asynchronously with a stable event identity.

### Keep one issuance authority

A bearer credential cannot issue discretionary grants. The operator
console uses the authenticated session wallet and requires explicit
confirmation of the grant and operation ID. It retains the session,
origin, write authorization and service configuration checks. The signed
endpoint requires separate release authorization and starts disabled.

Every discretionary grant requires membership in
`CREDITS_WRITE_ADMIN_ADDRESSES`. The console also requires an active
session with write access for a wallet in `ADMIN_ADDRESSES`. Both
checks apply to retries. The operator confirms the displayed recipient,
whole Credits, reason and operation ID before submitting the form.

All operators share one receipt store and a single UTC daily budget.
Configure `DAILY_GRANTER_LIMIT_CENTS` per environment. There is no default.
Require a positive configured ceiling equal to the locked policy
before any grant. An unset, invalid or mismatched ceiling refuses
issuance. An audited opening records the reconciled spend once. A restart
or retry cannot reset it.

Purchases retain their own payment verification and store. Payment
evidence determines the beneficiary and value of a purchase.

At opening, record evidence that clients in this environment display
and spend USD Credits. Test the pause procedure before enabling grants.
Pause discretionary grants before suspending USD Credits or transferring
issuance authority. The release owner approves the pause. An authorized
database operator sets `credits.grant_policy.enabled` to false on the
primary and records the approval, actor, reason and policy change in
`ops.admin_audit` in the same transaction. Resume only after the release
owner confirms the USD policy, operator membership and reconciled allowance.

Grants and retries require a lock on the enabled policy row. A grant
already holding the lock can finish first. Once the pause commits,
every replica using that primary refuses grants and retries until an
audited resume. The pause requires no deployment or cache refresh.

The console issues only USD Credits. A remote USD Credits flag change
does not pause console grants. The signed endpoint additionally requires
a fresh, healthy Core publication with `core-shop-usd-credits` enabled.
Only a deployment configured for signed issuance requests Core for this
check. A missing, stale or failed publication blocks signed grants.
Use a signing audience in only one environment.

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
