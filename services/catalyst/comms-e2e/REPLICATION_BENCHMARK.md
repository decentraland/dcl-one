# Measuring live replication

`comms-e2e replication` runs two live clients, one that moves (`a`) and one that watches (`b`), and
keeps what each drew, frame by frame. Use it for changes to state timestamps, pacing, buffering,
interpolation or transport framing.

It starts everything itself: a Pulse server from this checkout on both transports, an empty realm,
a certificate made for the run, and a fault link in front of each client, all on free loopback
ports. Every arm meets the same server.

It cannot run from `main` yet: it needs the explorer's `/live_record` and the shared case file
(`local-harness/replication/cases.json`, with `after_hold_ms` and `tap_ms`). Until both are there,
the headless benchmark in [REPLICATION_SCENARIOS.md](REPLICATION_SCENARIOS.md) is the one that runs.

## Run

Build the tool in release, so that the server keeps its tick:

```sh
cd services/catalyst
cargo build --release --locked -p catalyst-comms-e2e
```

Two web builds, in the order A B, B A, …, five loads each:

```sh
comms-e2e replication \
  --cases ../../rendering/bevy-explorer/source/local-harness/replication/cases.json \
  --case clean,mobile-4g-both \
  --arm A=<directory of a web build>@<revision> --arm B=<directory of a web build> \
  --repeats 5 --out <directory>
```

- **The web** (`--transport webtransport`, the default) is the reference. It needs Windows, Node.js,
  Chrome and a screen at least 1710 px wide, left alone while it runs: it opens two windows. The
  builds must have `/live_record`. An arm is a directory with `index.html` and `build-info.json`.
- **Headless** (`--transport enet`) also runs on Linux and compares builds with each other only. An
  arm is the headless explorer's binary, with its `dcl_deno_ipc` beside it. It has no keyboard, so
  it plays only scripts of `move_to` steps, and no case that slows the sender down: ask for a
  case's network with the shuttle,
  `--case clean/shuttle-6,fifo100-up/shuttle-6,fifo150-up/shuttle-6`.
- The arm's build runs on the observer; `--arm-on sender` or `both` changes that. The other client
  runs the first arm's build.
- `<case>/<script>` plays another script of the file on the case's network. A case whose script is
  `scenarios` plays `s62`.

A case with a `start` begins there, and its `observer` stands where the case says. A step with
`until_clock` waits for the machine's clock, which a scene's platforms run on: such a case takes up to
one of its periods longer.

A tapped key stays down for the case file's `tap_ms`, which come out of the steps after it. The file's
`settle`, the start of a window that the measures of position leave out, changes nothing here: every
play is recorded whole.

The tool knows every field of the case file and refuses a file with another one. Fields that belong to the
simulated layers alone (`model_gap`, `hosts`, `late_replies_pct`) it reads past; a case with
`late_replies_pct` above 0 it does not play, since a live client cannot be told to be late.

The observer stands `distance_m` from the sender's start, in the far tier too: there a web client is
first taken to the parcel of that point, and a load whose observer ends up 2 m or more from it does
not count.

A load is one start of both clients and plays every case once, a case with a hold three times,
each recorded on past its script for the case file's `after_hold_ms`. Each
repeat starts at another case.

Every case, and every time of a case with a hold, begins cold, as in the simulated layers. The
server keeps the fastest path a session has had, and the observer the delay it measured for the
player it draws, so both clients leave Pulse, the observer leaves its LiveKit rooms too until it has
let go of the sender, and both connect again on the case's own delay and jitter, eight seconds or
more before the case's mark. The pages stay open. A headless client has no command to connect again: there each case is a load of its own.

The arms of one repeat share the seed of their networks, so they draw the same losses and jitter; every
repeat has another, and so has every case that is a load of its own. Run again with
the same `--out`, the command goes on after the last valid load; it refuses a directory measured
with other builds (by the content of their files), cases or conditions, or by another build of this tool, which holds the server.

## What counts

Before a load the processor is at most 35 % and the graphics card at most 20 % busy (without
`nvidia-smi` the second is only a warning). Afterwards:

- both clients averaged at least 58 frames a second. The calculation omits idle samples for
  both clients and scripted slowdowns for the sender;
- the recorders dropped nothing, and every frame a client recorded arrived;
- each link saw one client flow at the start and one in each case, or more in a case that stops the
  traffic for a second or longer;
- packets went both ways on both links during idle and again during the script. Both sessions
  were authenticated at each end of the idle interval and neither link saw a new flow during it;
- both Pulse sessions were up as each case ended, and the observer never went without drawing the
  sender for more than a second longer than the case stops a hop, unless the script takes the
  sender out of the server's area of interest;
- under the same condition, over every two seconds in which the sender went at least a metre (one
  stretch begins every second), the player the observer drew went at least 75 % as far, counted
  until a second, plus the case's `delay_ms` on both hops and the longest it stops one, after the
  stretch ends: a second and a half with 250 ms on each hop. The hops' delay tails and a
  bottleneck's queue do not count, so an observer that they hold back for longer may be refused. With
  the tails counted, a player that stands for a whole four-second leg would pass on that path; where
  the path also stops for two seconds, it already does. A drawn player that stands still changes no
  velocity and would otherwise count as smooth. On 50 live web loads the drawn way was never shorter
  than the sender's;
- while each direction key was down, the sender went at least 0.25 m for every second of it: a key that
  the page's chat took leaves it standing. This does not tell
  on a moving platform, which carries it anyway, or of one key of two held at once, when the other
  moves it;
- each step that runs until a distance reached it in its time;
- in a script of timed moves at one speed, the sender moved within 10 % of it, and at least half of
  the expected frames show it moving;
- the wall clock moved at most 50 ms against the links' clock from the recorders' start to the
  end, and both journals were written.

A load also fails when its cases take five minutes each longer than their scripts; its clients are
closed and its `meta.json` says why.

A load that fails is kept in `attempts/` and repeated, three times unless `--attempts` says.

## What it leaves

`loads/<number>-<arm>/` holds:

- `a.jsonl` and `b.jsonl`: each client's recording. `player` in `a.jsonl` against `ghost` in
  `b.jsonl` is what the observer saw of the sender.
- `journal-a.jsonl` and `journal-b.jsonl`: every datagram that reached the sender's and the
  observer's fault link, one JSON object a line in arrival order: `direction` (`up` from the
  client, `down` to it), `wall_ms` (when it arrived, on the wall clock of the marks in
  `meta.json` as it stood when the recorders started), `bytes` (the UDP payload) and `fate`:
  `Passed`, `Delayed` (held by the case's delay, jitter, a stall, a hold or a bottleneck) or
  `Lost` (lost on the path or overflowing its bottleneck). A datagram is noted as it arrives, before the fault acts, so
  `up` is what the client sent and `down` what the server sent. Live loads wrote 450 to 850
  datagrams, 35 to 65 KB, a minute for each link. A link keeps 500,000 datagrams a direction;
  `links.a.unrecorded` and `links.b.unrecorded` in `meta.json` count any after that.
- `meta.json`: the revisions of both clients and the server, the seed, every mark with its wall
  clock time, and for each case its networks, distance, how late the keys arrived and when each
  direction key was down (`keys`), idle traffic (`idleWire`), its start and end in wall-clock
  milliseconds (`idleSpan`), script traffic (`wire`), the connections made for it (`flows`) and `/pulse_state` at its end (`pulse`; `resyncs` counts the last
  60 s). A case runs from the mark `k=<case>` to `k=<case>:done`, repeats of a hold are
  `k=<case>#0` to `#2`, and `done` ends a whole load.
- `clients-0/`: the logs of the clients.

The measures come from the tools in the explorer's `local-harness/replication`.

Each case measures five seconds at rest after placement and the three-second settling period.
`idleWire` uses the case's delay and jitter. Loss, holds and other scripted faults begin with
`wire`. Both Pulse sessions must be authenticated at the start and end of idle.
Both intervals must see packets in both directions on both clients. In each interval
`a` is the sender and `b` the observer. Read `uplink.kbit_s` and `downlink.kbit_s` per client.
`total_kbit_s` sums both directions across both clients. Compare idle and script rates separately.

A five-second sample can include one extra keepalive. Pool repeats of the same case within
each arm. For each client and direction, divide the sum of `ip_bytes` times eight by the sum
of that client's `duration_seconds` times 1,000. Add the four rates for the combined kbit/s.

The traffic counts are of UDP datagrams between the client and its link: received from the client
before a fault, sent to it after one. The IP bytes add the UDP and base IP headers (28 or 48 bytes
a datagram) and assume no fragmentation; ICMP and link layers are not in them.
