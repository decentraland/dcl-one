import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const rate = 60
const leadFrames = 15
const scenarios = [
  { id: 'kinema-native', label: 'паритетный прогон', take: 'matrix-4-1', windows: [[157, 207], [87, 121]] },
  { id: 'kinema-native-freestyle', label: 'фристайл', take: 'freestyle-seed-3', windows: [[539, 565], [405, 481]] },
]
const wrap = radians => Math.atan2(Math.sin(radians), Math.cos(radians))
const readLines = async path => (await readFile(path, 'utf8')).trim().split(/\r?\n/)

function bakeCapture(source, roots, frames, bind, [firstTurn, lastTurn], side, files, { Quaternion, Vector3 }) {
  const first = firstTurn - leadFrames, last = lastTurn + leadFrames
  if (first < 1 || last >= frames.length) throw Error('Incomplete native Kinema reversal')
  const count = last - first + 1
  const root = []
  const pose = new Float32Array(count * bind.length * 7)
  const p = new Vector3(), q = new Quaternion()
  const origin = roots[first].position
  const yaw = frame => -2 * Math.atan2(frame.rotation.y, frame.rotation.w)
  const firstYaw = yaw(roots[first])
  const up = new Vector3(0, 1, 0)
  const alignInitial = new Quaternion().setFromAxisAngle(up, -firstYaw)
  const alignFrame = new Quaternion()
  const trajectory = new Vector3()
  let relativeYaw = 0
  for (let i = 0; i < count; i++) {
    const row = frames[first + i]
    const frame = roots[first + i]
    if (row.tick !== frame.tick || Math.abs(row.dt - 1 / rate) > 1e-6) throw Error('Misaligned native Kinema pose')
    const angle = yaw(frame)
    relativeYaw += wrap(angle - firstYaw - relativeYaw)
    const { x, y, z } = frame.position
    trajectory.set(origin.x - x, y - origin.y, z - origin.z).applyQuaternion(alignInitial)
    root.push([i / rate, ...trajectory.toArray(), relativeYaw])
    alignFrame.setFromAxisAngle(up, -angle)
    for (const [j, bone] of bind.entries()) {
      const t = row.positions[bone.index], r = row.rotations[bone.index]
      q.set(r.x, -r.y, -r.z, r.w).normalize()
      p.copy(bone.offset).applyQuaternion(q)
      p.x += x - t.x
      p.y += t.y - y + origin.y
      p.z += t.z - z
      const at = (i * bind.length + j) * 7
      p.applyQuaternion(alignFrame).toArray(pose, at)
      q.multiply(bone.align).premultiply(alignFrame).normalize().toArray(pose, at + 3)
    }
  }
  const key = source.id + '-' + side + '.bin'
  files.set(key, Buffer.from(pose.buffer))
  return { side, name: source.take + ' · кадры ' + firstTurn + '–' + lastTurn, pose: '/assets/' + key, rate, root,
    start: 0, end: (count - 1) / rate, cue: leadFrames / rate, focusDuration: (lastTurn - firstTurn) / rate }
}

export async function nativeKinema(local, files, math) {
  const ground = join(local, 'ground-parity')
  const build = join(ground, 'kinema-build')
  const bindLine = (await readLines(join(build, 'kinema-bind.ts'))).find(line => line.startsWith('export const original = '))
  const links = JSON.parse(bindLine.slice('export const original = '.length))
  const model = 'Kinema-native.glb'
  files.set(model, join(build, 'Kinema.glb'))
  const sources = []
  for (const source of scenarios) {
    const folder = join(ground, 'kinema-visual-oracle', source.take)
    const [[header, ...poses], rootLines] = await Promise.all(['poses.jsonl', 'unity.jsonl'].map(name => readLines(join(folder, name))))
    const names = header.split('\t')
    const bind = links.map(bone => ({
      index: names.indexOf(bone.name),
      name: math.PropertyBinding.sanitizeNodeName(bone.name),
      offset: new math.Vector3().fromArray(bone.offset),
      align: new math.Quaternion().fromArray(bone.align),
    }))
    if (bind.some(bone => bone.index < 0) || poses.length !== rootLines.length) throw Error('Kinema recording has an incomplete skeleton')
    const roots = rootLines.map(JSON.parse), frames = poses.map(JSON.parse)
    const clips = source.windows.map((window, i) => bakeCapture(source, roots, frames, bind, window, i ? -1 : 1, files, math))
    sources.push({
      id: source.id, label: 'Kinema · ' + source.label + ' · запись Unity',
      rig: 'kinema', gait: 'mixed', rootKind: 'recorded', model: '/assets/' + model,
      credit: 'Nekuzaky · Kinema Motion Matching · Locomotion Demo',
      bones: bind.map(bone => bone.name), rate, clips,
    })
  }
  return sources
}
