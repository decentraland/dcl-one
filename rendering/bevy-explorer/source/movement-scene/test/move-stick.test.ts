import assert from 'node:assert/strict'
import { test } from 'node:test'
import { initialState, snap, State, step, stickOf } from '../src/horizontal'

test('a stick gives its direction, z forward, and how far it is pushed', () => {
  const stick = stickOf({ x: 0.3, y: 0.4 })!
  assert.ok(Math.abs(stick.x - 0.6) < 1e-9 && Math.abs(stick.z - 0.8) < 1e-9 && Math.abs(stick.push - 0.5) < 1e-9)
})

test('a stick past its range counts as pushed all the way', () => {
  assert.equal(stickOf({ x: 1, y: 1 })!.push, 1)
})

test('no stick, a stick at rest and one that is not a number leave the move to the keys', () => {
  for (const stick of [undefined, { x: 0, y: 0 }, { x: NaN, y: 1 }, { x: Infinity, y: 1 }]) assert.equal(stickOf(stick), undefined)
})

const JOG = 8

// The axis speeds after `frames` frames of 1/60 s with the stick pushed all the way, `deg` degrees to the right of forward.
// The axes go through `snap` as the scene's input does, so a stick on an axis leaves the other at exactly 0.
function push(s: State, deg: number, frames: number) {
  const { x, z } = stickOf({ x: Math.sin(deg * Math.PI / 180), y: Math.cos(deg * Math.PI / 180) })!
  let slowest = Infinity
  for (let i = 0; i < frames; i++) {
    step(s, { x: snap(x), z: snap(z), limit: JOG, grounded: true, stick: true }, 1 / 60, true)
    slowest = Math.min(slowest, Math.hypot(s.ax, s.az))
  }
  return slowest
}

test('a stick flicked to the side keeps most of the speed, also when it lands exactly on the axis', () => {
  for (const deg of [89, 90, 91]) {
    const s = initialState()
    push(s, 0, 60)
    assert.ok(push(s, deg, 40) > JOG * 0.65, `${deg} degrees`)
    assert.ok(Math.abs(Math.hypot(s.ax, s.az) - JOG) < 0.05, `${deg} degrees`)
  }
})

test('a stick pulled back turns the move at once', () => {
  const s = initialState()
  push(s, 0, 60)
  assert.ok(push(s, 180, 1) > JOG * 0.99)
  assert.ok(s.az < 0)
})

test('a stick rolled past an axis does not throw the move to the other side', () => {
  const s = initialState()
  push(s, 20, 60)
  const before = s.ax
  push(s, -5, 1)
  assert.ok(s.ax > 0 && s.ax < before)
})
