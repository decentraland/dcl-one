// The harness scene stand-in (harness/lib/scene.ts) with raycasts answered against the 3D track world (geo3.ts):
// RS_AVATAR = the avatar capsule swept from the cast origin (feet), RS_RAY = a ray; HIT_FIRST = the nearest hit,
// QUERY_ALL = one hit per collider. 3D version of stairs-slopes/geoscene.ts.
import { SceneInstance } from '../../harness/lib/scene.ts';
import { cast3, type V3 as T3, type World3 } from './geo3.ts';

type V3 = { x: number; y: number; z: number };
function rotate(v: V3, deg: number): V3 {
  const h = (deg * Math.PI) / 180, c = Math.cos(h), s = Math.sin(h);
  return { x: v.x * c + v.z * s, y: v.y, z: -v.x * s + v.z * c };
}

export class GeoScene3 extends SceneInstance {
  world!: World3;
  deliverRaycasts() {
    const self = this as any;
    for (const rc of self.raycasts as { entity: number; local: boolean; cb: (r: any) => void }[]) {
      const opts = self.raycastOpts.get(rc.entity);
      const t = self.transforms.get(rc.entity);
      const P: V3 = this.rayPos ?? this.playerPos;
      let origin: V3 = t ? { ...t.position } : { ...P };
      if (t && t.parent === 1) {
        const o = rotate(t.position, this.playerYaw);
        origin = { x: P.x + o.x, y: P.y + o.y, z: P.z + o.z };
      }
      const dir: V3 = rc.local ? rotate(opts.direction, this.playerYaw) : opts.direction;
      const hits: any[] = [];
      if (opts.maxDistance > 0) {
        const L = Math.hypot(dir.x, dir.y, dir.z) || 1;
        const d: T3 = [dir.x / L, dir.y / L, dir.z / L];
        const shape = opts.shape === 1 ? 'capsule' : 'ray';
        for (const h of cast3(this.world, shape, [origin.x, origin.y, origin.z], d, opts.maxDistance, opts.queryType === 1)) {
          hits.push({
            length: h.t, normalHit: { x: h.n[0], y: h.n[1], z: h.n[2] }, direction: dir, globalOrigin: origin,
            position: { x: origin.x + d[0] * h.t, y: origin.y + d[1] * h.t, z: origin.z + d[2] * h.t },
          });
        }
      }
      rc.cb({ hits, globalOrigin: origin, direction: dir });
    }
  }
}
