import assert from 'node:assert/strict'
import { test } from 'node:test'
import { turnToward } from '../src/turn'

// Degrees the facing may differ by between two frame rates after the same time
const TOLERANCE = 0.01

// The facing after an about-turn (a heading 180 degrees from the facing) has run for `seconds` in ticks of `tick` s
function aboutTurn(tick: number, seconds: number): number {
  let facing = 0
  for (let i = 0; i < Math.round(seconds / tick); i++) facing = turnToward(facing, 180, tick)
  return facing
}

test('an about-turn opens at 22.6 degrees in a 60 fps frame', () => {
  assert.ok(Math.abs(aboutTurn(1 / 60, 1 / 60) - 2 * Math.atan(1 / 5) * 180 / Math.PI) < 1e-9)
})

for (const fps of [10, 30]) {
  test(`an about-turn at ${fps} fps faces where it faces at 60 fps after the same time`, () => {
    for (const seconds of [0.1, 0.2, 0.3, 0.5, 1]) {
      const at60 = aboutTurn(1 / 60, seconds)
      const atFps = aboutTurn(1 / fps, seconds)
      assert.ok(Math.abs(atFps - at60) <= TOLERANCE, `after ${seconds} s: ${atFps} at ${fps} fps, ${at60} at 60 fps`)
    }
  })
}

test('a 60 fps frame a little longer or shorter than 1/60 s turns about as far as a 1/60 s frame', () => {
  const at60 = aboutTurn(1 / 60, 1 / 60)
  for (const frame of [0.0164, 0.0169]) {
    const facing = turnToward(0, 180, frame)
    assert.ok(Math.abs(facing - at60) < 0.5, `${facing} in a ${frame} s frame, ${at60} in 1/60 s`)
  }
})

test('a 0.25 s tick turns as far as 60 fps does in 0.25 s and stops short of the heading', () => {
  const facing = turnToward(0, 180, 0.25)
  assert.ok(180 - facing > 1, `the facing snaps to ${facing}`)
  const at60 = aboutTurn(1 / 60, 0.25)
  assert.ok(Math.abs(facing - at60) <= TOLERANCE, `${facing} in one 0.25 s tick, ${at60} at 60 fps`)
})
