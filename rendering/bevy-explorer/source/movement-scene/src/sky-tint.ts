// The locomotion effects' tint by the time of day the sky shows. The engine draws particles unlit: a lump shows the light
// its sheet was baked under (tools/textures.ts) at every hour, so at night it would glow against the dark ground, and at
// sunrise and sunset stay a cold pale lump on warm ground. The scene multiplies each lump's colour by a tint for the
// time the sky shows (~system/Runtime getWorldTime): the player's clock, a scene's fixed time where the player stands,
// or a time the player forces, and the skip between them.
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

// The tint at each phase, sRGB, fitted to frames of the reference client in the test scene (sdk7-test-scenes, parcel
// 20,40) at 00:00, 06:30, 12:00 and 18:30, each on its phase's key: per channel, the tint that brings the p50 colour of
// a lump's body here, a footstep's, a jump's and a landing's puff, to the reference's at that hour. At night the
// reference's lumps are almost flat, their p90 luma a few levels over their p50, where ours keep the highlight and the
// rim baked into the sheet: the night key is fitted to the reference's p90 instead, on a footstep's, a landing's and
// the ring's lumps. It brings the landing's and the ring's within 1 of the reference's, leaves the footstep's 7 below,
// and their p50 about a fifth darker than the reference's. A jump's lumps were left out of that fit: their p90 comes
// out darker still, 11 below the reference's, and their p50 is 20 below it (decisions.md). The ring takes
// the same tint: its own fit differs by at most 0.05 on a channel. A channel stops at 1, as the engine clamps a
// particle's colour there, so at sunrise and sunset the lumps stay less red than the reference's (decisions.md).
export const TINT_BY_PHASE: readonly (readonly [number, readonly [number, number, number]])[] = [
  [0, [0.73, 0.74, 0.82]], // night: darker, bluish
  [0.25, [1, 0.92, 0.7]], // sunrise: warm
  [0.5, [1, 1, 1]], // day: the light the sheets are baked for
  [0.75, [1, 0.83, 0.81]], // sunset: warm, pinkish
  [1, [0.73, 0.74, 0.82]],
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

// What getWorldTime answers: the sky's time, s past midnight, and who sets it. A scene holds midnight, unlocked, off
// the clock and stopped until the engine first sends it the sky's time.
export type WorldTime = { seconds: number; locked?: boolean; speed?: number; followsClock?: boolean };

// Whether `time` is the scene's own until the engine first sends the sky's time: a read then would tint the lumps for
// midnight, and at any other hour they would flash to it once.
export function unsent(time: WorldTime): boolean {
  return time.seconds === 0 && !time.locked && !time.followsClock && !time.speed;
}

// Reads the sky's time once a TINT_POLL, one read at a time, and hands `apply` the tint of a time in another
// TINT_STEP than the last it handed. A read before the engine sends the time is passed over. A read or an `apply` that
// fails is logged and leaves the step as it was, so the next read tries again.
export class SkyTint {
  private step: number | undefined = undefined;
  private reading = false;
  private lastRead = -Infinity;

  constructor(
    private readonly read: () => Promise<WorldTime>,
    private readonly apply: (tint: Color4) => void,
    private readonly log: (error: unknown) => void = (error) => console.error('sky tint:', error),
  ) {}

  // A tick at `now` s, the scene's clock.
  update(now: number) {
    if (this.reading || now - this.lastRead < TINT_POLL) return;
    this.lastRead = now;
    this.reading = true;
    // a read that throws rejects here, so it lands in the catch
    new Promise<WorldTime>((resolve) => resolve(this.read()))
      .then((time) => {
        this.reading = false;
        if (!unsent(time)) this.set(time.seconds);
      })
      .catch((error) => {
        this.reading = false;
        this.log(error);
      });
  }

  // The sky's time, `seconds` past midnight.
  set(seconds: number) {
    if (!Number.isFinite(seconds)) return;
    const step = Math.floor(((seconds % DAY) + DAY) % DAY / TINT_STEP);
    if (step === this.step) return;
    this.apply(skyTint(seconds));
    this.step = step;
  }
}
