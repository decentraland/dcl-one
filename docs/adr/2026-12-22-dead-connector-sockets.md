# Closing sockets to a connector whose node vanished

Status: Accepted

Date: 2026-12-22

## Context

A client's `/ws` passes through the gateway to the process that holds the
[connector role](2026-12-11-connector-role-lease.md). If that process's node
vanishes, nothing closes the TCP connection. Readiness withdraws the address and
nginx reloads, but the old nginx worker keeps the socket until it exits, up to
`GATEWAY_WORKER_DRAIN_SECONDS` (600 by default). The player gets no island
changes for that long.

A browser cannot send a WebSocket ping, and released desktop clients disconnect
when they receive one. The gateway has to notice.

## Decision

The gateway image's nginx carries [a small patch](../../infra/gateway/nginx-dead-upstream.patch).
With `proxy_socket_keepalive on`, it also sets `TCP_USER_TIMEOUT` to 30 seconds
and starts keepalive probes after 15. The gateway turns that on for the
connector routes only. The kernel then closes a socket whose peer acknowledges
nothing for 30 seconds, and nginx closes the client's.

The signal is the peer's kernel, not readiness. A connector that is slow,
paused, withdrawn or handing over still acknowledges, so its sockets stay, and
so do sockets kept by an old worker after a reload.

## Alternatives

| Option | Result |
| --- | --- |
| `proxy_socket_keepalive on` in stock nginx | A client that keeps sending leaves data unacknowledged, and probes wait while it is. The socket stayed open for 605 s, as without the setting |
| `net.ipv4.tcp_retries2=6` | Closes in 26 s, but Kubernetes does not count it as a safe sysctl, so each node must allow it. It also applies to every client socket in the pod |
| Close sockets to an address readiness withdrew | Withdrawn does not mean dead. Nginx cannot close sockets by address, and doing it from outside needs privileges the gateway drops |
| Stop the old workers early | Also cuts healthy uploads, downloads and sockets |

## Consequences

- Each nginx upgrade must keep the patch applying. The image build fails if it
  does not, and the tests that run in the image fail if it has no effect.
- With another nginx the setting has no useful effect and the old limit applies.
- A connector that reads nothing for 30 seconds while data waits for it loses
  that socket too.
- A network break of 30 seconds between the gateway and the connector closes
  sockets that could have recovered. Clients reconnect.
