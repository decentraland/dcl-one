# Security

## The model

Scene code is untrusted. It runs in a wasm guest, the [scene container](scene-container.md),
and whatever that guest's module may ask of its host, a scene may ask: nothing inside the guest
is a guard, and neither is anything written in JavaScript around it. Where a scene runs in a
JavaScript engine instead (V8 on native with `--v8`, the worker's own engine on a web page
opened with `sceneJs`, both for debugging a scene), the JS op surface is not a security
boundary and cannot be made one: an allowlist in the sandbox does not stop a scene reaching an
op through the deno object or by reloading the wasm bundle. All security is memory protection:

- A scene's code and data are in a wasm memory of its own, and it reaches its host only
  through the guest's imports.
- Scene code never has access to engine memory.
- The signing key never lives in a process that runs scene code.
- Privileged operations exist only as messages on the `SystemApi` channel, and the engine
  decides who holds a sender for it.
- The engine stamps which scene sent each message; a scene's identity is never read from the
  message itself.

How this lands on each platform:

| | Native | Web |
|---|---|---|
| Scene isolation | One Wasmtime store per scene inside a scene host. The desktop and headless default share one host; the headless server's `--scene-hosts per-scene` gives each scene its own process. The launcher gives hosts an empty stdin and routes stdout and stderr to the engine log | One sandbox worker per scene, with wasm memories of its own: the scene runtime's and the guest's |
| Engine boundary | Process boundary; the sidecar talks to the engine over a pipe | The `dcl_wasm` relay runs in the engine's memory and copies messages wasm to wasm |
| Signing key | Engine process (`wallet`) | The shell page, a separate process from the app page; the engine asks it for each signature through `wallet::remote_signer` |
| SystemApi sender | Given to the scene the engine marks `is_super`; the engine forwards `SystemApi` only from the sidecar running that scene, while it runs. On the desktop every scene shares the sidecar that runs the system scene, so this separates nothing there; it does where scenes get their own sidecar | Held by the engine-side relay for the one scene the engine marked super; any other scene that sends a `SystemApi` message is ended |

The engine validates every frame the native host sends. A host speaks only for the scenes
the engine assigned to it. Scenes in a shared host rely on Wasmtime store isolation, or V8
isolate separation when debugging with V8. With `--scene-hosts per-scene`, loss of a host
ends only its scene (`crates/dcl_deno_ipc/src/pool.rs`). Both processes run under the same OS
identity. Where OS policy permits it, native code in the host can signal the engine or access
its open descriptors. Restricting that access requires OS sandbox policy.

A scene's fault is to end that scene and no other. A guest's memory stops at 512 MiB, where a
script is refused more as an error it can catch: natively the store holds it to that, and on
web the guest's module declares it as its maximum, which the interpreter guest's build checks
and a scene's own module has to do to start on either platform. Natively its wasm stack stops
at 4 MiB; a trap, or a panic on the scene's thread, ends the scene; and a
scene that does not answer within the engine's limit is killed at the next check of its kill
flag, which a running guest meets every 100 ms (`crates/dcl_wasmtime/src/wasm_guest.rs`,
`crates/dcl_wasmtime/src/lib.rs`). On web the worker is terminated. Nothing bounds what the
scenes of one sidecar use together: on a scene server that is the orchestrator's, by where it
places scenes, and a client sets no limit on how many scenes it runs.

## Rules

**Privilege is granted in Rust, never checked in JS.** Anything a scene must not be able to do
by default goes over `SystemApi`, not `RpcCalls` (every scene has that queue). Do not add
allowlists, op filters or "is this the system scene" checks in `sandbox_worker.js` or any other
JS, the guest's own (`scene-runtime/js-guest/src`) included; they are not a guard and future
code may come to rely on them. On web the relay already
validates the caller (`crates/dcl_wasm/src/inner/relay.rs`, the `ToEngine::SystemApi` arm). If
caller validation ever needs extending, extend the relay. When reviewing a new scene capability
ask: what stops this in Rust if the scene reaches the op directly? A scene in the container
reaches the engine through `crates/dcl_js/src/guest_api`: read each method's request as
written by the scene.

**A host function a guest calls never panics, and reads the guest's memory only through
checked ranges.** A scene chooses every pointer, length and message its guest hands the host
(`imports` and `engine_imports` in `crates/dcl_wasmtime/src/wasm_guest.rs`,
`deploy/web/engine/scene_guest.js`). A panic there ends the scene; an abort ends the sidecar
and every scene in it. A module the guest hands the host to compile (`jit_compile`) is given
the guest's own memory, table and exports and nothing else. Neither host takes one over 4 MiB
or one that brings a memory of its own, or more than 1,024 from one guest; a module refused
leaves its functions interpreted.

**The signing key stays in a process that runs no scene code, and signing stays in the
engine.** On native the wallet lives in the engine process and never goes to the sidecar. On web
it lives in the shell page, and the engine asks the shell for each signature. A scene that needs
a signed request supplies method, URL and body only; the engine builds the signed metadata
(realm, profile, scene) from its own state. Do not add a path that hands a scene, the sidecar, or
the app page anything derived from the key, and do not let scene-supplied metadata into a
signature.

**The engine validates each host's frames and authority.** A frame over the size limit, cut
short, read too slowly, or undecodable ends the connection. The engine decodes with
MessagePack's bounded default nesting. The bundled host ends an ordinary scene that exceeds
its 4,096 open reply-channel limit. An oversized or unencodable response ends its source scene.

Host readers reserve twice the frame length against a 3 GiB accounting budget before reading
its body. Capacity is released when the decoded message is handed on or its read is abandoned.
Smaller frames can use available capacity for up to 10 seconds before a waiting reader joins
the FIFO queue. Its total wait also depends on earlier holders releasing their frames.

The engine accepts the connection from the process it started. It delivers responses only for
scenes it assigned to that host and honors `SystemApi` only while the host's system scene is
live. A killed scene's final responses can arrive for a short retention period. The engine drops
new immediate RPCs and snapshot comparisons for that scene. It records a warning on the first rejected host message per connection, including responses
for unassigned scenes and unauthorized `SystemApi` messages.

A per-scene host waits for space in the renderer's bounded response queue. Shared headless drops
a response when the queue is full. Desktop ends the shared connection. The engine also ends a
host that takes more than 10 seconds to read a frame.
`crates/dcl_deno_ipc/src/engine_ipc_tests.rs` checks the engine side of the connection.

Opening more reply channels than the connection can hold ends the connection. When the
shared allowance is full, the host defers unpublished reply-bearing RPCs. They become
ineligible for dispatch after two seconds in the deferred queue. A blocked pipe can delay
the writer's next check. The queue holds at most 32 RPCs and 1 MiB of encoded requests per scene, and
1024 RPCs and 8 MiB across ordinary scenes in each host. The system scene has a separate
queue with the same per-scene limit of 32 RPCs and 1 MiB and first access to reserved reply
capacity. The renderer limits each host connection to 65,536 reply
channels. The bundled host limits ordinary scenes to the first 61,440 slots so 4,096 remain
available for the system scene. The system scene may use any otherwise available slot.
The host reclaims capacity when the renderer acknowledges dropping the sender.

The byte and call bounds cover deferred calls. The ordinary and system registration queues
hold up to 1,024 and 64 registrations respectively. Each scene can have at most 32
registrations waiting in ingress. The writer releases the ingress permit when it takes the
registration. A scene at its limit leaves room for other scenes, and tick queues use separate
capacity. System API submissions and channel-close notices use
separate unbounded ingress queues.
The host serves queued scenes in turn and preserves each scene's deferred RPC order. Tick
frames retain their channel-free RPCs in order and can carry the earliest reply-bearing RPCs
that fit. The host queues surplus reply-bearing calls separately. Notifications in a tick can
reach the renderer before an earlier call held in that queue. If a standalone channel-free
call needs room in a full queue, the host can refuse still-unpublished calls
in that scene's queue to keep the channel-free call in order. On timeout or queue overflow,
the host reports overload before dispatch. It discards queued calls whose scene unloads
or whose caller cancels. An already deferred request can be refused if its scene reaches
the per-scene reply limit while it waits. Trusted system streams report overload when first read.

A native subscription receipt confirms the host wrote the registration to the renderer
pipe. The engine validates and delivers that frame separately. Its response channel uses
the shared or per-scene delivery policy above. Registrations after the pipe write share that
downstream response queue and the ordinary reply-channel accounting. There is no separate
registration pacing budget between pipe write and renderer dequeue. Permission checks,
subscription installation, and stream delivery follow those steps.

**On web, the HUD never touches `localStorage`.** The app page and the sandbox workers share an
origin with the shell page that holds the key. The first `localStorage` read loads the origin's
whole storage area into the app process, where scene code runs. `app.html` throws on any access
in shell mode; HUD preferences go through `library/explorer-core/lib/prefs.ts` (IndexedDB). Only the shell
(each host's shell, such as `react-web/src/shell/main.ts`, and the sign-in code it owns) may read it. The same reasoning applies to
anything secret: it must not be in the app process at all.

**Scenes reach no origin storage**, on native or web, system scenes included: no
`sessionStorage`, IndexedDB, Cache Storage, OPFS or file system. A scene's `localStorage` is the
engine's, scoped to the scene and the signed-in player. A scene in the container has no browser
global at all: its `fetch`, `WebSocket` and `localStorage` are the guest's own objects over the
host's services. The worker it runs in is stripped all the same, and that is what a page opened
with `sceneJs` relies on. Before loading modules or scene code,
`scene_global.js` removes every property outside the worker allow-list from the worker global,
its prototype chain up to `Object.prototype`, and `navigator`. Startup stops if an unlisted
property cannot be removed. The sandbox installs the policy-controlled `fetch` as the worker's
only fetch binding. `createSceneFetch` builds every request it sends, direct or routed through
the node, with `credentials: "omit"` and `cache: "no-store"`. Native scene fetch also has no
HTTP cache, and browser scene requests leave the page's cache untouched. The wrapper strips
the `X-IPFS` header for pages still controlled by an older service worker that uses it for
content caching. Request routing and the five-send limit use functions captured at load.
`WebSocket` uses the browser's handshake and can carry the target host's cookies. A container
scene's permitted requests and sockets are sent by that same `fetch` and by the worker's
`WebSocket`, called from the scene runtime's Rust once `dcl_js::request_policy` and
`dcl_js::socket_policy` have allowed them (`crates/dcl_wasm/src/inner/op_wrappers/guest.rs`).
On native neither the container's host nor the V8 runtime gives a scene
storage besides that `localStorage`. Any other state a scene must keep goes through
an engine API that scopes it, not a browser store.

The interpreter guest has its own `URL`, `URLSearchParams`, `Headers`, `Response`, `Blob`,
`FormData`, `ReadableStream`, `Event`, `EventTarget`, `atob` and `btoa` on either host,
written in JavaScript (`scene-runtime/js-guest/src/web.js`): they reach nothing but the host's
services. A scene run in the worker's own engine retains the browser's, for compatibility with
existing scenes; V8 on native does not install them as globals.

**On native, never `Path::join` or `PathBuf::push` with a component from outside.** Content
hashes, content-map keys, entity ids, scene file names, URLs, RPC arguments: anything that
arrived from a content server or a scene. `join` replaces the base when the right side is
absolute, no `..` needed, and `Path::is_absolute` is not a sufficient guard on Windows (`C:x`
and `\x` both discard the base). Use `JoinRelativeExt::join_relative` from `common::util`,
which returns `None` for prefix, root and parent components. Asset paths are contained by
`content_file_path` and `resolve_content_uri` in `crates/ipfs/src/ipfs_path.rs`; bevy's own
`UnapprovedPathMode` is set to `Allow` deliberately, because its check only admits paths under
the executable's assets directory and the ipfs cache lives elsewhere.

**Always ask whether new functionality should exist in headless mode.** The headless build is
the authoritative scene server. It runs scene code with no user present, and it is never a
system scene. A capability the server can never legitimately use (opening a URL, writing the
clipboard, anything that touches the host OS or a page) must be excluded from the headless build
at code level, not merely denied by the permissions table: a config-driven deny is one edit away
from being an allow. The scene promise still gets answered, with a denial.

**Where a native build runs scenes in V8, its callbacks must never panic, and the stack-trace
callback runs no scene code.** Scene
code reaches the isolate's stack-trace and WebAssembly-result callbacks without any op, and a
panic there aborts the sidecar. `crates/dcl_deno/src/js/isolate_hooks.rs` replaces deno_core's:
stack text is built from data properties with bounded strings, so a scene's own
`Error.prepareStackTrace` is not called, and a compile result is settled without assuming the
promise is still usable while the scene is terminated.

**On the scene server every hosted scene is a portable.** `reconcile_scene_rooms` (in
`src/bin/headless.rs`) re-inserts any wanted scene missing from `PortableScenes`, so a
scene-callable path that adds or removes portables (`spawn`, `kill`, `exit`) refuses in
`server_mode()` and answers the promise with a denial; otherwise a tenant scene restarts itself
in a loop on the shared engine.

**Every scene asks through one permission path: the stored rules, then the per-use prompt.**
A new kind of scene or portable (a smart wearable, say) resolves there too, with no gate that
answers first from a manifest or an up-front grant; the per-use prompt shows the player what is
asked each time. Fetch and WebSocket go through that path on both platforms: a scene in the
scene container reaches the network only through its host, which asks `Fetch` and `Websocket`
per use (`crates/dcl_js/src/request_policy.rs`, `crates/dcl_js/src/socket_policy.rs`), as V8
does where a native build runs scenes in it (`crates/dcl_deno/src/js/fetch/mod.rs`,
`crates/dcl_deno/src/js/websocket.rs`). Both default to allowed, so a player is asked only
after choosing to be. The one place they are not asked is a web page opened with `sceneJs`,
where scene code runs in the worker's own JavaScript engine with the sandbox's `fetch` and the
browser's `WebSocket`; that switch is put to the user before the page boots. On web, WebSocket
handshakes use the browser's WebSocket transport.

**A native scene that runs in V8 has its own heap cap and ArrayBuffer budget.** Crossing either
requests termination of that scene (`crates/dcl_deno/src/js/mod.rs`, `array_buffers.rs`). Backing stores
count toward the budget until V8 frees them, including stores awaiting collection. A request
of at least 64 KiB is refused if it would push the count past twice the budget. Smaller requests
bypass the budget ceiling. Every scene-reachable path that requests a large store must handle
refusal. Keep `ImageData` out of the scene globals because its allocation can abort the sidecar
on failure. The budget excludes buffers V8 adopts from Rust memory, Blob parts, resizable and
growable buffers, and WebAssembly memory.

## Network capabilities

Use engine-assigned scene identity for permission grants. Native Fetch and WebSocket use the
[Explorer address checks](../../source/crates/common/src/util.rs). The Catalyst forwarder for
routed web Fetch uses the [guarded `dcl-http` client](../../../../library/dcl-http/src/lib.rs).
Check the addresses each Rust transport actually dials, including addresses selected after a
redirect where supported. Keep link-local and metadata addresses blocked. State the scope of each
transport and platform in the [running guide](running.md).

Scene connections may reach `198.18.0.0/15`, because fake-IP proxies (Clash, sing-box, Surge)
resolve every hostname into it. On a machine running one, the proxy resolves and dials the real
target itself, so the address check covers only IP literals there. Scenes block the local-use NAT64 prefix
`64:ff9b:1::/48` because its IPv4 address layout is site-specific. On networks that use
this prefix for DNS64, scenes cannot reach IPv4-only destinations through that translator. The address check cannot identify a network's custom NAT64
prefix. For those prefixes, the translator controls access to the underlying IPv4 network.

The native scene HTTP client ignores automatic proxy settings so the engine checks
the addresses it dials. Native scene Fetch fails where an HTTP proxy is required
for outbound connections. This policy is separate from the backend URL guard.

On the web, the service worker adds a `Content-Security-Policy` to the
sandbox script's response that allows `eval` and wasm while blocking script, module, worker and
font loads. The [sandbox policy check](../../source/deploy/web/engine/sandbox_policy.js) verifies
that a `data:` module import fails before the worker takes a scene. If the check fails, the host
waits briefly for the service worker to take control and retries once. A sandbox that still lacks
policy after the retry drops the scene without running it. The HUD shows a notice without blocking
the session.
New sandboxes can start as soon as the current service worker controls the page.

For signed service routing, verify the path the destination actually checks against the real
proxy rewrite. Reject paths whose interpretation can shift the request to another service
during URL normalisation or proxy decoding. Validate untrusted path parameters as single
segments before building the URI. Backends may trust a forwarded path only on a connection
from a trusted proxy that overwrites the client-supplied header.

## Scene signed fetch

For `signedFetch` and `getHeaders`, scene-runtime Rust hashes the UTF-8 bytes of the
snapshotted body before queuing the signing request. An empty string produces the SHA-256
digest of zero bytes. An absent or null body omits the digest. The engine accepts a supplied
digest only if it is exactly 64 lowercase hexadecimal characters. It places the digest in
`hashPayload` and builds the scene, realm and delegation claims from trusted state. The
launch domains `decentraland.org`, `decentraland.zone` and `decentraland.today` select
`org`, `zone` and `today` respectively. Other domains use `org`.

Body-bearing calls require a signer that returns a valid body hash in its signed metadata. If a
new scene runtime is paired with an older engine that does not supply one, the call is rejected
before `signedFetch` sends a request. Bodyless calls retain their existing compatibility. The
signature binds the normalized request path. Callers using `getHeaders` must send the same method,
URL and body they supplied for signing.

A service that relies on a signed body must require `hashPayload` and compare it
with the SHA-256 of the bytes it receives before it processes the request.

## Reviewing the scene sandbox

Apply the [security rules](#rules) and trace the changed path from scene code to its effect.
Always use the shared checks below. Use the container checks for the scene container and its
two hosts, the web checks for browser workers and their WASM relay, and the native checks for
the scene sidecar in desktop and headless builds. Apply each that a change reaches, and all of
them when it affects shared code. For each target and mode, record
which checks apply, which evidence is missing, and why any check is out of scope.

### Shared contracts

- **Authority and storage.** Verify engine-assigned identity and Rust authorization at the receiver,
  including `SystemApi` access and the signing-key boundary. Verify `localStorage` stays scoped
  to the scene and signed-in player, with access denied when player identity is unavailable or
  the runtime is an authoritative scene server. For signed requests, follow the
  [signed Fetch contract](#scene-signed-fetch) through the destination and any service rewrite.

### Scene container

- **Host imports.** For each import a guest is given (`imports` and `engine_imports` in
  [the native host](../../source/crates/dcl_wasmtime/src/wasm_guest.rs),
  [the web host](../../source/deploy/web/engine/scene_guest.js)), check that every pointer and
  length is read through a checked range, that no path panics on what a scene sent, and what a
  refused call answers. Check that the two hosts answer alike.
- **Limits and containment.** Check the store's limits, the wasm stack, the epoch check and the
  kill flag, and that a trap, a refused allocation and a kill each end one scene and leave the
  others running. For a module the guest hands over to compile, check what it is linked to and
  what bounds the host's work on it.
- **The scene API.** For a method of [`dcl_js::guest_api`](../../source/crates/dcl_js/src/guest_api),
  read the request as the scene's own: identity and permission come from engine state, the
  network goes through `request_policy` and `socket_policy`, and a service only the guest's
  runtime calls is as reachable as one a scene imports.
- **What the guest is built from.** Review the QuickJS patches and the pinned `rquickjs-sys`
  crate and checksum when they change
  ([the build script](../../scene-runtime/build_js_guest.sh)), and that a packaged sidecar
  carries the runtime it was built with (`embed-scene-runtime`).

### Web scene workers

- **Worker startup and memory.** Follow the service-worker-controlled bundle and effective CSP
  through loading, redirects and startup failure. Keep scene code from running without required
  policy. Inspect scene, worker and navigator capabilities for modules, network and origin storage.
  Check per-scene WASM memory and relay ownership when the worker or relay changes.
- **Browser storage.** Review the worker's
  [OPFS backing store](../../source/crates/dcl_wasm/src/inner/local_storage.rs). Verify that startup
  opens scoped handles before the worker removes origin storage APIs. A worker that starts signed
  in retains only the player's file handle. The sole retained directory exception is for workers
  that start before sign-in. That handle spans the scene's player files. The first storage request
  after sign-in consumes it for a one-time asynchronous open. The request returns an error while
  the file opens. A failed open leaves storage unavailable for that worker. Keep the origin root
  and shared files out of scene reach. Verify that every operation uses `dcl_js::storage_address`
  and checks the player bound to the open file. Operations deny missing identity, scene-server mode,
  or a mismatch with the player whose file is open.
- **Browser transports and APIs.** Check policy-controlled scene Fetch on direct and routed paths,
  including omitted ambient credentials and no use of shared caches. Review the browser WebSocket
  handshake separately, including destination cookies. Retain supported worker APIs and message
  scheduling such as `MessageChannel`. Use Chromium regressions for the affected worker and loader
  paths. See [Web platform guidance](platforms.md#web).
- **Routed Fetch.** Follow the browser route into the Catalyst
  [node forwarder](../../../../services/catalyst/src/scene_proxy.rs) where used. Verify the host
  allowlist and guarded public DNS and dial policy. Verify that it returns the upstream 3xx status,
  drops `Location`, and follows zero redirects. Review both header allowlists. Forward request
  `authorization` and `x-identity-*` headers only to approved destinations. Keep browser cookies
  and node-internal headers out of upstream requests. Strip `Set-Cookie` and upstream CORS grants
  from responses. Check the per-client-address forward budget and request and response body bounds.
  Verify the concurrency permit lasts until the response ends or is dropped. Check both browser
  and Catalyst forwarder coverage when the change affects both sides.

### Native scene runtime

- **Desktop and headless sidecar.** Check timers, scheduler fairness, host memory, IPC and
  pending work. Trace receiver ownership, capacity release and failure containment for the
  applicable host placement and process boundaries. For a build that runs scenes in V8 (the
  sidecar's `v8` feature), also review Deno op registration, Rust argument validation, and V8
  and Wasm callbacks through isolate termination, V8 heap, off-heap and Wasm allocations, and
  upstream bindings and local overrides when pins or vendored files change.
- **Native storage.** Review the container host's
  [store](../../source/crates/dcl_js/src/local_storage.rs), one file per scene in the scene's
  storage folder, and for a V8 build the sidecar's
  [SQLite store](../../source/crates/dcl_deno/src/js/local_storage.rs). Verify the directory
  comes from the engine's scene storage identity and each operation scopes keys by player address,
  including listing and clearing. Check the directory and file access under the native host
  policy when host placement or OS confinement changes.
- **Native transports by mode.** Review Fetch and WebSocket policy for the dialled destinations,
  following applicable DNS, redirects and proxy paths. For desktop prompts, compare what is shown
  with the transport's destination. WebSocket shows its parsed origin. Fetch shows the supplied
  request URL. Record the missing parsed origin in Fetch's prompt as a presentation gap. Review
  authoritative headless policy without a player prompt, including disabled automatic Fetch
  redirects and excluded desktop-only capabilities. Verify preview and desktop system-scene
  private-network exceptions separately from ordinary desktop and authoritative production policy.
- **Native host startup and isolation.** For host changes, check the production child environment,
  IPC admission and cancellation before privileged side effects. The [shared sidecar](#the-model)
  relies on the isolation between its guests and starts without an in-host OS policy or readiness handshake. The
  [image smoke](../../../../apps/bevy-explorer/image-smoke.py) exercises container restrictions.
  Review newly introduced startup controls as changes to that baseline. Check Landlock or seccomp
  where the reviewed Linux headless configuration uses them. For required in-host confinement,
  verify that startup fails closed before any scene runs. When a readiness handshake is present, verify scene
  assignment waits for it. For image enforcement, require evidence from the production image launch
  with the claimed controls enabled.
- **Native build and CI.** The Explorer's default sidecar links no V8; what follows is for a build
  that does, and for Catalyst. Check each prebuilt `librusty_v8` archive against the consuming workspace
  and target. Explorer's [native Nix package](../../../../infra/packages/bevy-explorer-native.nix)
  derives the version from the [Explorer lockfile](../../source/Cargo.lock). Verify that
  `v8Hashes.x86_64-linux` matches the archive for that target. For Catalyst, compare the
  [Nix archive default](../../../../infra/packages/librusty-v8.nix) with the
  [Catalyst lockfile](../../../../services/catalyst/Cargo.lock). Check the selected platform hashes.
  For an archive change, use build evidence that consumes the revised archive on the affected
  target. Examples are `nix build .#bevy-explorer` on x86_64-linux, `nix build .#catalyst`, and the
  [Catalyst Rust tests](../../../../.github/workflows/development.yml) when they use the scoped
  archive. Review Deno versions and sources in the consuming Cargo lockfile. For runtime changes,
  use native Test Suite for affected operating systems and Headless Smoke when the headless path
  changes. See the [native platform guidance](platforms.md#native).

### Review evidence

Follow the [review bar](review.md#what-a-review-covers) for what was built, run or read. Record
the PR base and head SHAs, affected platform and host mode, and the limits the reviewed production
path exercises. Distinguish controls on `main` from controls inherited from stacked changes.
Verify inherited controls at the recorded base. Report skipped or missing evidence as coverage
gaps. Apply the review bar's severity to observed defects. Confirm the live PR base and head
SHAs still match those recorded before issuing the verdict. For approval, merge or rollout claims,
cite evidence separately from CI.

## Reporting

Do not disclose a security problem in a public issue or PR. Use the private reporting
channel in Decentraland's [published security policy](https://github.com/decentraland/governance/blob/master/SECURITY.md),
including the affected revision, impact and reproduction details. Coordinate publication
of the fix and any reproduction with the maintainers; keep private findings out of public
PR descriptions until disclosure is agreed.
