const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Yaw read back from a player rotation that carries the glide bank (pitch/roll composed after the yaw, YXZ).
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const req = createRequire(LAB + '/harness/package.json');
const { Quaternion } = await import(pathToFileURL(req.resolve('@dcl/ecs-math')).href);
const d = Math.PI / 180;
const ax = (x: number, y: number, z: number, deg: number) => { const h = deg * d / 2, s = Math.sin(h); return Quaternion.create(x * s, y * s, z * s, Math.cos(h)); };
for (const [a, p, r] of [[30, 0, 20], [-120, 0, -20], [170, 5, 15], [30, 10, 0], [30, 10, 20]]) {
  const q = Quaternion.multiply(Quaternion.multiply(ax(0, 1, 0, a), ax(1, 0, 0, p)), ax(0, 0, 1, r));
  console.log(a, p, r, '->', Quaternion.toEulerAngles(q).y);
}
