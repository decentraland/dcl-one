# Share Content cache checks on each replica

## Issue

Every serving replica checked the deployment cache epoch once a second and separately loaded the stored remote denylist every 30 seconds. With more replicas the number of repeated database reads grew even when nothing had changed.

## Decision

Register both readers with the existing five-second shared cache probe. A successful administrative flush signals peers after commit. The epoch only advances, and request cache hits keep using local memory. A missed signal falls back to the probe and the response memo still expires after five seconds.

The fleet lease holder still downloads remote lists. It signals peers after committing changed lists. Statement triggers track changes to source membership and IDs, including direct SQL edits. Updating a fetch timestamp alone leaves the revision unchanged. Readers check the durable revision before loading the full list. Missing sources retain their last good values. Operator rules remain independent.

## Reduction and rollout

Two standalone periodic jobs join an existing probe. Both readers retain independent progress and error reports. Install the new triggers before activating the readers. During a rolling deployment, the probe sees commits from older writers even when they send no hint. The delete uses a fresh PostgreSQL plan for each incoming ID array. See the [write measurements](../../DATABASE.md#remote-content-deny-lists). Monitor propagation time, failed probes and the remote reader during a rolling deployment.
