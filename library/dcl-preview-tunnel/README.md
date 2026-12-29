# dcl-preview-tunnel

The relay behind `dcl-scene-cli start --tunnel`: a creator's machine dials out one
WebSocket trunk (`/t/_connect`), the relay allocates a public `/t/<id>` route and
multiplexes inbound HTTP and WebSocket traffic back over the trunk. Configuration is by
environment; `dcl-preview-tunnel --help` lists every variable.

## Give the relay its own host

A tunnel carries a whole local preview, pages and scripts included, and the relay serves
them as they come. Whoever holds a tunnel token therefore runs script on the relay's
origin. The embedded player at `/t/<id>/play/` needs that origin's storage, workers and
cross-origin isolation, so the relay cannot sandbox the pages it relays.

Host the relay accordingly:

- Give it a hostname that serves nothing else: no node, no admin console, no site with a
  signed-in session. Never mount `/t/` as a location on another site's virtual host.
- Prefer a separate registrable domain (`tunnel-example.org` beside `example.org`) over a
  subdomain of a site that sets domain-wide cookies.
- Set `PUBLIC_BASE_URL` to that origin, `https://<tunnel-host>` with no path. The relay
  refuses to start when it carries a path.
- List your other sites in `TUNNEL_SITE_ORIGINS` (comma-separated). The relay refuses to
  start when `PUBLIC_BASE_URL` is on the same host as one of them, on any port or scheme.
  A node's `PUBLIC_URL`, when present in the relay's environment, is checked the same way.
  Loopback hosts are exempt, for a relay beside a node on one machine.

The check compares what you declare; it cannot see a reverse proxy that maps the relay
under another site, so the first rule stands on its own.

## What the relay enforces on every tunnel

- Trunks need one of `TUNNEL_TOKENS`, unless `TUNNEL_ALLOW_ANONYMOUS=true` (a local relay
  only).
- A visitor's cookies and non-bearer `Authorization` never reach an agent.
- Response headers with an origin-wide effect (`Set-Cookie`, `Service-Worker-Allowed`,
  `Clear-Site-Data`, `Strict-Transport-Security`, reporting and client-hint headers) are
  dropped, and a service worker script is served only under `/t/<id>/`.
- Every relayed response carries `X-Content-Type-Options: nosniff`, replacing the agent's.
- A request body is at most `TUNNEL_BODY_MAX_BYTES` (8 MiB) and a visitor's websocket
  message at most `TUNNEL_WS_MESSAGE_MAX_BYTES` (1 MiB); a larger body gets `413`.
- The relay holds a request body in memory until its agent has it, and counts its bytes
  as they arrive. One tunnel holds at most `TUNNEL_BUFFER_MAX_BYTES` (32 MiB) of request
  bodies at a time and the relay `TUNNEL_TOTAL_BUFFER_MAX_BYTES` (256 MiB) across its
  tunnels. Past either, a request with a body gets `503` and can be retried.
- Websocket messages on their way to an agent do not share that budget. Each tunnel has
  room for one full message (`TUNNEL_WS_MESSAGE_MAX_BYTES`) beside it, and a visitor's
  socket waits for room instead of closing, so uploads never disconnect a websocket.
- These bounds count the bytes of a body that have arrived and whole websocket messages.
  A message still arriving is held by its own socket, up to the message limit for each
  open socket, of which a tunnel has at most `TUNNEL_MAX_CHANNELS`.
- A response ends normally only once its agent has sent all of it. When the agent's local
  read fails, the trunk is lost, or a visitor leaves 256 frames unread and takes none for
  five seconds, the visitor's download fails instead of ending short.
- An agent that takes no trunk write for three ping intervals is dropped like one that
  misses its pings, which frees what was queued for it.
- A body crosses the trunk in frames of 64 KiB, and no trunk message is over 16 MiB,
  the limit both the relay and `dcl-scene-cli` set on what they read.

## Limits

Tunnels on one relay share its origin: a page in one tunnel can read the browser storage
of another and fetch its routes. Hand tokens to people you would let do that. Separating
tunnels takes one origin per tunnel (`<id>.<tunnel-host>`), which the relay does not
implement.
