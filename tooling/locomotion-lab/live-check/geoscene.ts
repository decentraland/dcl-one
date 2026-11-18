// The harness scene stand-in (harness/lib/scene.ts) with raycasts answered against a 2D lane world (geo.ts) instead of
// the flat plane: RS_AVATAR = the avatar capsule swept from the cast origin (feet), RS_RAY = a ray; HIT_FIRST = the
// nearest hit, QUERY_ALL = one hit per collider. Normals are the collider's (pointing out of it).
import { SceneInstance } from '../harness/lib/scene.ts';
import { cast, type World } from './geo.ts';

type V3 = { x: number; y: number; z: number };

function rotate(v: V3, deg: number): V3 {
  // yaw about +y by deg (as yawQuat in harness/lib/scene.ts): (x, z) -> (x cos + z sin, -x sin + z cos)
  const h = (deg * Math.PI) / 180, c = Math.cos(h), s = Math.sin(h);
  return { x: v.x * c + v.z * s, y: v.y, z: -v.x * s + v.z * c };
}

export class GeoScene extends SceneInstance {
  world!: World;
  castCount = 0;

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
        this.castCount++;
        const L = Math.hypot(dir.x, dir.y, dir.z) || 1;
        const d2: [number, number] = [dir.x / L, dir.y / L];
        const all = opts.queryType === 1;
        const shape = opts.shape === 1 ? 'capsule' : 'ray';
        for (const h of cast(this.world, shape, [origin.x, origin.y], d2, opts.maxDistance, all)) {
          hits.push({
            length: h.t, normalHit: { x: h.n[0], y: h.n[1], z: 0 }, direction: dir, globalOrigin: origin,
            // the engine reports origin + direction * toi (scene_runner raycast_result.rs make_hit), not the contact point
            position: { x: origin.x + (dir.x / L) * h.t, y: origin.y + (dir.y / L) * h.t, z: origin.z + (dir.z / L) * h.t },
          });
        }
      }
      rc.cb({ hits, globalOrigin: origin, direction: dir });
    }
  }
}
