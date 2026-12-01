import { readFile } from 'node:fs/promises'

const [dclPath, ...referencePaths] = process.argv.slice(2)
if (!dclPath || !referencePaths.length) throw Error('Pass the Explorer JSONL and one or more native trace JSON files')

const round = value => Number.isFinite(value) ? Number(value.toFixed(3)) : null
const angleBetween = (a, b) => Math.abs((((a - b) % 360 + 540) % 360) - 180)
const percentile = (samples, q) => samples.slice().sort((a, b) => a - b)[Math.ceil(samples.length * q) - 1]

function summarize(frames) {
  const switchIndex = frames.findIndex(frame => frame.fwd < 0)
  const releaseIndex = frames.findIndex((frame, i) => i > switchIndex && frame.fwd === 0)
  if (switchIndex < 1 || releaseIndex < 0 || frames.length < 20) throw Error('Expected start, reversal and release')
  const before = frames[switchIndex - 1]
  const reversal = frames[switchIndex]
  const release = frames[releaseIndex]
  const returning = frames.slice(switchIndex, releaseIndex)
  const zero = returning.find(frame => frame.vz < 0)
  const yaw150 = returning.find(frame => angleBetween(frame.avatarYaw, before.avatarYaw) >= 150)
  const stop = frames.slice(releaseIndex).find(frame => Math.abs(frame.vz) < 0.1)
  return {
    samples: frames.length,
    forwardPeakMps: round(Math.max(...frames.slice(0, switchIndex).map(frame => frame.vz))),
    reversalMs: round((zero?.t - reversal.t) * 1000),
    avatarYawAtReversalDeg: round(zero && angleBetween(zero.avatarYaw, before.avatarYaw)),
    avatarYaw150Ms: round((yaw150?.t - reversal.t) * 1000),
    forwardTravelAfterReverseM: round(Math.max(...returning.map(frame => frame.z)) - before.z),
    releaseToStopMs: round((stop?.t - release.t) * 1000),
  }
}

function toeTravel(frames) {
  const speeds = []
  for (let i = 1; i < frames.length; i++) {
    const prev = frames[i - 1]
    const frame = frames[i]
    const dt = frame.t - prev.t
    for (const side of ['left', 'right']) {
      if (!prev[`${side}Contact`] || !frame[`${side}Contact`] || dt <= 0) continue
      const a = prev[`${side}Toe`]
      const b = frame[`${side}Toe`]
      speeds.push(Math.hypot(a.x - b.x, a.z - b.z) / dt)
    }
  }
  return { samples: speeds.length, p50Mps: round(percentile(speeds, 0.5)), p95Mps: round(percentile(speeds, 0.95)) }
}

const dcl = (await readFile(dclPath, 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line))
const dclFrames = dcl.filter(frame => frame.type === 'frame').map(frame => ({
  t: frame.t, fwd: frame.in.fwd, z: frame.pos[2], vz: frame.vel[2], avatarYaw: frame.yaw_avatar,
}))
console.log(JSON.stringify({ client: 'Bevy SDK7', scenario: dcl[0].scenario, ...summarize(dclFrames) }))

for (const path of referencePaths) {
  const { frames, ...metadata } = JSON.parse(await readFile(path, 'utf8'))
  if (metadata.scenario !== dcl[0].scenario) throw Error(`Wrong scenario in ${path}`)
  const referenceFrames = frames.map((frame, i) => {
    const prev = frames[i - 1]
    const z = frame.simulation?.z ?? frame.z
    const prevZ = prev?.simulation?.z ?? prev?.z
    return { ...frame, avatarYaw: frame.avatarYaw ?? frame.avatar_yaw, z, vz: prev ? (z - prevZ) / (frame.t - prev.t) : 0 }
  })
  const reverseAt = referenceFrames.find(frame => frame.fwd < 0)?.t
  console.log(JSON.stringify({ client: 'Ponton Unity', ...metadata, ...summarize(referenceFrames),
    ...(frames[0]?.leftContact !== undefined && {
      plantedToeSpeed: toeTravel(referenceFrames),
      plantedToeSpeedAfterReverse: toeTravel(referenceFrames.filter(frame => frame.t >= reverseAt && frame.t < reverseAt + 1.2)),
    }),
  }))
}
