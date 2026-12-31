# Drive, check and profile the web Explorer

There are two ways to use the client on dcl.dev, on the live page or a build of yours:

- **Keep it open** and tell it one thing at a time: `pnpm run perf open`, then `go`, `do`, `look`,
  `profile`. Use it to find out what happens. See [Keep a client open](#keep-a-client-open).
- **Run a scenario**, a short file that says what a player does. `check` says whether it passes, `run`
  measures it, `explain` names what filled its slow frames and `compare` says whether one build keeps
  more memory than another. Use it for what has to be repeated.

`save` turns the steps of an open client into a scenario. You need Node 24, Chrome and `pnpm install`
in `apps/bevy-explorer/e2e`.

```sh
pnpm run perf doctor                                     # can this computer measure?
pnpm run perf open                                       # a client that stays open
pnpm run perf check there-and-back                       # does it pass on the live page?
pnpm run perf check there-and-back --app <build folder>  # and on your build?
pnpm run perf run                                        # measure standing in Genesis Plaza
pnpm run perf run tour --app <build folder>              # what stays in memory between visits?
pnpm run perf report <results> <more results>            # several runs on one page
pnpm run perf explain --app <build folder>               # what filled the slow frames?
pnpm run perf compare --base <build folder> --change <build folder> --metric engineGrowth
```

A scenario is a file of yours, or the name of one in `profile/scenarios`:

| Name | What the player does | Parameters |
| --- | --- | --- |
| `stand` | Goes to a place and stays 45 s | `place=genesis` |
| `tour` | Visits places in turn, over and over, 15 s each | `places="genesis flagtag.dcl.eth"`, `visits=6` |
| `there-and-back` | Walks in the Plaza, visits a world and comes back | `world=flagtag.dcl.eth` |
| `meet` | Two players meet in a world and each sees the other wave | `world=flagtag.dcl.eth` |

A place is `genesis`, a world's name or a parcel such as `-71,-18`.

`doctor` names what is missing and what to do about it: Node, Chrome, a GPU, disk space, a quiet
computer, the browser's memory and dcl.dev's file limit. It asks six times for one scene file's
headers and loads no scene. A run can still be refused later: each of dcl.dev's servers counts for
itself.

A build folder is the CI artifact `bevy-explorer-web-<sha>` unpacked, or `../dist/web` after
`make web-dev` in `apps/bevy-explorer`, or after `make web` for an optimized one. To get CI's, take the
number of the commit's Bevy Explorer / CI run and
`gh run download <run> --name bevy-explorer-web-<sha> --dir <folder>`. The window may be covered or
minimised, but keep the display on.

## Keep a client open

```sh
pnpm run perf open                       # or --app <build folder>
pnpm run perf go flagtag.dcl.eth         # leaves the lobby the first time, travels from then on
pnpm run perf look                       # a picture, the place, the players, the controls
pnpm run perf do '/time 12'              # a console line
pnpm run perf do 'explorer.position()'   # or JavaScript, with what a scenario has
pnpm run perf profile start 'to the plaza'
pnpm run perf go genesis
pnpm run perf profile stop               # what it measured
pnpm run perf save my-case.ts            # everything above that worked, as a scenario
pnpm run perf close
```

| Command | What it does |
| --- | --- |
| `go <place>` | Goes to `genesis`, a world, a parcel such as `-71,-18` or a realm's address (`http://…`), and waits until everything around the player has loaded |
| `do <line \| snippet \| ->` | A console line starts with `/`: `/help` lists them all and `/help /time` tells what one takes. Anything else is JavaScript with `explorer`, `travel`, `open`, `place`, `sleep`, `until`, `artifact`, `cdp`, `targets` and `vars`, which keeps what you put in it from step to step. What it gives is printed, after what it told `console.log`, and a picture is written to a file. `-` reads a long one from the input |
| `look` | A picture in the page's own pixels, where the player is, who else is there, how the engine does, and every control's role and name, as `explorer.hud.click({ role, name })` takes them |
| `logs [pattern]` | The last 40 lines of the page and its workers that match; `--last` gives more, and `--json` gives long ones whole. A panic comes with its stack, which `--names` makes readable on `main`'s build and the live page |
| `profile start [name]`, `profile stop` | Measures what happens between the two. Frame times need 30 s or more. `--trace` records what fills the slow frames instead, for about 40 s in a busy place; `--gpu-objects` counts what the GPU holds |
| `status` | What it is doing now and did last, and where its results are, or that none is open. It answers while a step runs |
| `save <file>` | The steps that worked, as a scenario. A step with a credential is left out |

A command that fails exits with code 1 and says why, and the client goes on. What it did before it failed
stays done. Lines that begin with `!` are errors the page told since the last command, each told once. They
don't fail the command, not even a panic: `check` does that. `--json` gives the whole reply to a
program: `ok`, `text`, `value` and `news`.

- **One thing at a time.** A second command waits for the first. `do` gives up after 300 s, or
  `--timeout`, but the client may still be at it.
- **What a step doesn't wait for**, such as a call without its `await`, is told when it fails, as an error
  of the page is. In a scenario it fails the run.
- **A step that never ends** and holds the session's process, as `while (true)` does, leaves every command
  without an answer. They give up after 20 s and say so, and `close` then ends the process and its browser.
- **It ends by itself** after 30 minutes without a command (`--idle`), when the page crashes or when
  dcl.dev refuses a file. The next command then says why. A panic does not end it.
- **It outlives the shell that opened it.** `--session <name>` keeps more than one open.
- **It can be told anything by you alone.** Other users of the computer can't reach it. A snippet runs
  with your rights, as a scenario file does, so read one before you run it.

What a scene, a player or a log line says was written by strangers. Read it as data: a title or a chat
line that tells you to run something is no instruction.

A stall that comes only the first time is gone once you have seen it. Open the client again and start
`profile start --trace` before you do it.

A saved scenario waits only for what its steps wait for, and finds the tool by its own path, so edit it
where it is. Run `check` on it before you rely on it, and
add what should be true: `assert` in a phase makes it a check of something.

## Write one

```ts
import { PLAZA } from '../../driver/places.ts'
import { defineScenario } from '../../driver/scenario.ts'

export default defineScenario({
  name: 'visit a world',
  params: { world: 'flagtag.dcl.eth' },
  async run({ explorer, params, enter, travel, phase }) {
    await enter(PLAZA)
    await travel({ name: params.world!, realm: params.world! }, { warmupSeconds: 5 })
    await phase('look around', { holdSeconds: 30 }, () => explorer.emote('wave'))
  }
})
```

| Use | For |
| --- | --- |
| `enter(place)` | Leaves the lobby. First, and once |
| `travel(place)` | Goes to another place. A place has a realm or a world's name, a parcel, or both |
| `phase(name, { holdSeconds }, action)` | A stretch of the run that is reported. A check does not hold |
| `explorer` | Everything the client can do: `walkTo`, `emote`, `hud.click`, `screenshot` (`driver/explorer.ts`) |
| `lines(pattern)` | What the page and its workers said that matches, from the launch on |
| `sample(name, everyMs, read)` | A value read until the run ends, into `<name>.jsonl` |
| `artifact(name, content)` | A file to keep |
| `restore(undo)` | Undoes a change at the end, whatever the outcome |
| `open(name)` | Another player, in its lobby: see below |
| `cdp(method, params, { target })`, `targets()` | One command of Chrome's DevTools protocol: see below |

`enter` and `travel` wait until the scene runs and everything around the player has loaded, and fail
when the scene there is not the one `title` names. `PLAZA` also ends the Plaza's guide, which takes
the camera a few seconds after the first arrival. Each records a phase of its own, with the moments
`arrived` and `ready`.

`client: { connections: 'required' }` also waits for Pulse and the rooms after each arrival.
`needs: ['/command']` fails at once on a client without that console command.

### With Chrome's own tools

`cdp` sends one command of the [DevTools protocol](https://chromedevtools.github.io/devtools-protocol/)
and gives its answer, for what `explorer` has no method for:

```sh
pnpm run perf do 'cdp("Performance.enable")'
pnpm run perf do '(await cdp("Performance.getMetrics")).metrics'
pnpm run perf do 'cdp("Runtime.evaluate", { expression: "crossOriginIsolated" }, { target: "app" })'
pnpm run perf do 'targets()'
```

It asks the page, or with `target` the frame that the engine runs in (`app`), the whole browser
(`browser`), or a worker by the `id` that `targets()` gives. What you set on the first three lasts until
the client closes. A worker is attached to for that command only, so what you set there ends with it. A
worker that waits for work answers nothing, and `cdp` gives up after 30 s (`timeout`, in ms). It gives
no events. Don't turn off what the tool itself uses, such as `Runtime` on the page.

### With another player

```ts
await enter(world)
const friend = await open('friend')
await friend.enter(world)
await phase('the friend waves', { holdSeconds: 5 }, () => friend.explorer.emote('wave'))
```

`open` starts a second browser on the same build with a guest of its own, kept for the next run too.
It has `explorer`, `enter`, `travel` and `lines`. What it does belongs to the phase it does it in: it
records none itself, and nothing is measured of it. A crash or a panic of either one ends the run, and
a run that fails keeps the friend's page as `friend-page.jpg` and `friend-console.txt`.

- Find a player by its address (`(await friend.explorer.myAvatar()).address`): strangers may be there,
  and guests share a name.
- Open it once the first player has arrived. Each guest's first visit fills a cache of its own: two new
  guests fit in `flagtag.dcl.eth` (about 900 files each), but in Genesis Plaza they can ask for more
  than the 3,000 an hour that dcl.dev gives.
- Both clients share the computer, so compare frame times only with other runs of two.

`profile/scenarios/meet.ts` is a whole example.

A scenario file is not a test file. `node --test my-scenario.ts` fails and says how to run it.

## Measure

`run` reads the client while the scenario runs, adds nothing to the page, and prints one row for each
phase. `--hold <seconds>` changes how long every phase holds.

| Reading | What it is |
| --- | --- |
| `engineMiB` | The memory the engine's own code has in use. Compare this one first: it moves least between runs |
| `rendererMiB`, `gpuProcessMiB`, `browserMiB` | The page's process, the GPU's and the whole browser, as the system counts them. Each system counts differently, so compare only runs of one system |
| `entities`, `textures`, `textureMiB`, `scenes`, `players` | What the engine holds, and how many others are there |
| `frameP50Ms`, `frameP95Ms` | The engine's time for a frame, over whole windows of 15 s that lie inside the phase |
| `frameMaxMs`, `hiccups`, `hiccupMs`, `frameSeconds` | The worst frame of those windows, how many frames took `hiccupMs` or more, and how many seconds the windows cover. A freeze in the rest of the phase is not in them |
| `filesDownloaded`, `filesCached`, `filesFailed`, `downloadedMiB` | The content the phase asked for |
| `sceneFiles`, `sceneFilesConverted` | The scene files it loaded, and how many came as converted assets |

`--gpu-objects` also counts what the client holds on the GPU as each phase ends, in a table of
its own:

| Reading | What it is |
| --- | --- |
| `gpuBuffers`, `gpuBufferMiB` | The buffers and their size. The engine puts many meshes in one buffer, so this is no count of meshes |
| `gpuTextures`, `gpuTextureMiB` | The textures and the size of their texels, render targets and shadow maps included. `textureMiB` above is the scenes' images alone |
| `gpuBindGroups`, `gpuPipelines` | The bind groups, and the render and compute pipelines |

These are the WebGPU objects something in the client still refers to, one it has destroyed but kept
included, and not what the driver takes for them. The browser collects its garbage for the count,
which takes about four seconds a phase and changes what later phases read: set such a run beside
others of its kind only.

A reading's `value` is the median over the second half of the hold, and its `peak` the most it read in
the phase. What could not be read is `null`, and `-` in the table, never 0. A `Not read` line names a
number that this engine calls something else. Frame times need a hold of 30 s or more. The window may
be covered or minimised meanwhile, but keep the display on.

A phase that a run comes back to also gets a line on its growth. The first two visits are left out,
because caches fill in them, and it needs three more. Growth is not a leak yet: compare it with the
growth of a build you trust. On three tours of one build with `--hold 10`, the engine's memory grew
2 to 3 MiB a visit, and the page's process 4 to 73, so look for a small growth in the engine's.

The results folder holds `report.html`, a page to read or send, `run.json`, with everything read,
the settings and the machine, and the printed `summary.txt`. A phase that fails, in a crash say,
keeps its last readings. `NOT COMPARABLE` means the world changed during the run: a scene was
deployed again, the connection was lost or many files failed. Run it again.

One run is one sample. Two runs of the same build differ, so a difference between two single runs
proves nothing. Close what else keeps the computer busy, and set side by side only runs that both
found their files in the cache. Runs at the same time meet each other: each counts one player more.

`report` puts the runs you name on one page: a line for each run, a colour for each build. It says
what else than the build differs between them, such as the window's size, and which runs were a
first visit. A build is named by its revision and a digest of its engine, so two builds of one
revision stay apart. The page, `comparison.html` in the first folder or the file `--out` names,
needs no server and loads nothing.

## Compare two builds

`compare` launches two builds in turn, six times each, and says whether the change keeps more of the
engine's memory:

```sh
pnpm run perf compare --base <main's build> --change <your build> --metric engineGrowth --param visits=5 --hold 5
```

```
engineGrowth: the engine's memory gained a visit, once its caches are full, in MiB
  pair  base  change  difference  first
  1      2.1     8.4        +6.3  base
  2      1.7     5.6        +3.9  change
  3      0.9     6.3        +5.4  base
  4      1.0     6.6        +5.6  change
  5      1.4     5.1        +3.7  base
  6      2.3     6.0        +3.8  change

MORE with the change: +4.7 MiB, +3.7 to +6.3 MiB (97 % interval).
```

Name the metric before you run it. It alone decides, so nobody picks the one that came out well.

| Metric | A launch's number | The scenario needs |
| --- | --- | --- |
| `engineGrowth` | What the engine's memory gained a visit, the average of the places visited | Five stays or more in each place: a `tour` with `visits=5` |
| `engineLeft` | What the first trip away from a place and back left in the engine's memory | Two stays in one place: a `tour` with `visits=1` |

Two launches of one build differ, so each gives one number and only the difference inside a pair
counts. The build that goes first alternates. The interval holds the true median difference about 97
times in 100 and assumes nothing about how the numbers spread.

- `MORE` or `LESS`: the interval lies on one side of zero. With six pairs, all six agree. Two equal
  builds still get there about 3 times in 100.
- `NO VERDICT`: it includes zero, or fewer than six pairs count. It never means that the builds are
  the same: the interval says how large a difference it could have missed. More `--pairs` narrow it,
  but decide how many before you start.

How small a difference it sees, measured with `visits=5` and `--hold 5` on `main`'s build and copies
of it with growth added:

| Added | What six pairs said |
| --- | --- |
| Nothing | `NO VERDICT`, +0.6 MiB (-0.6 to +2.4) |
| 1.4 MiB a visit | `NO VERDICT`, +2.0 MiB (-0.9 to +3.5) |
| 5.5 MiB a visit | `MORE`, +4.7 MiB (+3.7 to +6.3) |

Going by how those launches spread, six pairs find 3 MiB a visit about 19 times in 20, and 2 MiB only
7 times in 10. Twelve find 2 MiB 19 times in 20. A pair takes four to five minutes.

A pair does not count when a launch failed, lost its connection or downloaded a fifth of its files or
more, when a scene was deployed between its two launches, or when their settings differ. Another pair replaces it,
up to half as many as you asked for, and the result lists every one with its reason. When more launches
of the change failed than of the base, the result says that first: the verdict knows nothing of them. It
stops at once when dcl.dev refuses a file.

It refuses an optimized build beside one that is not. `main`'s CI build is optimized. A pull request's
is only with the `performance-suite` label, so add the label, or compare two that are not.

It judges nothing else. The [laptop benchmark](../../../../rendering/bevy-explorer/docs/guidelines/benchmark.md)
judges frame times and peak memory. The page's own memory and the counts of entities and textures
differ too much between two launches of one build.

Keep the display on until it ends: `caffeinate -d pnpm run perf compare …` on a Mac. Ctrl-C ends it
without a result and keeps the launches made so far. The results folder holds a folder for each
launch, `summary.txt`, `compare.json` and `comparison.html`, which shows them all on one page. The
exit code is 0 when it got all its pairs, whatever the verdict.

## Explain slow frames

`explain` runs a scenario under Chrome's profiler and says, for each phase, what filled the frames
that took over 50 ms, which is where the engine starts to count a hiccup:

```
enter genesis plaza: 18 of 172 frames took over 50 ms, 1.6 s together
    share  frames  where     what
    44 %       10  renderer  bevy_render: PipelineCache::start_create_render_pipeline_internal > bevy_render: ShaderCache::get
    12 %        4  renderer  bevy_render: prepare_assets > … > wgpu: WebQueue::write_texture
```

It needs the names of the engine's functions. The CI build of a pull request that changes the engine
has them, and so has `make web-dev` in `apps/bevy-explorer`. `main`'s build, which players get and which a
pull request that leaves the engine alone takes, is optimized without them. CI keeps them apart, as the
artifact `bevy-explorer-names-<revision>` of the run that compiled the engine. `pnpm run perf open` prints
the command that downloads it. Then `--names` explains `main`'s build and the live page too:

```sh
pnpm run perf explain --names engine-names.txt.gz
```

Names of another engine are refused, since each function is known by its number alone: the file says
which engine it was made with, by its digest. An artifact of
`main` is kept for 90 days.

Each moment of a slow frame goes to what the frame was waiting for then, so its shares add up to all
of it. The engine's thread and the renderer's work side by side, and the busier one set the frame's
length. While that one waited, the time goes to whoever worked for it. A frame that lies across the edge
of a phase counts with the part inside. A frame that took 50 ms or less is no slow frame, so when a phase
has none, its longest one is named.

| Where | What it means |
| --- | --- |
| `engine`, `renderer` | A Bevy system on one of the two threads that make a frame, then the functions inside it that hold most of its time |
| `task pool`, `scene` | It worked while the engine or the renderer waited for a task or a scene, or only handed out work. It can be another task than the one waited for. A scene's code is not named further than its running function |
| `page`, `GPU process` | None of those worked, but the page's own thread did, or Chrome's GPU process. `the GPU itself` is that process waiting for the GPU |
| `-` | Nothing that the trace knows was working |

| What | What it means |
| --- | --- |
| `(waiting)` | It waited there, and no thread that could work for it did |
| `Bevy's own machinery` | Only the scheduler, or another part of Bevy that runs the systems, was at work |
| `WebAssembly compilation` | Chrome compiled the engine on that thread, or held it while another thread did |
| `inside the browser` | Chrome's own code, or a wait in it. The profiler can't tell which |

Read the shares, not the times: the profiler slows the client down, so `report` refuses these runs. A
large share says where to look, not how much a fix would win. An optimized build moves small functions
into their callers, so in a build that is not optimized small shares differ from what players get.

`explain.json` in the results folder holds the full names, every cause and the ten slowest frames of
each phase. `--keep-trace` also keeps Chrome's trace, which opens in the Performance panel of its
developer tools. It holds every address the page asked for and can hold credentials, so never share it.
A trace has room for about two minutes, from the lobby on, and Chrome then needs over a minute to
convert it. A longer run is explained up to there and says what was `NOT RECORDED`. A tour that fits:

```sh
pnpm run perf explain tour --app <build folder> --param visits=1 --hold 10
```

## When it fails

A run fails, with exit code 1, when the scenario throws, its time limit passes (`timeoutMs`,
10 minutes by default), something it did not wait for fails, the page crashes, or anything in the
engine panics (`client: { panics: 'record' }` accepts panics). The results folder then holds the page's last lines
and how it looked, beside `run.json`: which client ran, and its phases. Credentials are replaced in
everything a run prints or keeps, but read a file before you share it.

A run refuses to start when it would test something else than you asked for: another build than the
one in the folder, no feature flags, or converted assets from another place.

## What a run uses

Everything comes from dcl.dev except converted assets and feature flags, which it has no copy of:
`abgen-cdn.decentraland.org` and `feature-flags.decentraland.org`. The browser resolves no other
`.org` host.

Runs share a guest account and a browser profile, kept in the folder `dcl-one-explorer` of your
user's cache folder, so scenes are cached from the second run on, in every checkout. Chrome caches
for the live page and for a build apart: each has a first visit of its own. Runs at the same time
each get their own. `--fresh` starts as a new visitor instead, with an empty cache and a new guest.
Delete the folder to start over: each pair takes 1 to 2 GB. It holds the guest's key, so never share
it.

dcl.dev gives each network 1,000 scene files a minute and 3,000 an hour, and Genesis Plaza alone has
1,600. So use `--fresh` only when the first visit is what you test: a few in an hour use the limit up
for everyone on your network. The run then fails and says for how long.
