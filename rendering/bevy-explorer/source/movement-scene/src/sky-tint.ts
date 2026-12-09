// The locomotion effects' tint by the time of day the sky shows. The engine draws particles unlit: a lump shows the light
// its sheet was baked under (tools/textures.ts) at every hour, so at night it glows against the dark ground, and at
// sunrise and sunset it stays a cold pale lump on warm ground. The scene multiplies each lump's colour by the light the
// sky gives a lit surface at that time, relative to noon's, which the sheets are baked for. It reads the time the sky
// shows (~system/Runtime getWorldTime): the player's clock, a scene's fixed time where the player stands, or a time the
// player forces, and the skip between them.
import { Color4 } from '@dcl/sdk/math'

// s: a day
const DAY = 24 * 3600;

// The sky's phase by the fraction of the day: 0 night, 0.25 sunrise, 0.5 day, 0.75 sunset, 1 night again. The engine's
// sky preset keys its light, its ambient and its fog by these phases (`common::sky_preset::TIME_TO_PHASE`), linear
// between keys, and the tint follows the same keys.
export const TIME_TO_PHASE: readonly (readonly [number, number])[] = [
  [0, 0], [0.17, 0], [0.225, 0.25], [0.29, 0.25], [0.4, 0.5], [0.62, 0.5], [0.745, 0.75], [0.8, 0.75], [0.855, 1],
  [1, 1],
];

// The tint at each phase, sRGB: the colour the sky's light gives a grey ground at that phase over its colour at noon,
// as the web build draws the locomotion test track's ground at 00:00, 06:30, 12:00 and 18:30, each on its phase's key.
// The ground takes the sun's or the moon's light and the sky's ambient as a lit lump would, so a lump tinted by it
// keeps its brightness against the ground at every hour: about 1.45 times the ground's luma, as at noon. A light
// computed from the preset's ramps alone would miss the light's angle, the ambient's sky map and the tone mapping
// that the drawn ground has passed through.
export const TINT_BY_PHASE: readonly (readonly [number, readonly [number, number, number]])[] = [
  [0, [0.25, 0.22, 0.57]], // night: moonlight, dark and blue
  [0.25, [0.65, 0.33, 0.3]], // sunrise: dim and red
  [0.5, [1, 1, 1]], // day: the light the sheets are baked for
  [0.75, [0.68, 0.29, 0.32]], // sunset: dim and red
  [1, [0.25, 0.22, 0.57]],
];

// Linear between the keys `[at, value]`, sorted by `at`, clamped outside them.
function sample<T>(keys: readonly (readonly [number, T])[], at: number, lerp: (a: T, b: T, f: number) => T): T {
  if (at <= keys[0][0]) return keys[0][1];
  for (let i = 1; i < keys.length; i++) {
    const [a, va] = keys[i - 1];
    const [b, vb] = keys[i];
    if (at <= b) return lerp(va, vb, (at - a) / (b - a));
  }
  return keys[keys.length - 1][1];
}

// The tint at `seconds` past midnight, any whole number of days on.
export function skyTint(seconds: number): Color4 {
  const fraction = (((seconds / DAY) % 1) + 1) % 1;
  const phase = sample(TIME_TO_PHASE, fraction, (a, b, f) => a + (b - a) * f);
  const [r, g, b] = sample(TINT_BY_PHASE, phase, (a, b, f) => a.map((x, i) => x + (b[i] - x) * f) as [number, number, number]);
  return Color4.create(r, g, b, 1);
}

// s, the scene's clock: how often the scene reads the sky's time.
export const TINT_POLL = 1;
// s of the sky's time: the tint changes once the sky's time moves into another step of this length. The player's
// clock runs a day in two hours, so a step passes in 50 s; the skip to a scene's or a forced time crosses many steps in
// a second or two, and the tint follows it a read at a time.
export const TINT_STEP = 600;

// Reads the sky's time once a TINT_POLL, one read at a time, and hands `apply` the tint of a time in another
// TINT_STEP than the last it handed. A read that fails leaves the tint as it is.
export class SkyTint {
  private step: number | undefined = undefined;
  private reading = false;
  private lastRead = -Infinity;

  constructor(private readonly read: () => Promise<number>, private readonly apply: (tint: Color4) => void) {}

  // A tick at `now` s, the scene's clock.
  update(now: number) {
    if (this.reading || now - this.lastRead < TINT_POLL) return;
    this.lastRead = now;
    this.reading = true;
    this.read().then(
      (seconds) => {
        this.reading = false;
        this.set(seconds);
      },
      () => {
        this.reading = false;
      },
    );
  }

  // The sky's time, `seconds` past midnight.
  set(seconds: number) {
    if (!Number.isFinite(seconds)) return;
    const step = Math.floor(((seconds % DAY) + DAY) % DAY / TINT_STEP);
    if (step === this.step) return;
    this.step = step;
    this.apply(skyTint(seconds));
  }
}
