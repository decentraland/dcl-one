# Explorer scenarios say what a player does, not what is measured

**Accepted on 2026-12-23**

Checking or profiling the web client on real scenes took a new script each time. Each script had its
own sign-in, travel, waits and page patches, and each made its own mistakes. A script that drove the
live page could also pass while it tested a different build.

## Decision

A scenario is one file in `apps/bevy-explorer/e2e` that says what a player does (`defineScenario`).
It names no measurement. A command runs it: `perf check` says whether it passes, and anything that
measures runs the same file.

- **`phase` is the only place to measure.** `enter` and `travel` record phases of their own, so
  loading is covered without the scenario saying so. A trip made inside a phase is part of that one,
  which dates the trip's moments.
- **A target is either the live page or a build folder** served on loopback. Both use dcl.dev.
  The build's link names dcl.dev as its gateway and takes the Pulse server and the converted assets'
  address from the live page at each run. A missing one fails the run.
- **A run proves what it tested.** The page must have taken its engine from the folder, whose version
  must be the commit that `build-info.json` names (a build made by hand names none), the feature flags must have been read, and converted assets must come from the
  live page's address. A folder is served uncached, so a kept profile never runs an earlier build.
- **Two `decentraland.org` hosts are allowed,** for converted assets and feature flags, because
  dcl.dev has no copy of either. The browser resolves no other `.org` host.
- **A guest and a browser profile are reused** by every checkout of a user. dcl.dev gives a
  network 3,000 scene files an hour and Genesis Plaza alone has 1,600, so runs that each start with an
  empty cache soon get a world with holes in it. A refused file fails the run and says when the limit
  ends. Each pair has a loopback port that is its page's address and its lock, so two runs never share
  a guest and an ended run never blocks the next one.
- **A client can stay open between commands.** Finding out what is wrong takes many small steps, and a
  launch for each costs half a minute and the state reached so far. `perf open` starts a process of its
  own that runs one scenario without an end, and the other commands ask it for one step each. So a step
  has what a scenario has, and `perf save` writes the steps as one. A step that fails is answered and
  not saved. A panic is told and does not end it, and so is what a step left behind.
- **What the client has no method for goes to Chrome as it is.** `cdp` sends one command of the DevTools
  protocol to the page, its frame, a worker or the browser. The tool wraps none of them: each would need
  its own upkeep, and a step that proves useful can become a probe.
- **Only its user can ask it.** A step is code that runs with the user's rights. Requests go over a
  local socket in a folder of the user's and carry a key kept in a file only the user can read. A
  network port was rejected, since any page or user of the computer could reach it.
- **It never stays behind.** It ends after 30 minutes without a command, with its client or when it is
  told to, and the next command says why. If its process is killed, its browser ends with it.
- **It speaks to programs through the command line** (`--json`), so every agent and script can use it. A
  server for one agent protocol was rejected: it would do the same for fewer callers.
- **A loaded scenario that never ran is a failure,** since the test runner reports a file with no test
  in it as passed.

- **A run belongs to one player.** `open` brings others, each a guest in a browser of its own, for what
  takes two: seeing, hearing, crowding. Only the first one's trips are phases and only its client is
  measured, so a scenario with a friend reads like one without. A lost client fails the run whoever's it
  is.

Measuring keeps to the same rule:

- **A probe reads, it never patches.** Readings come from the engine's console commands, once a second,
  and from the system's own count of each browser process. Chrome's memory report is not used: it
  leaves the page's main process out.
- **GPU objects are counted on request only.** `--gpu-objects` asks Chrome's debugger for the live
  WebGPU objects of the client's workers, which adds nothing to the page but collects its garbage. So
  it runs last in a phase, is off by default, and `perf compare` never uses it. Wrapping WebGPU in the
  page would also count what was made and dropped, but patches the client that is measured. The engine
  has no count of its meshes and materials yet (#3091).
- **What was not read is null,** never 0, and the run's record says why two runs can't be compared.
- **One launch is one sample.** A run reports how memory grew from visit to visit and does not judge
  it: two runs of one build differ too.
- **The record is the only source of a report.** Pages are made from `run.json` alone, so a run can be
  shown again or beside others later. It holds the settings that change a reading, and a page says
  where they differ.
- **Explaining is not measuring.** `perf explain` records a scenario with Chrome's profiler, which slows
  the client down. It gives shares of the slow frames and never a time to compare, and a report refuses
  its record. The profiler was chosen over the engine's own (`performance-profiler`), which needs a
  build of its own and sees neither the browser nor the scenes. It needs the names of the engine's functions,
  so it refuses a build without them. The trace can hold credentials and is deleted unless it is asked for.
- **An optimized engine's names are kept beside it.** `wasm-opt` drops them, which takes the
  engine from 287 MB to 179 MB before compression. CI has it write them to a file apart, which leaves
  the engine the same byte for byte, and keeps that as an artifact of the run that compiled the engine. The file begins with the engine's
  revision and digest and is refused for any other engine: by number alone, a wrong name looks like a
  right one, and two builds of one revision number their functions differently.
  Shipping the names, or a second build with them, was rejected for its size and its time.
- **It judges one thing: the engine's memory kept, in pairs of launches.** `perf compare` launches two
  builds in turn and takes one number from each launch, for a metric named before the run. The verdict is
  the exact interval of the median difference (order statistics, at least 95 %), which needs six pairs and
  no assumption about how readings spread. An interval that includes zero is no verdict, never no
  difference. A launch that broke a rule is listed and its pair replaced, for reasons that never look at
  the metric. Averages over the visits inside a launch were rejected: they share caches, so they are not
  samples.
- **It gives no verdict on frame time or peak memory.** The laptop benchmark
  (`rendering/bevy-explorer/docs/guidelines/benchmark.md`) stays the judge of those for a pull request.
  It reads the most memory a session used, not what stays from visit to visit.

Feature tests keep `spec()` and `scenario()` (`driver/harness.ts`): they need the shared client, the
automation account and the visual references.

## Feasibility and platforms

| Environment | Outcome | Evidence |
| --- | --- | --- |
| macOS, Chrome 159 | Works | The same scenario passes on the live page and on a CI build, with Pulse and the rooms connected |
| Windows and Linux, Chrome | Expected to work, not run | The driver and the server are the ones the test suite runs there. The memory reader ran on Linux; on Windows only its parser is tested, and an open client's named pipe was not tried |
| `perf explain` | Run on macOS only | It names stalls planted on the engine's thread, the renderer's and a task pool's. Chrome's name for a wait for the GPU was only seen on macOS, so elsewhere it can read as the GPU process's own work |
| Standalone client | Not covered | It has no page to serve or to patch. Scenarios don't name the browser, so a target can be added |
| Avatar preview | Not covered | It has no world or sign-in. It keeps `rendering/avatar-preview/tools/contract-check.mjs` |

Real scenes change. A scenario on dcl.dev can fail because a scene was deployed, so it is a tool to
investigate with, not a merge gate.
