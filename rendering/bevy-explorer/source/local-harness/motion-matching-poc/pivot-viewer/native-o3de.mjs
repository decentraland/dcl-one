import { open, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const rate = 30
const wrap = radians => Math.atan2(Math.sin(radians), Math.cos(radians))

// Frame ranges of measured reversals in the EMotionFX source banks. Each
// direction carries its own captured motion. Keep a little lead and exit.
const motionsToShow = [
  { id: 'o3de-native', gait: 'run', label: 'Run · Run1', motion: 'Run1', turns: [[918, 962], [156, 192]] },
  { id: 'o3de-walk', gait: 'walk', label: 'Walk · Walk1', motion: 'Walk1', turns: [[162, 208], [274, 326]] },
  { id: 'o3de-walk-2', gait: 'walk', label: 'Walk · Walk2', motion: 'Walk2', turns: [[178, 230], [318, 370]] },
  { id: 'o3de-jog', gait: 'jog', label: 'Jog · Jog1', motion: 'Jog1', turns: [[1194, 1236], [1294, 1336]] },
  { id: 'o3de-speed-change', gait: 'mixed', label: 'Acceleration · смена темпа', motion: 'Acceleration1', turns: [[262, 306], [1330, 1382]] },
  { id: 'o3de-mixed', gait: 'mixed', label: 'Mixed Locomotion · смена темпа', motion: 'MixedLocomotion1', turns: [[1002, 1038], [1068, 1106]] },
  { id: 'o3de-roam', gait: 'mixed', label: 'Free Roaming · с торможением', motion: 'FreeRoaming1', turns: [[556, 608], [1654, 1700]] },
  { id: 'o3de-circles', gait: 'mixed', label: 'Circles · непрерывная дуга', motion: 'Circles1', turns: [[2708, 2760], [1464, 1514]], handle: 4 },
  { id: 'o3de-snake', gait: 'mixed', label: 'Snake · S-образная дуга', motion: 'Snake1', turns: [[436, 486], [628, 680]] },
]

export async function nativeO3de(local, files, { Quaternion, Vector3 }) {
  const folder = join(local, 'o3de-port-data')
  const [meta, manifest, bindSource] = await Promise.all(['meta.json', 'manifest.json', 'o3de-skin-bind.ts'].map(
    name => readFile(join(folder, name), 'utf8')))
  const { joints, clips } = JSON.parse(meta)
  const { motions } = JSON.parse(manifest)
  const bind = JSON.parse(bindSource.trim().slice('export default '.length))
  const rootJoint = joints.findIndex(joint => joint.name === 'root')
  if (rootJoint < 0 || !bind.every(bone => joints[bone.source]?.name === bone.bone)) throw Error('Rin pose bank and skin do not match')

  const toGltf = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -Math.PI / 2)
  const toNative = toGltf.clone().invert()
  const faceForward = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI)
  const align = bind.map(({ align: [x, y, z, w] }) => new Quaternion(-x, -y, z, w).normalize())
  const delta = bind.map(({ delta: [x, y, z] }) => new Vector3(x, y, -z))
  const positions = joints.map(() => new Vector3())
  const rotations = joints.map(() => new Quaternion())
  const scales = joints.map(() => new Vector3())
  const world = new Vector3(), q = new Quaternion()
  const stride = joints.length * 40
  const poseFile = await open(join(local, 'o3de-native/local-poses.f32'))
  async function extractTurn(source, firstTurn, lastTurn, side) {
    const motionIndex = motions.findIndex(motion => motion.fbx === 'Animations/' + source.motion + '.fbx')
    const take = clips[motionIndex]
    if (!take) throw Error('Missing native ' + source.motion + ' motion')
    const handle = source.handle ?? 12
    const first = firstTurn - handle, last = lastTurn + handle
    const count = last - first + 1
    const bytes = Buffer.alloc(count * stride)
    if (first < 0 || last >= take.count) throw Error('Invalid window for ' + source.motion)
    const { bytesRead } = await poseFile.read(bytes, 0, bytes.length, (take.first + first) * stride)
    if (bytesRead !== bytes.length) throw Error('Truncated window for ' + source.motion)
    const data = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4)
    const output = new Float32Array(count * bind.length * 7)
    const frames = []
    const start = rootJoint * 10
    const x0 = -data[start], y0 = data[start + 2], z0 = data[start + 1]
    const a0 = 2 * Math.atan2(data[start + 5], data[start + 6])
    const cos = Math.cos(a0), sin = Math.sin(a0)
    let yaw = 0
    for (let frame = 0; frame < count; frame++) {
      const base = frame * joints.length * 10
      const r = base + start
      const x = -data[r] - x0, y = data[r + 2] - y0, z = data[r + 1] - z0
      yaw += wrap(2 * Math.atan2(data[r + 5], data[r + 6]) - a0 - yaw)
      frames.push([frame / rate, x * cos - z * sin, y, x * sin + z * cos, yaw])
      for (const [i, joint] of joints.entries()) {
        const offset = base + i * 10
        positions[i].fromArray(data, offset)
        rotations[i].fromArray(data, offset + 3).normalize()
        scales[i].fromArray(data, offset + 7)
        if (i === rootJoint) {
          positions[i].set(0, 0, y0)
          rotations[i].identity()
        }
        if (joint.parent >= 0) {
          positions[i].multiply(scales[joint.parent]).applyQuaternion(rotations[joint.parent]).add(positions[joint.parent])
          rotations[i].premultiply(rotations[joint.parent])
          scales[i].multiply(scales[joint.parent])
        }
      }
      for (const [i, bone] of bind.entries()) {
        const offset = (frame * bind.length + i) * 7
        q.copy(toGltf).multiply(rotations[bone.source]).multiply(toNative)
        world.copy(delta[i]).applyQuaternion(q)
        world.add(positions[bone.source].clone().applyQuaternion(toGltf)).applyQuaternion(faceForward).toArray(output, offset)
        q.multiply(align[i]).premultiply(faceForward).normalize().toArray(output, offset + 3)
      }
    }
    const key = source.id + '-' + side + '.bin'
    files.set(key, Buffer.from(output.buffer))
    const duration = (count - 1) / rate
    return { side, name: source.motion + '.fbx · ' + firstTurn + '–' + lastTurn, pose: '/assets/' + key,
      rate, root: frames, start: 0, end: duration, cue: (firstTurn - first) / rate, focusDuration: (lastTurn - firstTurn) / rate }
  }
  const sources = []
  files.set('rin-body.glb', join(folder, 'Rin.glb'))
  try {
    for (const source of motionsToShow) {
      const [left, right] = source.turns
      const pair = [await extractTurn(source, ...left, 1), await extractTurn(source, ...right, -1)]
      sources.push({ id: source.id, gait: source.gait, rootKind: 'mocap', label: 'O3DE · ' + source.label, rig: 'rin', model: '/assets/rin-body.glb',
        bones: bind.map(bone => bone.name), rate, clips: pair, credit: 'O3DE · EMotionFX · ' + source.motion + '.fbx' })
    }
  } finally {
    await poseFile.close()
  }
  return sources
}
