import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Vector3 } from '@dcl/sdk/math'
import { beginTick } from '../src/clock'
import { GROUNDED_HEIGHT } from '../src/constants'
import { replyVelocity } from '../src/horizontal'
import { capSpeed } from '../src/index'
import { initParameters } from '../src/parameters'
import { nextSlope, noSlope } from '../src/slope'
import { expectSlide, initialVState, slideResync, verticalTick } from '../src/vertical'

const rad = (deg: number) => deg * Math.PI / 180

// The avatar on a plane face `deg` degrees from the horizontal that faces +x (down the face is +x), with a move of
// (`x`, `z`) m/s, reaching the face at 1 m/s, ticked `fps` times a second for `seconds` as the scene and the engine
// tick it: the scene takes the speed the avatar moved at, runs the vertical model and the horizontal reply and records
// what the reply moves the avatar at; the engine moves the avatar by collide-and-slide, which takes off the part of a
// move into the face along the face's normal and moves the avatar at all of one along it or away from it. The avatar
// rests on the face within GROUNDED_HEIGHT of it. Returns how far it rose over the start, the vertical speed it moved
// at over the last tick and the model's own vertical speed then.
function slide(deg: number, x: number, z: number, seconds = 2, fps = 60) {
  initParameters(undefined, undefined)
  const dt = 1 / fps
  const n = Vector3.create(Math.sin(rad(deg)), Math.cos(rad(deg)), 0)
  const s = initialVState()
  // falling at 1 m/s onto the face, which turns it down the face, so the slide does not start stuck
  Object.assign(s, { vy: -1, vg: -1 })
  const slope = noSlope()
  const v = Vector3.create(0, 0, 0)
  let y = 0, top = 0, gap = 0
  let actual = Vector3.create(0, 0, 0)
  for (let i = 0; i < Math.round(seconds * fps); i++) {
    beginTick(dt, dt)
    s.launched = false
    s.airLaunched = false
    nextSlope(slope, gap <= GROUNDED_HEIGHT ? deg : 0, Vector3.length(actual), n)
    slideResync(s, slope, actual.y)
    v.y = verticalTick(s, 0, false, false, false, false, false, dt, dt, slope)
    // the horizontal reply, as the scene's tick sends it (updateHorizontalVelocity)
    const h = replyVelocity(x, z, 0, 0, null, null, slope.angle > 0 && v.y <= 0 ? slope.normal : null)
    v.x = h.x + s.sx
    v.z = h.z + s.sz
    capSpeed(v)
    expectSlide(s, slope, v.x, v.y, v.z)
    const d = Vector3.scale(v, dt)
    const into = gap + Vector3.dot(d, n)
    const moved = into < 0 ? Vector3.subtract(d, Vector3.scale(n, into)) : d
    gap = Math.max(0, into)
    actual = Vector3.scale(moved, 1 / dt)
    y += moved.y
    top = Math.max(top, y)
  }
  return { top, vy: actual.y, model: s.vy }
}

test('a move up a steep face does not climb it, nor slow the slide', () => {
  for (const deg of [60, 85]) {
    const none = slide(deg, 0, 0)
    for (const up of [3, 6]) {
      const r = slide(deg, -up, 0)
      assert.ok(r.top < 1e-9, `${deg} degrees, ${up} m/s up the face: rose ${r.top} m`)
      assert.ok(Math.abs(r.vy - none.vy) < 1e-6, `${deg} degrees, ${up} m/s up: ${r.vy} m/s, ${none.vy} m/s with no move`)
    }
  }
})

test('a move down or along a steep face does not speed the slide up', () => {
  for (const deg of [60, 85]) {
    const none = slide(deg, 0, 0)
    for (const [x, z] of [[1, 0], [3, 0], [0, 3]]) {
      const r = slide(deg, x, z)
      // within 1%: a move down the face takes the avatar off it now and then, and it falls back onto it
      assert.ok(r.model >= none.model * 1.01, `${deg} degrees, move (${x}, ${z}): model ${r.model} m/s, ${none.model} m/s with none`)
      // the avatar moves no faster down than the slide and what collide-and-slide turns the move into
      const turned = x * Math.sin(rad(deg)) * Math.cos(rad(deg))
      assert.ok(r.vy >= none.vy * 1.01 - turned, `${deg} degrees, move (${x}, ${z}): ${r.vy} m/s, ${none.vy} m/s with none`)
    }
  }
})

// The avatar on flat ground 0.5 m from the foot of a plane face `deg` degrees from the horizontal that rises toward -x,
// moving into it at `u` m/s and pressing the jump on every tick, the key held or not, for `seconds` at 60 fps, with the
// collide-and-slide of slide() against the face and the ground. On the ground the reply cuts the move into the face
// ahead (steepAhead) and the model's jump starts from the ground's height. Returns the highest a ground jump launched
// from, the highest point reached in the first second and over the whole run.
function jumpAtFace(deg: number, u: number, held: boolean, seconds = 5) {
  initParameters(undefined, undefined)
  const fps = 60
  const dt = 1 / fps
  const n = Vector3.create(Math.sin(rad(deg)), Math.cos(rad(deg)), 0)
  const up = Vector3.create(0, 1, 0)
  const s = initialVState()
  const slope = noSlope()
  const v = Vector3.create(0, 0, 0)
  const p = Vector3.create(0.5, 0, 0)
  let actual = Vector3.create(0, 0, 0)
  let launch = 0, first = 0, top = 0
  for (let i = 0; i < seconds * fps; i++) {
    beginTick(dt, dt)
    s.launched = false
    s.airLaunched = false
    const gap = Vector3.dot(p, n)
    const onGround = p.y <= GROUNDED_HEIGHT && p.x >= 0
    nextSlope(slope, !onGround && gap <= GROUNDED_HEIGHT ? deg : 0, Vector3.length(actual), n, actual.y)
    if ((onGround || slope.angle > 0) && s.vy <= 0) s.y = p.y
    slideResync(s, slope, actual.y)
    s.triggerT = s.t
    v.y = verticalTick(s, 0, onGround, false, held, false, false, dt, dt, slope)
    if (s.launched) launch = Math.max(launch, p.y)
    const ahead = onGround ? { x: 1, z: 0, distance: Math.max(0, gap) / n.x } : null
    const h = replyVelocity(-u, 0, 0, 0, ahead, null, slope.angle > 0 && v.y <= 0 ? slope.normal : null)
    v.x = h.x + s.sx
    v.z = h.z + s.sz
    capSpeed(v)
    expectSlide(s, slope, v.x, v.y, v.z)
    const d = Vector3.scale(v, dt)
    // the corner where the face meets the ground: slide off each plane in turn until neither is entered
    for (let k = 0; k < 4; k++) {
      for (const [m, g] of [[n, Vector3.dot(p, n)], [up, p.y]] as const) {
        const into = g + Vector3.dot(d, m)
        if (into < 0) Vector3.subtractToRef(d, Vector3.scale(m, into), d)
      }
    }
    Vector3.addToRef(p, d, p)
    actual = Vector3.scale(d, 1 / dt)
    top = Math.max(top, p.y)
    if (i < fps) first = top
  }
  return { launch, first, top }
}

test('jumps into a steep face, pressed at every chance, do not climb it', () => {
  for (const deg of [47, 60, 85]) {
    for (const u of [1.5, 3, 6, 10]) {
      for (const held of [false, true]) {
        const r = jumpAtFace(deg, u, held)
        const at = `${deg} degrees, ${u} m/s into the face, key ${held ? 'held' : 'released'}`
        // the top of a jump, or of an air jump, against the face is no ground to jump from
        assert.ok(r.launch < 0.1, `${at}: a jump launched ${r.launch} m up the face`)
        assert.ok(r.top < r.first + 0.5, `${at}: ${r.top} m over 5 s, ${r.first} m in the first second`)
      }
    }
  }
})
