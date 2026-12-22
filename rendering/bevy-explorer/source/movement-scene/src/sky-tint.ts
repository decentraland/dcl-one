// The locomotion effects' tint by the time of day the sky shows. The engine draws particles unlit: a lump shows the light
// its sheet was baked under (tools/textures.ts) at every hour, so at night it would glow against the dark ground, and at
// sunrise and sunset stay a cold pale lump on warm ground. The scene multiplies each lump's colour by a tint for the
// time the sky shows (~system/Runtime getWorldTime): the player's clock, a scene's fixed time where the player stands,
// or a time the player forces, and the skip between them.
import { Color4 } from '@dcl/sdk/math'
import type { GetWorldTimeResponse } from '~system/Runtime'

const HOUR = 3600;
const DAY = 24 * HOUR;

type Rgb = readonly [number, number, number];
// sRGB: per channel, the tint that brings the lumps to the colour of the reference client's in frames taken at 00:00,
// 06:30, 12:00 and 18:30 (decisions.md has the fit). The ring takes the dust's tint. A channel stops at 1, as the engine
// clamps a particle's colour there.
const NIGHT: Rgb = [0.73, 0.74, 0.82]; // darker, bluish
const SUNRISE: Rgb = [1, 0.92, 0.7]; // warm
const NOON: Rgb = [1, 1, 1]; // the light the sheets are baked for
const SUNSET: Rgb = [1, 0.83, 0.81]; // warm, pinkish

// The tint by the hour of the day: each fitted tint holds over the hours around the one it is fitted at, and between
// them the tint is linear.
const TINT_BY_HOUR: readonly (readonly [number, Rgb])[] = [
  [0, NIGHT], [4.08, NIGHT],
  [5.4, SUNRISE], [6.96, SUNRISE],
  [9.6, NOON], [14.88, NOON],
  [17.88, SUNSET], [19.2, SUNSET],
  [20.52, NIGHT], [24, NIGHT],
];

// The tint at `seconds` past midnight, any whole number of days on.
export function skyTint(seconds: number): Color4 {
  const hour = (((seconds % DAY) + DAY) % DAY) / HOUR;
  const next = TINT_BY_HOUR.findIndex(([at]) => at > hour);
  const [from, a] = TINT_BY_HOUR[next - 1];
  const [to, b] = TINT_BY_HOUR[next];
  const f = (hour - from) / (to - from);
  return Color4.create(a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f, 1);
}

// s, the scene's clock: how often the scene reads the sky's time.
export const TINT_POLL = 1;
// s of the sky's time: the tint changes once the sky's time moves into another step of this length. The player's
// clock runs a day in two hours, so a step passes in 50 s; the skip to a scene's or a forced time crosses many steps in
// a second or two, and the tint follows it a read at a time.
export const TINT_STEP = 600;

// Whether `time`, what getWorldTime answers, is the scene's own until the engine first sends the sky's time: midnight,
// unlocked, off the clock and stopped. A read then would tint the lumps for midnight, and at any other hour they would
// flash to it once.
function unsent(time: GetWorldTimeResponse): boolean {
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
    private readonly read: () => Promise<GetWorldTimeResponse>,
    private readonly apply: (tint: Color4) => void,
    private readonly log: (error: unknown) => void = (error) => console.error('sky tint:', error),
  ) {}

  // A tick at `now` s, the scene's clock.
  update(now: number) {
    if (this.reading || now - this.lastRead < TINT_POLL) return;
    this.lastRead = now;
    this.reading = true;
    // a read that throws rejects here, so it lands in the catch
    new Promise<GetWorldTimeResponse>((resolve) => resolve(this.read()))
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
