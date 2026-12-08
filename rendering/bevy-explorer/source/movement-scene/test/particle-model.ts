// A model of the engine's particles as numbers, for tests that check an effect's config against measured values
// without rendering it. It follows the engine's particle system (crates/particle_system): the config's defaults
// (config.rs `from_proto`), the spawn on the emitter's shape (shape.wgsl, simulate.wgsl), one semi-implicit Euler step
// per engine frame (simulate.wgsl, forces.wgsl), and the size, colour and sprite-sheet frame a particle shows at its age
// (size.wgsl, color.wgsl, sprite_sheet.wgsl). Coordinates are the scene's (y up, z forward); the engine's own axes flip
// z, which changes no length, height or angle these tests read.
//
// What it is not: a picture. A particle's colour here is the linear colour the engine multiplies the texture by, not
// a pixel; how big a particle looks depends on its texture too, which the tests take from the texture's own numbers.
//
// What it leaves out, so a config that needs it fails here instead of being modelled wrong: shapes other than a cone
// (emitterOf throws), forces past gravity and a velocity limit (the tests check the effects set none), rotation (the
// engine draws a camera-facing particle without its turn). The emitter's transform is the caller's: in world space
// the engine places a spawn by the emitter's whole transform but turns its velocity by its rotation alone; in local
// space it draws positions and velocities through the emitter's transform, scale included, and the quad's size
// unscaled.
import { PBParticleSystem } from '@dcl/sdk/ecs'
import { Quaternion, Vector3 } from '@dcl/sdk/math'

// m/s²: the engine's gravity, which a particle system's `gravity` scales (config.rs GRAVITY)
export const GRAVITY = 10

export type Emitter = {
  lifetime: number
  size: [number, number]
  speed: [number, number]
  gravity: number
  // radians, m: a cone's angle at its rim and its radius (0, 0 for a point)
  cone: { angle: number; radius: number }
  sizeOverTime: [number, number]
  // linear RGBA: a particle's colour, drawn between the two at its spawn, and the colour over its life it is
  // multiplied by (white, white without one)
  initialColour: [Rgba, Rgba]
  colourOverTime: [Rgba, Rgba]
  tiles: number
  framesPerSecond: number
}

export type Rgba = [number, number, number, number]

const srgbToLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
const linear = (c: { r: number; g: number; b: number; a: number } | undefined): Rgba =>
  c ? [srgbToLinear(c.r), srgbToLinear(c.g), srgbToLinear(c.b), c.a] : [1, 1, 1, 1]
const mix = ([s, e]: [Rgba, Rgba], t: number) => [0, 1, 2, 3].map((i) => s[i] + (e[i] - s[i]) * t) as Rgba

// The engine's reading of a particle system, with its defaults for what the scene leaves out.
export function emitterOf(ps: PBParticleSystem): Emitter {
  if (ps.shape?.$case !== 'cone') throw new Error(`the model knows only a cone, not ${ps.shape?.$case ?? 'a point'}`)
  const { cone } = ps.shape
  const range = (r: { start: number; end: number } | undefined, d: number): [number, number] => (r ? [r.start, r.end] : [d, d])
  return {
    lifetime: Math.max(ps.lifetime ?? 5, Number.EPSILON),
    size: range(ps.initialSize, 1),
    speed: range(ps.initialVelocitySpeed, 1),
    gravity: ps.gravity ?? 0,
    cone: { angle: ((cone.angle ?? 25) * Math.PI) / 180, radius: cone.radius ?? 1 },
    sizeOverTime: range(ps.sizeOverTime, 1),
    initialColour: [linear(ps.initialColor?.start), linear(ps.initialColor?.end)],
    colourOverTime: [linear(ps.colorOverTime?.start), linear(ps.colorOverTime?.end)],
    tiles: ps.spriteSheet ? Math.max(ps.spriteSheet.tilesX, 1) * Math.max(ps.spriteSheet.tilesY, 1) : 1,
    framesPerSecond: ps.spriteSheet ? ps.spriteSheet.framesPerSecond ?? 30 : 0,
  }
}

export type Particle = {
  position: Vector3.MutableVector3; velocity: Vector3.MutableVector3; size: number; colour: Rgba; age: number
}

// The draws of one spawn, each in [0, 1): where on the cone's disc (`radius`, `angle` around it), the speed, the size
// and the colour between their ends.
export type Draws = { radius: number; around: number; speed: number; size: number; colour?: number }

// A particle spawned by an emitter at `position` turned by `rotation` (world space: the particle is left where it was
// thrown). On the cone's disc at √radius of its radius, thrown along its axis (the emitter's forward) turned out
// towards its place by the cone's angle times its share of the radius.
export function spawn(em: Emitter, position: Vector3.ReadonlyVector3, rotation: Quaternion.ReadonlyQuaternion, d: Draws): Particle {
  const r = em.cone.radius * Math.sqrt(d.radius)
  const a = d.around * 2 * Math.PI
  const local = Vector3.create(r * Math.cos(a), r * Math.sin(a), 0)
  let direction = Vector3.Forward()
  if (r > 0) {
    const theta = em.cone.angle * Math.min(Math.max(r / Math.max(em.cone.radius, 1e-6), 0), 1)
    const out = Vector3.normalize(local)
    direction = Vector3.add(Vector3.scale(Vector3.Forward(), Math.cos(theta)), Vector3.scale(out, Math.sin(theta)))
  }
  const speed = em.speed[0] + (em.speed[1] - em.speed[0]) * d.speed
  return {
    position: Vector3.add(position, Vector3.rotate(local, rotation)),
    velocity: Vector3.scale(Vector3.rotate(direction, rotation), speed),
    size: em.size[0] + (em.size[1] - em.size[0]) * d.size,
    colour: mix(em.initialColour, d.colour ?? 0),
    age: 0,
  }
}

// One engine frame of `dt` s for a live particle: its age, then gravity on its velocity, then its velocity on its
// position (semi-implicit Euler). The frame that spawns a particle does not step it.
export function step(p: Particle, em: Emitter, dt: number) {
  p.age += dt
  p.velocity.y -= GRAVITY * em.gravity * dt
  p.position = Vector3.add(p.position, Vector3.scale(p.velocity, dt))
}

// A particle stepped frame by frame: the states the engine draws, from the spawning frame's (age 0) to its last frame
// alive, at the engine's frame times `frames` (s).
export function run(p: Particle, em: Emitter, frames: number[]): Particle[] {
  const q = { ...p, position: Vector3.clone(p.position), velocity: Vector3.clone(p.velocity) }
  const out: Particle[] = [{ ...q, position: Vector3.clone(q.position), velocity: Vector3.clone(q.velocity) }]
  for (const dt of frames) {
    if (!alive(q, em)) break
    step(q, em, dt)
    if (!alive(q, em)) break
    out.push({ ...q, position: Vector3.clone(q.position), velocity: Vector3.clone(q.velocity) })
  }
  return out
}

export const alive = (p: Particle, em: Emitter) => em.lifetime > 0 && p.age < em.lifetime
const lifeFraction = (p: Particle, em: Emitter) => Math.min(Math.max(p.age / em.lifetime, 0), 1)

// m: the particle's quad, side to side
export const sizeAt = (p: Particle, em: Emitter) =>
  p.size * (em.sizeOverTime[0] + (em.sizeOverTime[1] - em.sizeOverTime[0]) * lifeFraction(p, em))

// linear RGBA the texture is multiplied by: the particle's colour times its colour over its life
export function colourAt(p: Particle, em: Emitter): Rgba {
  const over = mix(em.colourOverTime, lifeFraction(p, em))
  return [0, 1, 2, 3].map((i) => p.colour[i] * over[i]) as Rgba
}

// the sprite sheet's frame, wrapping past the last
export const frameAt = (p: Particle, em: Emitter) =>
  em.tiles <= 1 ? 0 : Math.floor(Math.max(p.age * em.framesPerSecond, 0)) % em.tiles
