# Explorer scenarios

A scenario is a short file that says what a player does: go somewhere, do something, check the
result. `pnpm run perf check` runs it with the web client on dcl.dev and says whether it passes.
You need Node 24, Chrome and `pnpm install` in `apps/bevy-explorer/e2e`.

```sh
pnpm run perf check profile/scenarios/there-and-back.ts                       # the live page
pnpm run perf check profile/scenarios/there-and-back.ts --app <build folder>  # your build
```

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
user's cache folder, so scenes are cached from the second run on, in every checkout. Runs at the same
time each get their own. `--fresh` starts as a new visitor instead, with an empty cache and a new
guest. Delete the folder to start over: each pair takes 1 to 2 GB. It holds the guest's key, so never
share it.

dcl.dev gives each network 1,000 scene files a minute and 3,000 an hour, and Genesis Plaza alone has
1,600. So use `--fresh` only when the first visit is what you test: a few in an hour use the limit up
for everyone on your network. The run then fails and says for how long.
