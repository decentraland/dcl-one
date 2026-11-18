ft2f (2026-11-17). Items 0, 2: patches/ (committed 42ab6b19c, 0551ae03c). Items 1, 3, 4, 5: committed 8d13fcb88, 82bceace2, 5cc51075d, 17345dc3d.
sim.ts: geometry replay, --bevy <trace set> --sched replay|inframe|redispatch|nore [--re-late p] [--assist slopeLimit,snap,step]
  (assist.ts = the engine's collide-and-slide with the assists; the scene gets avatarMovementAssist through harness/lib/scene.ts
  globalThis.__explorerConfigurations). run.sh <label> <scene dir> [sim opts]: all sets + stairs-slopes/ledge-wall/hardland scores;
  flips.mjs <A> <B>: verdict flips; cmp.mjs <A> <B>: position diff + response; coyote.sh <label> <scene> [sim opts];
  dump.mjs <label> <path regex> [x0 x1 t0 t1]: frames; hardland.mjs: live-check2/hardland.mjs with a stun-never-ends guard.
sub.py <edits.py>: exact replacements in tracked files (keeps line endings); scene-only.py: the scene part of an edits file onto a copy.
scenes/: base = HEAD before item 1, c1/s3/c4/c5 = tree after items 1/3/4/5. kata-ft2f-*.md: the Kata posts.
