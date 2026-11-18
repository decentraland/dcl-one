// Runs the REAL movement-scene source (src/*.ts) outside the engine.
//
// The scene's own files are bundled unchanged with esbuild. Only its imports from the SDK are
// replaced, per instance, by a small ECS stand-in (below): `@dcl/sdk/ecs`, `@dcl/sdk` and
// `~system/EnvironmentApi`. `@dcl/sdk/math` is the real `@dcl/ecs-math` (what the SDK re-exports).
// Every replay gets a fresh instance, so module-level scene state never leaks between runs.
import * as esbuild from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { HARNESS } from './profile.ts';

const requireHere = createRequire(path.join(HARNESS, 'package.json'));
const ECS_MATH = requireHere.resolve('@dcl/ecs-math');

export interface Overrides {
  constants?: Record<string, number>; // src/constants.ts `export const NAME = ...` replaced at bundle time
  settings?: Record<string, number>;  // src/settings.ts `settings` fields assigned before main()
}

export async function bundleScene(srcDir: string, ov: Overrides = {}): Promise<string> {
  const abs = path.resolve(srcDir);
  if (!fs.existsSync(path.join(abs, 'index.ts'))) throw new Error(`no index.ts in ${abs}`);
  const used = new Set<string>();
  const plugin: esbuild.Plugin = {
    name: 'harness',
    setup(b) {
      b.onResolve({ filter: /^(@dcl\/sdk\/ecs|@dcl\/sdk|~system\/.*)$/ }, (a) => ({ path: a.path, external: true }));
      b.onResolve({ filter: /^@dcl\/sdk\/math$/ }, () => ({ path: ECS_MATH }));
      b.onLoad({ filter: /constants\.ts$/ }, (a) => {
        if (path.dirname(a.path) !== abs) return undefined;
        let text = fs.readFileSync(a.path, 'utf8');
        for (const [name, value] of Object.entries(ov.constants ?? {})) {
          const re = new RegExp(`(export const ${name}\\s*(?::\\s*\\w+\\s*)?=\\s*)([^;\\n]+)`);
          if (!re.test(text)) throw new Error(`constant ${name} not found in constants.ts`);
          text = text.replace(re, `$1${JSON.stringify(value)}`);
          used.add(name);
        }
        return { contents: text, loader: 'ts' };
      });
    },
  };
  const res = await esbuild.build({
    stdin: {
      contents: `export * as index from './index'; export { settings } from './settings';`,
      resolveDir: abs, loader: 'ts', sourcefile: 'harness-entry.ts',
    },
    bundle: true, write: false, format: 'cjs', platform: 'neutral', target: 'es2020',
    mainFields: ['module', 'main'], tsconfigRaw: { compilerOptions: {} }, logLevel: 'silent',
    plugins: [plugin],
  });
  for (const name of Object.keys(ov.constants ?? {})) if (!used.has(name)) throw new Error(`constant ${name} not applied`);
  return res.outputFiles[0].text;
}

// ---------------------------------------------------------------- ECS stand-in

type V3 = { x: number; y: number; z: number };
type Q = { x: number; y: number; z: number; w: number };

/** Cost counters (cpu-bench.ts), summed over every instance: ticks run and raycast results delivered.
 *  Every cast the scene registers is continuous, so one delivery per tick = one cast the engine runs that tick
 *  (active = maxDistance > 0; avatar = RS_AVATAR shape cast, the engine's dearer kind). tickMs: wall time inside
 *  tick() (scene systems + the stand-in's raycast delivery; not the bundle's per-run instantiation). Counting only. */
export const costCounters = { ticks: 0, tickMs: 0, casts: 0, activeCasts: 0, avatarCasts: 0 };
export function resetCostCounters() {
  costCounters.ticks = costCounters.tickMs = costCounters.casts = costCounters.activeCasts = costCounters.avatarCasts = 0;
}

export interface MovementInfo {
  stepTime: number;
  previousStepTime: number;
  requestedVelocity?: V3;
  actualVelocity?: V3;
  externalVelocity?: V3;
}

export interface SceneInput { fwd: number; right: number; walk: boolean; sprint: boolean; jump: boolean }

export interface Reply { velocity: V3; orientation: number; anim: string }

const IA = { IA_POINTER: 0, IA_PRIMARY: 1, IA_SECONDARY: 2, IA_ANY: 3, IA_FORWARD: 4, IA_BACKWARD: 5, IA_RIGHT: 6, IA_LEFT: 7, IA_JUMP: 8, IA_WALK: 9, IA_ACTION_3: 10, IA_ACTION_4: 11, IA_ACTION_5: 12, IA_ACTION_6: 13, IA_MODIFIER: 14 };
const PLAYER = 1, CAMERA = 2;

function rotate(v: V3, q: Q): V3 {
  // q * v * q^-1
  const { x, y, z, w } = q;
  const ix = w * v.x + y * v.z - z * v.y, iy = w * v.y + z * v.x - x * v.z;
  const iz = w * v.z + x * v.y - y * v.x, iw = -x * v.x - y * v.y - z * v.z;
  return {
    x: ix * w + iw * -x + iy * -z - iz * -y,
    y: iy * w + iw * -y + iz * -x - ix * -z,
    z: iz * w + iw * -z + ix * -y - iy * -x,
  };
}
const yawQuat = (deg: number): Q => {
  const h = (deg * Math.PI) / 360;
  return { x: 0, y: Math.sin(h), z: 0, w: Math.cos(h) };
};

/** One scene instance plus the world it sees. The driver sets the world, then calls tick(). */
export class SceneInstance {
  // world as the scene sees it at dispatch
  playerPos: V3 = { x: 0, y: 0, z: 0 };
  // engine-side avatar position for casts from entities parented to the player (null = playerPos). The engine casts
  // from the avatar itself, while the player Transform a scene reads is the last one sent (1 cm delta check).
  rayPos: V3 | null = null;
  playerYaw = 0;          // SDK yaw (deg) of the avatar transform, = last applied orientation
  cameraYaw = 0;
  input: SceneInput = { fwd: 0, right: 0, walk: false, sprint: false, jump: false };
  info: MovementInfo | null = null;
  groundY = 0;            // flat ground plane (the empty parcel); null-free, raycasts hit it from above
  // optional ground height under (x, z) instead of groundY (a ledge, harness/dj.ts); null = the flat plane
  groundAt: ((x: number, z: number) => number) | null = null;
  reply: Reply | null = null;
  settings: Record<string, number>;
  private systems: { fn: (dt: number) => void; prio: number; order: number }[] = [];
  private transforms = new Map<number, any>();
  private raycasts: { entity: number; local: boolean; cb: (r: any) => void }[] = [];
  private raycastOpts = new Map<number, any>();
  private nextEntity = 512;

  constructor(code: string, ov: Overrides = {}) {
    const self = this;
    const noop = new Proxy({}, { get: () => () => undefined });
    const transform = {
      get(e: number) {
        if (e === PLAYER) return { position: { ...self.playerPos }, rotation: yawQuat(self.playerYaw), scale: { x: 1, y: 1, z: 1 } };
        if (e === CAMERA) return { position: { ...self.playerPos }, rotation: yawQuat(self.cameraYaw), scale: { x: 1, y: 1, z: 1 } };
        const t = self.transforms.get(e);
        if (!t) throw new Error(`Transform.get: entity ${e} has no Transform`);
        return t;
      },
      getMutable(e: number) { return transform.get(e); },
      getOrNull(e: number) { return e === PLAYER || e === CAMERA || self.transforms.has(e) ? transform.get(e) : null; },
      has(e: number) { return e === PLAYER || e === CAMERA || self.transforms.has(e); },
      create(e: number, v: any = {}) { return transform.createOrReplace(e, v); },
      createOrReplace(e: number, v: any = {}) {
        const t = {
          position: { x: 0, y: 0, z: 0, ...(v.position ?? {}) },
          rotation: { x: 0, y: 0, z: 0, w: 1, ...(v.rotation ?? {}) },
          scale: { x: 1, y: 1, z: 1, ...(v.scale ?? {}) }, parent: v.parent,
        };
        self.transforms.set(e, t);
        return t;
      },
    };
    const ecs = {
      engine: {
        PlayerEntity: PLAYER, CameraEntity: CAMERA, RootEntity: 0,
        addEntity: () => self.nextEntity++,
        removeEntity: () => undefined,
        addSystem(fn: any, prio = 100000) { self.systems.push({ fn, prio, order: self.systems.length }); },
        removeSystem: () => undefined,
      },
      Transform: transform,
      AvatarMovementInfo: { getOrNull: (e: number) => (e === PLAYER ? self.info : null), get: () => self.info },
      AvatarMovement: {
        createOrReplace(_e: number, v: any) {
          self.reply = { velocity: { x: v.velocity.x, y: v.velocity.y, z: v.velocity.z }, orientation: v.orientation, anim: v.animation?.src ?? '' };
        },
      },
      AssetLoad: noop, Material: noop, MeshRenderer: noop, MeshCollider: noop, VisibilityComponent: noop,
      Raycast: { getMutable: (e: number) => self.raycastOpts.get(e), get: (e: number) => self.raycastOpts.get(e) },
      raycastSystem: {
        registerGlobalDirectionRaycast(d: any, cb: any) { self.addRaycast(d, cb, false); },
        registerLocalDirectionRaycast(d: any, cb: any) { self.addRaycast(d, cb, true); },
      },
      inputSystem: {
        isPressed(a: number) {
          const i = self.input;
          switch (a) {
            case IA.IA_FORWARD: return i.fwd > 0;
            case IA.IA_BACKWARD: return i.fwd < 0;
            case IA.IA_RIGHT: return i.right > 0;
            case IA.IA_LEFT: return i.right < 0;
            case IA.IA_WALK: return i.walk;
            case IA.IA_MODIFIER: return i.sprint;
            case IA.IA_JUMP: return i.jump;
            default: return false;
          }
        },
        isTriggered: () => false,
        getInputCommand: () => undefined,
      },
      InputAction: IA,
      RaycastQueryType: { RQT_HIT_FIRST: 0, RQT_QUERY_ALL: 1, RQT_NONE: 2 },
      RaycastShape: { RS_RAY: 0, RS_AVATAR: 1 },
      ColliderLayer: { CL_NONE: 0, CL_POINTER: 1, CL_PHYSICS: 2 },
    };
    // a resolved promise's callback runs after main() returns: queue it and run it right after main()
    const deferred: (() => void)[] = [];
    const env = { getExplorerConfiguration: () => ({ then: (cb: any) => deferred.push(() => cb({ clientUri: 'bevy-explorer', configurations: (globalThis as any).__explorerConfigurations ?? {} })) }) };
    const mods: Record<string, any> = { '@dcl/sdk/ecs': ecs, '@dcl/sdk': {}, '~system/EnvironmentApi': env };
    const module = { exports: {} as any };
    const req = (name: string) => {
      if (name in mods) return mods[name];
      throw new Error(`scene requires unknown module ${name}`);
    };
    new Function('require', 'module', 'exports', code)(req, module, module.exports);
    const exp = module.exports;
    this.settings = exp.settings;
    Object.assign(this.settings, ov.settings ?? {});
    // raycast results are delivered by the SDK's raycast system at the regular priority (100000):
    // after initFrame (100001) has read the player transform, before recordGroundState (99998)
    ecs.engine.addSystem(() => this.deliverRaycasts(), 100000);
    exp.index.main();
    for (const f of deferred) f();
  }

  private addRaycast(d: any, cb: any, local: boolean) {
    this.raycastOpts.set(d.entity, { ...d.opts });
    this.raycasts.push({ entity: d.entity, local, cb });
  }

  // Empty parcel: a flat walkable plane at groundY and nothing else. Downward casts hit it,
  // every other cast hits nothing.
  private deliverRaycasts() {
    const q = yawQuat(this.playerYaw);
    for (const rc of this.raycasts) {
      const opts = this.raycastOpts.get(rc.entity);
      costCounters.casts++;
      if (opts.maxDistance > 0) { costCounters.activeCasts++; if (opts.shape === 1) costCounters.avatarCasts++; }
      const t = this.transforms.get(rc.entity);
      const P = this.rayPos ?? this.playerPos;
      let origin: V3 = t ? { ...t.position } : { ...P };
      if (t && t.parent === PLAYER) {
        const o = rotate(t.position, q);
        origin = { x: P.x + o.x, y: P.y + o.y, z: P.z + o.z };
      }
      const dir: V3 = rc.local ? rotate(opts.direction, q) : opts.direction;
      const hits: any[] = [];
      const gy = this.groundAt ? this.groundAt(origin.x, origin.z) : this.groundY;
      if (opts.maxDistance > 0 && dir.y < -1e-6 && origin.y >= gy) {
        const length = (origin.y - gy) / -dir.y;
        if (length <= opts.maxDistance) {
          hits.push({
            length, normalHit: { x: 0, y: 1, z: 0 }, direction: dir, globalOrigin: origin,
            position: { x: origin.x + dir.x * length, y: gy, z: origin.z + dir.z * length },
          });
        }
      }
      rc.cb({ hits, globalOrigin: origin, direction: dir });
    }
  }

  /** One scene tick (one onUpdate), with the world/input/info set by the driver. */
  tick(dt: number): Reply {
    this.reply = null;
    costCounters.ticks++;
    const t0 = performance.now();
    const order = [...this.systems].sort((a, b) => b.prio - a.prio || a.order - b.order);
    for (const s of order) s.fn(dt);
    costCounters.tickMs += performance.now() - t0;
    if (!this.reply) throw new Error('scene did not write AvatarMovement');
    return this.reply;
  }
}
