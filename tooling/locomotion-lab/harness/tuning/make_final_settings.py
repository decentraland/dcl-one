# Pins the locomotion clip playback divisors to the clips' own speeds, so lowering the gait
# speed constants does not speed up the clips. usage: python make_final_settings.py <src dir>
import sys, os

p = os.path.join(sys.argv[1], 'settings.ts')
s = open(p, encoding='utf8').read()
pairs = [
    ("""  // Clip-playback divisor per locomotion clip = the gait's nominal speed, so the
  // clip plays at native 1.0x when moving at that speed and scales proportionally
  // otherwise (keeps the leg cadence matched to ground speed). Lower = faster legs.
  walkPlaybackDiv: WALK_SPEED,   // Walk clip
  jogPlaybackDiv: JOG_SPEED,     // Jog clip (default movement)
  sprintThreshold: 9.5,          // h-speed boundary: jog clip below, run clip above
  sprintPlaybackDiv: SPRINT_SPEED, // Run clip (sprint)""",
     """  // Clip-playback divisor per locomotion clip = the ground speed the clip's steps
  // match, so the clip plays at native 1.0x at that speed and scales proportionally
  // otherwise (keeps the leg cadence matched to ground speed). Lower = faster legs.
  // Fixed per clip, independent of the gait speeds.
  walkPlaybackDiv: 2.5,          // Walk clip
  jogPlaybackDiv: 8.18,          // Jog clip (default movement)
  sprintThreshold: 9.5,          // h-speed boundary: jog clip below, run clip above
  sprintPlaybackDiv: 11,         // Run clip (sprint)"""),
]
for old, new in pairs:
    if old not in s:
        raise SystemExit('not found')
    s = s.replace(old, new, 1)
open(p, 'w', encoding='utf8', newline='\r\n').write(s)
print('ok')
