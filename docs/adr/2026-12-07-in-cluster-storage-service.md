# ADR: Hosted scene servers reach world storage inside the cluster

- Status: Accepted
- Date: 2026-12-07

## Context

Hosted scenes run one per pod, each a headless engine with the scene runtime beside it. A
scene's SDK addresses world storage at `storage.decentraland.org` (`.zone` on a `.zone` realm).
A native scene server routes those requests to its configured storage service, with the same
path and query, and signs them with the scene's storage delegation
(`rendering/bevy-explorer/docs/guidelines/security.md`, "Scene signed fetch"). A delegation is
scoped by origin, so the storage service needs an origin of its own.

Today world storage is served under a path of the node's public host. A public storage host
would need its own DNS name and certificate, and the gateway's per-client rate limits would see
every scene pod's requests through the same public path. The hop from the load balancer to the
gateway, and from the gateway to the API process, is already plain HTTP inside the cluster
network.

## Decision

Hosted scene servers reach world storage through an internal gateway that serves storage only,
over plain HTTP inside the cluster network. The multiplayer controller gives each scene engine
that gateway's service name as its storage service,
`http://<name>.<namespace>.svc.cluster.local[:port]`. The engine and the controller accept an
http storage service only in that exact form: lowercase DNS labels, an optional port from 1 to
65535 without a leading zero, and no path, credentials, query, fragment, IP literal, trailing dot
or short name (`common::storage_route` in the engine, `services/catalyst/multiplayer/src/config.rs`
in the controller). Any other http value stops the engine at startup with exit status 78.

The engine attaches a scene's storage delegation over http only on an exact scheme, host and port
match with that service, and only to requests the route rewrote from the hardcoded storage hosts
on a server. Clients, and servers whose storage service is a hardcoded host, delegate over https
only.

A rewritten request goes through a client of its own: redirects off, its own connections, and a
resolver that answers only for the storage service's host and only when every address is
private (RFC 1918 or IPv6 unique-local; never loopback, link-local, shared, IPv4-mapped or
public). Every other scene request, including one a scene addresses to the internal service name
itself, keeps the public-only client.

The deployment must hold two requirements, which the engine does not check:

- The internal gateway runs in its scene-storage mode (`GATEWAY_MODE=scene-storage`, rendered
  by `infra/gateway/gateway.py`): it serves only the storage paths a scene's SDK sends
  (`/values`, `/players`, `/env`), forwards them to the API process, and answers 404 to
  everything else.
- The scene pods' network policy allows egress to that gateway's pods on its storage port
  alone, beside the egress the pods already have, so the in-cluster client reaches nothing else
  inside the cluster.

The reasons are the ones above: the internal service needs no public host or certificate, the
gateway can apply its storage limits per pod instead of per shared public address, and the
delegation crosses only the cluster network, where the hops from the load balancer onward are
already plain HTTP.
