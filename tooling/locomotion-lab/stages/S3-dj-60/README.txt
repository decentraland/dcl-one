S3-dj-60: double jump at 60 fps (live stage; written by stages/gen-expect.mjs, 2026-11-17)

What: 9 scenarios from double-jump/scenarios-dj, one per outcome type (double-jump/PLAN.md sections 4 and 8), each
recorded twice in Unity (traces/unity-dj/unity):
  dj-stand-tap-2nd0.35            air jump, tapped first jump, early fall
  dj-stand-hold-2nd0.75           air jump, held first jump, mid fall (file dj-stand-hold-2nd0.75__fps60.json)
  dj-stand-tap-2nd0.65            air jump, late fall, ~0.09 s before touchdown (the press that opened the glider before)
  dj-stand-3rd-tap-early          third press while the air jump rises, before the glide-ready time: lost
  dj-stand-3rd-hold               third press held after the air jump: glide
  dj-walk-W-hold-2nd0.60          walk: the launch pushes along the keys at 8 m/s, then decays (side speed +0.1 s)
  dj-jog-W-release-before-2nd     no keys on the launch step: horizontal stop
  dj-stand-hold-2nd0.60-holdland  air press held through the landing: boosted rise (apex ~5.1 m), no re-jump, no glide
  jump-stand-buffer               press ~0.02 s before touchdown (moved here from _pending-glider, see below)
Not here: dj-stand-tap-2nd0.14 (a second press while rising, before the 0.32 s cooldown: lost in Unity at every tick
phase). The scene sees a press 0-3 frames late, so in 101/549 sweep phases it lands in the falling grace window and
fires an air jump: a live run would fail its outcome check ~18 % of the time on input latency, not on a rule.
Tap-opened glides (dj-stand-3rd-tap-late, dj-land-tap-m0.08) are not here either: without animation clips the trace
shows no glide (a tapped glide near the apex never reaches -1 m/s; one opening 0.08 s before touchdown is too short).

Run (servers as stages/README.txt section 1; ~1.5 min Chrome boot + ~9 x 8 s):
  node bevy-drive/stage.mjs stages/S3-dj-60

How stage.mjs classifies a Bevy trace (expect.dj -> harness/candidates/scratch-tools/dj-stage.ts check):
  - Movement only. The Bevy recorder has no jump count, glide state or (animations off) clips. Inputs: height above
    the start (pos.y), vertical speed = height change / frame dt (equal to the trace's applied vel.y in the air),
    horizontal speed from positions, the consumed jump key (in.jump).
  - harness/lib/dj.ts runDj, the same code the harness and the expectation sweep use:
      press = jump key turning on; airborne = off the ground (> 1e-4 m) at the frame before;
      takeoff from the ground -> ground (or buffered when the press was airborne, i.e. a jump on landing);
      vy jumps up by > 5 m/s to > 2 m/s in the air after a flat stretch (|vy| < 1, >= 0.1 s) that starts after a press
        >= 0.21 s earlier -> air (else coyote, or a takeoff when within 0.06 m of the ground);
      vy held at -1 m/s (+-0.03) for >= 0.1 s -> glide, owned by the latest press before the frame the hold reaches
        0.1 s (a reply the engine keeps applying holds any vy flat for up to ~0.07 s, so shorter is a plain fall);
      a press with none of these -> lost.
    Opening class per press = the first of air, coyote, glide, buffered, ground, lost; dj.open joins them in press
    order ("ground air", "ground air glide", ...).
  - An airborne press is never scored as a missed ground jump: S3-dj-60 has no jump1.* / airbornePresses checks
    (analyze.mjs jumpMetrics still runs and is ignored here).
Checks per run:
  - dj.open (kind 'in', hard check): one of Unity's outcomes. The 8 scenarios: Unity's 2 repeats agree and the tree's
    press-phase sweep gives the same outcome in 549/549 phases. jump-stand-buffer: see below.
  - dj.airSegments, dj.hover, dj.launchY, dj.apex2, dj.apex2AboveLaunch, dj.apex2T, dj.side01, dj.landAfterPress:
    the sweep envelope (dj-stage.ts sweep: tree scene, steady 60 fps with the 9 answer schedules of
    traces/stages/S3-jumps-60-2026-11-16T20-15-25, input shifted 0..60 frames, Unity's ceil quantization) widened by
    one frame (1/60 s; 0.1 m for launch and apex heights, 0.03 m above the launch, 0.1 m/s). "unity" = mean of the 2
    Unity repeats (information; dj-stand-3rd-hold lands ~0.17 s later than Unity because the scene clamps at -1 m/s on
    the press while Unity opens the prop for 0.33 s first: glider task, Kata qnvx).
  - replay.maxDv <= 0.05, replay.dj.open = the run's own, replay.dj.<metric> within 0.002 s / 0.005 m / 0.05 m/s: the
    scene replayed on the run's own frame times, input and answer schedule (tracefit.ts, as S3's jump replay).
Plumbing test (not evidence): synthetic Bevy-format traces from harness runs on live S3 schedules
(harness/candidates/scratch-tools/dj-synth-traces.ts, traces/stages/_synthetic-dj): tree at shift 0 and 23: STAGE
PASS 157/157; the same scene with AIR_JUMP_COUNT 0 (no double jump): FAIL 19/157 (every outcome check but the buffer's).

jump-stand-buffer (decision 2026-11-17: moved from stages/_pending-glider into this stage)
  - Why it was pending: on the scene without double jump a press ~0.09 s before touchdown opened the glider. Now the
    second press of an airtime is an air jump; the glider needs a third press, so that failure cannot recur.
  - Unity: jump on landing in both repeats (press applied at 1.050 s, 0.028 m above / on the landing frame). The
    validated rules model gives jump on landing 50 %, lost 33 % (the touchdown cancel), air jump 18 % over the 50 Hz
    tick phase. The tree's sweep: buffered 413 + ground 77 (both = jump on landing; "ground" when the press frame is
    the landing frame), air 57, lost 2 of 549: every phase is inside Unity's spread.
  - Check: dj.open in {ground buffered, ground ground, ground air, ground lost}; rejects a glide, a double effect, or a
    missing first jump. dj.airSegments 1..2. No metric ranges (they depend on the outcome).
  - Value of a live run: which of the three outcomes the real answer schedule gives, and a guard against the glider
    regression; costs one ~8 s run. The lost touchdown press (PLAN 8.7, never observed in Unity) may show up here.
  - The old folder (expect.json for the single-jump scene) is in stages/_backup-pre-scratch-h/_pending-glider-folder.
