import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readBvh, drawSourceSkeleton } from './native-100style.mjs'

export async function nativeCmu(local, files, math) {
  const scale = .0254 / .45
  const path = join(local, 'mm-cmu-source/69_12.bvh')
  const { bones, lines, rate } = readBvh(await readFile(path, 'utf8'), scale, 'ZYX')
  const first = 1 + Math.round(3.5 * rate), end = 1 + Math.round((5 + 2 / 30) * rate)
  const rows = lines.slice(first, end + 1).map(line => line.trim().split(/\s+/).map(Number))
  const { Quaternion, Vector3, Euler } = math
  const P = bones.map(() => new Vector3()), Q = bones.map(() => new Quaternion())
  const offsets = bones.map(bone => new Vector3(...bone.offset))
  const euler = new Euler(0, 0, 0, 'ZYX'), up = new Vector3(0, 1, 0), inverseYaw = new Quaternion()
  const buffer = new Float32Array(rows.length * bones.length * 7), root = []
  const left = bones.findIndex(bone => bone.name === 'LeftUpLeg'), right = bones.findIndex(bone => bone.name === 'RightUpLeg')
  const feet = bones.filter(bone => /Foot$|ToeBase$/.test(bone.name)).map(bone => bone.index)
  const approach = new Vector3(rows[12][0] - rows[0][0], 0, rows[12][2] - rows[0][2])
  let sign, yaw = 0, floor = Infinity
  for (const [frame, row] of rows.entries()) {
    for (const { index, rotationIndex, parent } of bones) {
      const [z,y,x] = row.slice(rotationIndex, rotationIndex + 3).map(degrees => degrees * Math.PI / 180)
      Q[index].setFromEuler(euler.set(x, y, z))
      if (parent) {
        P[index].copy(offsets[index]).applyQuaternion(Q[parent.index]).add(P[parent.index])
        Q[index].premultiply(Q[parent.index])
      } else {
        P[index].set(0, row[1] * scale, 0)
      }
    }
    const lateral = new Vector3().subVectors(P[left], P[right])
    sign ??= (-lateral.z * approach.x + lateral.x * approach.z) >= 0 ? 1 : -1
    const degrees = Math.atan2(-lateral.z * sign, lateral.x * sign) - yaw
    yaw += Math.atan2(Math.sin(degrees), Math.cos(degrees))
    root.push([frame / rate, row[0] * scale, 0, row[2] * scale, yaw])
    inverseYaw.setFromAxisAngle(up, -yaw)
    for (const i of feet) floor = Math.min(floor, P[i].y)
    for (const { index } of bones) {
      const cursor = (frame * bones.length + index) * 7
      P[index].applyQuaternion(inverseYaw).toArray(buffer, cursor)
      Q[index].premultiply(inverseYaw).toArray(buffer, cursor + 3)
    }
  }
  for (let cursor = 1; cursor < buffer.length; cursor += 7) buffer[cursor] -= floor
  const angle = root.at(-1)[4] - root[0][4]
  if (Math.abs(angle) < 2.6 || Math.abs(angle) > 3.7) throw Error('Expected CMU 69_12 walking reversal')
  files.set('cmu-body.glb', drawSourceSkeleton(bones, math))
  files.set('cmu-69-12.bin', Buffer.from(buffer.buffer))
  return { id: 'cmu-walk-native', label: 'CMU 69_12 · Walk · оригинал', gait: 'walk', rootKind: 'mocap', rig: 'cmu',
    model: '/assets/cmu-body.glb', bones: bones.map(bone => bone.name), rate,
    credit: 'CMU Graphics Lab Motion Capture Database · BVH conversion by Bruce Hahne',
    clips: [{side:Math.sign(angle), name:'69_12.bvh · 3,50–5,07 с', pose:'/assets/cmu-69-12.bin',
      rate, root, start:0, end:root.at(-1)[0], cue:.1, focusDuration:1.35}] }
}
