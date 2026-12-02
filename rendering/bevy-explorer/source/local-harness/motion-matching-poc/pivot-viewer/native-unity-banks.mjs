import { open, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const rate = 60
const leadFrames = 15
// Both projects use JLPM22's Unity pose serialization. These independent
// windows come from the original SimulationBone tracks in each bank.
const catalogs = [
  {
    id: 'emm-native', label: 'Environment-aware', folder: 'emm-port-data',
    asset: 'EnvironmentObstaclesMMData', rig: 'Bryce',
    credit: 'UPC-ViRVIG · Environment-aware Motion Matching',
    turns: [
      { gait: 'walk', windows: [[25915, 25996], [24574, 24655]] },
      { gait: 'jog', windows: [[10350, 10440], [10230, 10320]] },
    ],
  },
  {
    id: 'ponton-native', label: 'Ponton', folder: 'ponton-port-data',
    asset: 'JLData', rig: 'Joe',
    credit: 'JLPM22 · MotionMatching · ExampleThirdPerson',
    turns: [
      { gait: 'walk', windows: [[10476, 10554], [11202, 11277]] },
      { gait: 'jog', windows: [[3813, 3894], [15744, 15834]] },
      { gait: 'run', windows: [[13782, 13872], [13923, 14013]] },
    ],
  },
]

function readSkeleton(bytes) {
  const count = bytes.readUInt32LE(0)
  let cursor = 4
  const joints = []
  for (let i = 0; i < count; i++) {
    const length = bytes[cursor++]
    if (length >= 128) throw Error('Unsupported Unity joint name')
    const name = bytes.toString('utf8', cursor, cursor + length)
    cursor += length
    const parent = bytes.readUInt32LE(cursor + 4)
    if (bytes.readUInt32LE(cursor) !== i || (i > 0 && parent >= i)) throw Error('Invalid Unity skeleton')
    joints.push({ name, parent: i > 0 ? parent : -1 })
    cursor += 24
  }
  if (cursor !== bytes.length || joints[0]?.name !== 'SimulationBone') throw Error('Missing Unity SimulationBone')
  return joints
}

async function readAt(file, start, length) {
  const buffer = Buffer.alloc(length)
  const { bytesRead } = await file.read(buffer, 0, length, start)
  if (bytesRead !== length) throw Error('Truncated Unity pose bank')
  return buffer
}

async function readHeader(file, jointCount) {
  const clipCount = (await readAt(file, 0, 4)).readUInt32LE(0)
  if (clipCount < 1 || clipCount > 1000) throw Error('Invalid Unity pose clip count')
  const rows = await readAt(file, 4, clipCount * 12 + 12)
  const clips = Array.from({ length: clipCount }, (_, index) => {
    const at = index * 12
    if (Math.round(1 / rows.readFloatLE(at + 8)) !== rate) throw Error('Expected 60 Hz Unity poses')
    return [rows.readUInt32LE(at), rows.readUInt32LE(at + 4)]
  })
  if (rows.readUInt32LE(clipCount * 12 + 4) !== jointCount) throw Error('Unity poses and skeleton differ')
  return { clips, offset: rows.length + 4, stride: (jointCount * 13 + 2) * 4 }
}

async function extractUnityTurn(file, header, joints, bind, source, [firstTurn, lastTurn], side, files, { Vector3, Quaternion }) {
  const start = firstTurn - leadFrames, end = lastTurn + leadFrames
  if (!header.clips.some(([first, last]) => start >= first && end < last)) throw Error('Unity turn overlaps a source cut')
  const count = end - start + 1
  const bytes = await readAt(file, header.offset + start * header.stride, header.stride * count)
  const data = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4)
  const stride = header.stride / 4
  const rotationsStart = joints.length * 3
  const poses = new Float32Array(count * bind.length * 7)
  const basis = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI)
  const positions = joints.map(() => new Vector3())
  const rotations = joints.map(() => new Quaternion())
  const skinPositions = bind.map(() => new Vector3())
  const skinRotations = bind.map(() => new Quaternion())
  const align = bind.map(({ align }) => new Quaternion().fromArray(align))
  const offsets = bind.map(({ offset }) => new Vector3().fromArray(offset))
  const reflected = new Quaternion()
  const root = []
  const x0 = -data[0], z0 = data[2], y0 = data[1]
  const yaw0 = -2 * Math.atan2(data[rotationsStart + 1], data[rotationsStart + 3])
  const cos = Math.cos(yaw0), sin = Math.sin(yaw0)
  let yaw = 0
  for (let i = 0; i < count; i++) {
    const at = i * stride
    const x = -data[at] - x0, z = data[at + 2] - z0
    const delta = -2 * Math.atan2(data[at + rotationsStart + 1], data[at + rotationsStart + 3]) - yaw0 - yaw
    yaw += Math.atan2(Math.sin(delta), Math.cos(delta))
    root.push([i / rate, x * cos - z * sin, data[at + 1] - y0, x * sin + z * cos, yaw])
    // Neutralize the SimulationBone before FK so that the viewer can place
    // the whole rig back on the measured track exactly once.
    positions[0].set(0, y0, 0)
    rotations[0].identity()
    for (let j = 1; j < joints.length; j++) {
      const parent = joints[j].parent
      positions[j].fromArray(data, at + j * 3).applyQuaternion(rotations[parent]).add(positions[parent])
      rotations[j].fromArray(data, at + rotationsStart + j * 4).normalize().premultiply(rotations[parent])
    }
    for (const [j, bone] of bind.entries()) {
      const t = skinPositions[j], q = skinRotations[j]
      q.copy(rotations[bone.source]).multiply(align[j])
      if (bone.parent < 0) t.copy(positions[bone.source])
      else t.copy(offsets[j]).applyQuaternion(skinRotations[bone.parent]).add(skinPositions[bone.parent])
      const at = (i * bind.length + j) * 7
      poses.set([-t.x, t.y, t.z], at)
      reflected.set(-q.x, -q.y, q.z, q.w).premultiply(basis).normalize().toArray(poses, at + 3)
    }
  }
  const key = source.id + '-' + side + '.bin'
  files.set(key, Buffer.from(poses.buffer))
  return { side, name: source.asset + ' · кадры ' + firstTurn + '–' + lastTurn, pose: '/assets/' + key, rate, root,
    start: 0, end: (count - 1) / rate, cue: leadFrames / rate, focusDuration: (lastTurn - firstTurn) / rate }
}

export async function nativeUnityBanks(local, files, math) {
  const sources = []
  for (const catalog of catalogs) {
    const { id, label, asset, rig, credit } = catalog
    const folder = join(local, catalog.folder)
    const [skeleton, bindSource] = await Promise.all([
      readFile(join(folder, asset + '.mmskeleton')), readFile(join(folder, rig.toLowerCase() + '-bind.ts'), 'utf8'),
    ])
    const joints = readSkeleton(skeleton)
    const bind = JSON.parse(bindSource.split(/\r?\n/, 1)[0].slice('export default '.length))
    if (bind.some(bone => !joints[bone.source])) throw Error('Original Unity mesh and poses use different skeletons')
    files.set(rig + '.glb', join(folder, rig + '.glb'))
    const file = await open(join(folder, asset + '.mmpose'))
    try {
      const header = await readHeader(file, joints.length)
      for (const { gait, windows } of catalog.turns) {
        const source = { id: id + '-' + gait, asset }
        const clips = []
        for (const [i, window] of windows.entries()) {
          clips.push(await extractUnityTurn(file, header, joints, bind, source, window, i ? -1 : 1, files, math))
        }
        sources.push({
          id: source.id, label: label + ' · ' + gait[0].toUpperCase() + gait.slice(1) + ' · дуга', gait,
          rootKind: 'mocap', rig: rig.toLowerCase(), model: '/assets/' + rig + '.glb', credit,
          bones: bind.map(bone => math.PropertyBinding.sanitizeNodeName(bone.name)), rate, clips,
        })
      }
    } finally {
      await file.close()
    }
  }
  return sources
}
