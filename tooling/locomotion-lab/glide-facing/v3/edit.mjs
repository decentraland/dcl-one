// Applies the v3 glide-facing change to a copy of movement-scene/src (CRLF kept).
import fs from 'node:fs';
const dir = process.argv[2];
const rep = (file, from, to) => {
  const p = `${dir}/${file}`; let s = fs.readFileSync(p, 'utf8');
  const f = from.join('\r\n'), t = to.join('\r\n');
  if (!s.includes(f)) throw new Error(`${file}: anchor not found:\n${f}`);
  s = s.replace(f, t); fs.writeFileSync(p, s);
};
rep('constants.ts', [
  'export const TURN_FULL_TIME = 0.1; // time to turn fully towards target',
  '// max degrees to turn while gliding (set to inf for TURN_FULL_TIME to apply). The glide faces its direction of travel,',
  '// which a key spiral turns at 200-370 deg/s at glide speed: slower, the facing falls behind it, and past half a turn',
  '// behind it turns back the other way.',
  'export const GLIDER_TURN_MAX_DEGREES_SEC = 360;',
  '',
], [
  'export const TURN_FULL_TIME = 0.1; // time to turn fully towards target',
  '',
]);
rep('horizontal.ts', [
  '  FIXED_STEP, GLIDER_TURN_MAX_DEGREES_SEC, GROUND_ACCEL,',
], [
  '  FIXED_STEP, GROUND_ACCEL,',
]);
rep('horizontal.ts', [
  '  let turnSpeed = isGliding ? GLIDER_TURN_MAX_DEGREES_SEC : TURN_MAX_DEGREES_SEC;',
  '',
  '  // While gliding',
], [
  '  // While gliding',
]);
rep('horizontal.ts', [
  '    if (Math.abs(targetOrientation - orientation) < 1) {',
  '      orientation = targetOrientation;',
  '    } else {',
], [
  '    if (Math.abs(targetOrientation - orientation) < 1) {',
  '      orientation = targetOrientation;',
  '    } else if (isGliding) {',
  '      // The glide turns the facing a share t of the way to the direction of travel per tick, as a rotation blend: the',
  '      // turn is the angle of the blended half-angle rotation, with no limit in degrees a second. A key spiral on a',
  '      // slow glide turns the direction of travel at 350-1300 deg/s; the facing trails it by about TURN_FULL_TIME of',
  '      // that turn, where a limit would let it fall further behind on every lap.',
  '      const t = Math.min(tickTime / TURN_FULL_TIME, 1);',
  '      const half = relativeDegrees(0, targetOrientation - orientation) * Math.PI / 360;',
  '      const turn = 2 * Math.atan2(t * Math.sin(half), 1 - t + t * Math.cos(half)) * 180 / Math.PI;',
  '      orientation = relativeDegrees(180, orientation + turn);',
  '    } else {',
]);
rep('horizontal.ts', [
  '        orientation - turnSpeed * tickTime,',
  '        Math.min(',
  '          orientation + turnSpeed * tickTime,',
], [
  '        orientation - TURN_MAX_DEGREES_SEC * tickTime,',
  '        Math.min(',
  '          orientation + TURN_MAX_DEGREES_SEC * tickTime,',
]);
