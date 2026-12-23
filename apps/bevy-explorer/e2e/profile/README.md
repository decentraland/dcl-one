# Explorer scenarios

A scenario is a short file that says what a player does: go somewhere, do something, check the
result. With the web client on dcl.dev, `pnpm run perf check` says whether it passes and
`pnpm run perf run` measures it. You need Node 24, Chrome and `pnpm install` in
`apps/bevy-explorer/e2e`.

```sh
pnpm run perf doctor                                     # can this computer measure?
pnpm run perf check there-and-back                       # does it pass on the live page?
pnpm run perf check there-and-back --app <build folder>  # and on your build?
pnpm run perf run                                        # measure standing in Genesis Plaza
pnpm run perf run tour --app <build folder>              # what stays in memory between visits?
pnpm run perf report <results> <more results>            # several runs on one page
```

A scenario is a file of yours, or the name of one in `profile/scenarios`:

| Name | What the player does | Parameters |
| --- | --- | --- |
| `stand` | Goes to a place and stays 45 s | `place=genesis` |
| `tour` | Visits places in turn, over and over, 15 s each | `places="genesis flagtag.dcl.eth"`, `visits=6` |
| `there-and-back` | Walks in the Plaza, visits a world and comes back | `world=flagtag.dcl.eth` |

A place is `genesis`, a world's name or a parcel such as `-71,-18`.

`doctor` names what is missing and what to do about it: Node, Chrome, a GPU, disk space, a quiet
computer, the browser's memory and dcl.dev's file limit. It asks six times for one scene file's
headers and loads no scene. A run can still be refused later: each of dcl.dev's servers counts for
itself.

A build folder is the CI artifact `bevy-explorer-web-<sha>` unpacked, or `apps/bevy-explorer/dist/web`
after `make web`. The window has to stay visible: a hidden page pauses the engine.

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

`enter` and `travel` wait until the scene runs and everything around the player has loaded, and fail
when the scene there is not the one `title` names. `PLAZA` also ends the Plaza's guide, which takes
the camera a few seconds after the first arrival. Each records a phase of its own, with the moments
`arrived` and `ready`.

`client: { connections: 'required' }` also waits for Pulse and the rooms after each arrival.
`needs: ['/command']` fails at once on a client without that console command.

A scenario file is not a test file. `node --test my-scenario.ts` fails and says how to run it.

## Measure

`run` reads the client while the scenario runs, adds nothing to the page, and prints one row for each
phase. `--hold <seconds>` changes how long every phase holds.

| Reading | What it is |
| --- | --- |
| `engineMiB` | The memory the engine's own code has in use. Compare this one first: it moves least between runs |
| `rendererMiB`, `gpuProcessMiB`, `browserMiB` | The page's process, the GPU's and the whole browser, as the system counts them. Each system counts differently, so compare only runs of one system |
| `entities`, `textures`, `textureMiB`, `scenes`, `players` | What the engine holds, and how many others are there |
| `frameP50Ms`, `frameP95Ms`, `hiccups` | The engine's time for a frame, over whole windows of 15 s that lie inside the phase |
| `filesDownloaded`, `filesCached`, `filesFailed`, `downloadedMiB` | The content the phase asked for |
| `sceneFiles`, `sceneFilesConverted` | The scene files it loaded, and how many came as converted assets |

A reading's `value` is the median over the second half of the hold, and its `peak` the most it read in
the phase. What could not be read is `null`, and `-` in the table, never 0. Frame times need a hold of
30 s or more. The window may be covered or minimised meanwhile, but keep the display on.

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

## Every night

`.github/workflows/bevy-explorer-nightly-memory.yml` runs `tour` three times on the live page, on the
Windows GPU runner, and keeps the results folders and a page with the three as an artifact for 90 days.
It judges nothing and opens no issue: a limit needs weeks of nights first. A start that fails is tried
up to three times and counted in the run's summary, and a launch that fails later is kept and not
repeated. It runs only while the `BEVY_EXPLORER_NIGHTLY_MEMORY` repository variable is `true`; unset, it
is skipped, a manual run included. It should take the runner about half an hour (an estimate), and a
loading-time check or a pull request's scenarios wait for it. It ends early once dcl.dev refuses a file.

## When it fails

A run fails, with exit code 1, when the scenario throws, its time limit passes (`timeoutMs`,
10 minutes by default), the page crashes, or anything in the engine panics
(`client: { panics: 'record' }` accepts panics). The results folder then holds the page's last lines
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
