# Cast renders slides in a supervised local process

Accepted on 2026-12-22.

## Context

A scene owner shares a document URL with Cast. Catalyst checks the room and
bot credentials and fetches the document with its existing URL protections.
PDF and PPTX parsers can allocate from file contents and run for longer
than a caller is willing to wait. Timing out a blocking task leaves that
code running in the API process.

## Decision

Keep the presenter on the realm's Catalyst primary. It owns admission,
downloads, room membership, credentials, session state and cancellation.
Keep the [LiveKit bot](2026-11-17-cast-presenter-bot-process.md) responsible
for publishing frames and playing embedded media.

For each requested slide or embedded clip, start the same executable in
a private rendering mode before server configuration, V8 and Tokio. The
parent clears the environment and sends an operation and the original
file over a pipe. The child parses the deck and returns a bounded frame,
slide metadata and optional PNG, or a single bounded clip. It receives
no LiveKit or streaming credentials. It uses the existing Rust renderers
and does no fetching. The parent waits for successful exit before using
a result. Cancellation or timeout kills the child. Its slot stays occupied
until the supervisor has waited for it.

If a slide change times out or the started worker exits without a valid
reply, the presenter stops that session. This prevents queued navigation
from immediately repeating a resource-limit kill. A busy pool or an
explicit slide rejection leaves the session on its previous slide. A
decoder panic that unwinds during rendering becomes a slide rejection.
The worker discards the document and exits after the reply.

This keeps the existing [client composition](2026-11-20-cast-client-composition.md)
contract and needs no separate service, shared filesystem or office suite.
An external converter would add another recipient for document contents.
A persistent pool would retain decoder state across requests and need a
protocol for recovery from a wedged job.

## Costs and limits

The primary keeps the original upload for the session and caches the same
eight pictures when composition is enabled. Each navigation parses the
file again. This trades CPU and startup latency for short-lived parser
state. The existing presentation limit and 100 MiB file limit still apply.
Configure a finite session limit when bounding total retained memory.

At most four workers run per presenter. A request waits ten seconds for
a slot. Each worker gets 30 seconds of wall time and 20 seconds of CPU
time. Linux applies a 1 GiB address-space limit and disables core dumps.
Windows uses a job object with a 1 GiB process memory limit, a user-time
limit and one process. Failure to install limits rejects the operation
before parsing. Unix development hosts use their native resource limits.
Their memory accounting can differ from Linux. macOS refuses an
address-space limit below what the process has already mapped, so its
workers have no memory limit. Validate the limits and the service's total
memory budget on the target image before deployment.

This boundary contains parser crashes and limits work. It runs under the
service identity and is not a filesystem or network sandbox. Revisit the
limits and process model if supported decks exceed the budget, navigation
latency becomes unacceptable, or isolation requires a separate OS identity.
