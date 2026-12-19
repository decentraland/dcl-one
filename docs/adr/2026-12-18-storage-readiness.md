# Withdraw replicas on storage failure when explicitly enabled

A serving process can keep answering health checks after its blob trees
become inaccessible. Routing uploads to it can then fail even while a
second process has working storage.

Use one bounded filesystem probe per process to gate readiness, mutations
and garbage collection when `STORAGE_REQUIRE_AVAILABLE` is enabled.
Require pre-existing roots so an absent directory stays absent. Reuse a
short-lived result and keep a timed-out worker in its slot until it returns.
This bounds the number of blocking tasks a stalled filesystem can consume.

Keep liveness independent. A shared outage can remove the whole fleet
from readiness, so deployments opt in after provisioning all roots.
A writable but incorrect mount still passes. A probe cannot guarantee
that the next operation will succeed.
