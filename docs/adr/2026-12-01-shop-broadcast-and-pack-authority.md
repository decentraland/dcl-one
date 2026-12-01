# Shop broadcast and pack authority

- Status: Accepted
- Date: 2026-12-01

## Decision

The relayer, broker, escrow and NAME routes on every Catalyst replica read
the operator's broadcast toggle and signer preference from one `shop.relayer_control` row. The row is initialized when
its table is created; starting a process or repeating a schema migration
preserves the operator's choice. Changes and their `ops.admin_audit` records
commit together. Reads and edits have a three-second deadline. Missing or
unavailable control state refuses new broadcast authorization.

A successful control read is the authorization boundary. Turning broadcasting
off prevents later authorizations; an operation already authorized may finish
its external calls. The control does not cancel transactions submitted to a
chain. The signer preference selects the meta-transaction route. Broker,
escrow and NAME operations require their configured direct signer and check
the enabled bit independently of that preference. The separate credits
settlement revoker retains its own behavior.

A local meta-transaction provider requires signature verification through its
RPC even while broadcasting is disabled or its signer preference is unavailable.
An operator change cannot turn skipped verification into an authorized send.
An upstream-only relay leaves that verification to its upstream.

New credit-pack purchases read the current active pack by its SQL primary key,
within three seconds, independently of the display cache. The successful read
admits those terms. An edit committed afterward does not change the admitted
terms; settlement continues to validate the stored purchase amount and credits.
This applies to Checkout Sessions, PaymentIntents and mock purchases.

## Consequences

Authoritative reads work across processes without a notification subscriber or
a background refresh dependency. The display list can retain its existing cache
lifetime. Control reads add small database lookups to authorization;
pack admission reads one indexed row instead of the cached list. Production
latency and throughput must be measured under the deployment's workload.

The existing Stripe request idempotency and purchase persistence sequence stay
in place. This decision does not add a durable offer before contacting Stripe,
or change recovery when Stripe succeeds before purchase persistence fails.

An existing database receives the new control table and its initial row through
the additive schema object pass. Drain older serving binaries before relying on
the shared control: those binaries use their own process flags and do not obey
this row. An operator's pre-upgrade in-memory setting is not recoverable from the
database; establish the intended durable setting before reopening broadcasts.
