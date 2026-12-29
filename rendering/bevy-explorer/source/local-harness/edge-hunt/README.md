# Stuck key hunt

A measurement build. **Never merge this branch into main.**

**The bug.** When you release a key and press it again so fast that both land in one engine frame, the scene gets the
press first and the release last. It then believes the key is up while you hold it, so the avatar stops.
[PR #4322](https://github.com/decentraland/dcl-one/pull/4322) fixes it; this build is main **without** that fix.

## Start (macOS and Windows)

You need desktop Chrome (up to date), Node 20 or newer, pnpm and the GitHub CLI (`gh auth login` done).

```
git clone --depth 1 --filter=blob:none --sparse --branch wip/il-4322-hunt-en https://github.com/decentraland/dcl-one.git stuck-key-hunt
cd stuck-key-hunt
git sparse-checkout set rendering/bevy-explorer/source/local-harness/edge-hunt
cd rendering/bevy-explorer/source/local-harness/edge-hunt
pnpm start
```

The first start downloads the build (128 MB) from GitHub, which keeps it **until 4 January 2027**; after that a copy you
already have still works. Open the printed address in Chrome and wait for the counters at the top. No sign-in needed.
If the port is busy: `pnpm start --port 4323`.

## Keys

| Key | What it does |
| --- | --- |
| F9 | Scene load: empty, crowd, layers, crowd + layers (moves you to another pad) |
| F2 | FPS cap: settings, 60, 30, 15, 10 |
| F4 | A hitch every 1.5–3.5 s: off, 100, 200, 400 ms |
| F6 F7 F8 | One hitch of 100, 200, 400 ms |
| F10 | Download the log |

On a Mac these keys may need **Fn**. The buttons at the top of the page do the same.

## What to try, 2–3 minutes each

1. **F9 crowd first, no F2 or F4.** Run with W, quickly release and press W again, **keep holding**: a stuck key shows
   only while you hold it. Also zigzag W-A-W-D, press Space often while running, tap Shift while running.
2. **Then F2 at 15 FPS**, the same moves.
3. F7, then a quick double W while turning the camera.

## What you see

- Yellow **CAUGHT**: the release and the next press landed in one frame. It turns red at once if the key sticks.
- Red **STUCK**: you hold the key, but the scene believes it is up.
- **Expected to catch**: how many catches your pauses should give at the frame times you had. Compare it with Caught.

Only play without F2 and F4 (and without F6–F8) says how often this happens on your machine; crowd is the closest to a
busy place, layers is a synthetic GPU load. An FPS cap or a hitch only proves that it can happen at such frame times.
Catching nothing is a result too: please send that log as well.

## Log and stop

F10 saves a JSON file to Downloads and to `build/logs` in this folder; `build/logs` also gets an autosave every 10 s.
To stop, close the tab and press Ctrl+C in the terminal. Everything is inside this clone: delete it when you are done.
