import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const credit = '100STYLE · Ian Mason, Sebastian Starke and Taku Komura · CC BY 4.0 · https://zenodo.org/records/8127870'
const rad = Math.PI / 180
const leadFrames = 15
const turns = [
  { id: '100style-native-walk', take: 'Neutral_FW', gait: 'walk', label: 'Walk · Neutral', windows: [[4830, 4917], [3219, 3306]] },
  { id: '100style-native-jog', take: 'Neutral_FR', gait: 'jog', label: 'Jog · Neutral', windows: [[387, 474], [2289, 2379]] },
  { id: '100style-native-run', take: 'Rushed_FR', gait: 'run', label: 'Run · Rushed', windows: [[642, 732], [1701, 1767]] },
  { id: '100style-native-run-2', take: 'Rushed_FR', gait: 'run', label: 'Run · Rushed (take used for adaptation)', windows: [[1104, 1179], [1341, 1401]] },
]

export function readBvh(text, scale = .01, rotationOrder = 'YXZ') {
  const match = /MOTION\s+Frames:\s*(\d+)\s+Frame Time:\s*([\d.]+)\s*/.exec(text)
  if (!match) throw Error('100STYLE BVH is missing its motion header')
  const bones = []
  const stack = []
  let current = null
  let channels = 0
  for (const line of text.slice(0, match.index).trim().split(/\r?\n/)) {
    const [kind, ...args] = line.trim().split(/\s+/)
    if (kind === 'ROOT' || kind === 'JOINT') {
      current = { name: args[0], parent: stack.at(-1), index: bones.length }
      bones.push(current)
    } else if (kind === 'End') current = null
    else if (kind === '{') stack.push(current)
    else if (kind === '}') stack.pop()
    else if (kind === 'OFFSET' && stack.at(-1)) stack.at(-1).offset = args.map(value => +value * scale)
    else if (kind === 'CHANNELS') {
      const bone = stack.at(-1)
      const axes = args.slice(1).join(' ')
      const expected = (bone.parent ? '' : 'Xposition Yposition Zposition ') + [...rotationOrder].map(axis => axis + 'rotation').join(' ')
      if (axes !== expected) throw Error('Unexpected BVH channels for ' + bone.name)
      bone.rotationIndex = channels + (bone.parent ? 0 : 3)
      channels += Number(args[0])
    }
  }
  const lines = text.slice(match.index + match[0].length).trim().split(/\r?\n/)
  if (Number(match[1]) !== lines.length) throw Error('Truncated 100STYLE BVH')
  const rate = Math.round(1 / Number(match[2]))
  return { bones, lines, channels, rate }
}

function packGlb(document, bin) {
  const json = Buffer.from(JSON.stringify(document))
  const aligned = (json.length + 3) & ~3
  const glb = Buffer.alloc(28 + aligned + bin.length)
  glb.writeUInt32LE(0x46546c67, 0)
  glb.writeUInt32LE(2, 4)
  glb.writeUInt32LE(glb.length, 8)
  glb.writeUInt32LE(aligned, 12)
  glb.writeUInt32LE(0x4e4f534a, 16)
  glb.fill(0x20, 20, 20 + aligned)
  json.copy(glb, 20)
  glb.writeUInt32LE(bin.length, 20 + aligned)
  glb.writeUInt32LE(0x004e4942, 24 + aligned)
  bin.copy(glb, 28 + aligned)
  return glb
}

export function drawSourceSkeleton(bones, { Vector3, Quaternion, SphereGeometry }) {
  // The BVH supplies a skeleton without a character mesh. Rigid
  // ellipsoids display the captured bone lengths, angles and positions.
  const sphere = new SphereGeometry(1, 12, 8)
  const positions = Buffer.from(sphere.attributes.position.array.buffer)
  const normals = Buffer.from(sphere.attributes.normal.array.buffer)
  const indices = Buffer.from(sphere.index.array.buffer)
  const padded = (indices.length + 3) & ~3
  const bin = Buffer.concat([positions, normals, indices], positions.length + normals.length + padded)
  const nodes = bones.map(({ name }) => ({ name, children: [] }))
  const colors = [[.28, .71, .73, 1], [.94, .64, .29, 1], [.81, .87, .84, 1]]
  const sphereAt = (parent, translation, scale, rotation, mesh) => {
    nodes[parent].children.push(nodes.length)
    nodes.push({ translation, rotation, scale, mesh })
  }
  const up = new Vector3(0, 1, 0)
  for (const { name, parent, index, offset } of bones) {
    if (!parent) continue
    const to = new Vector3(...offset)
    const length = to.length()
    if (length < .035) continue
    const mesh = name.startsWith('Left') ? 0 : name.startsWith('Right') ? 1 : 2
    const width = /Hip|Shoulder|Collar/.test(name) ? .035 : /Knee|Ankle/.test(name) ? .044 : .027
    const radius = name.startsWith('Chest') ? .082 : width
    const rotation = new Quaternion().setFromUnitVectors(up, to.clone().normalize()).toArray()
    sphereAt(parent.index, to.multiplyScalar(.5).toArray(), [radius, length * .56, radius], rotation, mesh)
    sphereAt(index, [0, 0, 0], [radius * .8, radius * .8, radius * .8], [0, 0, 0, 1], mesh)
  }
  const head = bones.find(bone => bone.name === 'Head')
  if (head) sphereAt(head.index, [0, .05, .006], [.075, .103, .077], [0, 0, 0, 1], 2)
  const document = {
    asset: { version: '2.0', generator: 'BVH skeleton preview' },
    scene: 0,
    scenes: [{ nodes: bones.map(({ index }) => index) }],
    nodes,
    buffers: [{ byteLength: bin.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positions.length, target: 34962 },
      { buffer: 0, byteOffset: positions.length, byteLength: normals.length, target: 34962 },
      { buffer: 0, byteOffset: positions.length + normals.length, byteLength: indices.length, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: sphere.attributes.position.count, type: 'VEC3', min: [-1, -1, -1], max: [1, 1, 1] },
      { bufferView: 1, componentType: 5126, count: sphere.attributes.normal.count, type: 'VEC3' },
      { bufferView: 2, componentType: 5123, count: sphere.index.count, type: 'SCALAR' },
    ],
    materials: colors.map(baseColorFactor => ({ pbrMetallicRoughness: { baseColorFactor, metallicFactor: 0, roughnessFactor: .7 } })),
    meshes: colors.map((_, material) => ({ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material }] })),
  }
  sphere.dispose()
  return packGlb(document, bin)
}

function extractTurn(source, bvh, [begin, end], side, files, { Euler, Quaternion, Vector3 }) {
  const { bones, lines, channels, rate } = bvh
  const start = begin - leadFrames, finish = end + leadFrames
  if (start < 0 || finish >= lines.length) throw Error('Invalid 100STYLE source window for ' + source.take)
  const raw = lines.slice(start, finish + 1).map(line => line.trim().split(/\s+/).map(Number))
  if (raw.some(row => row.length !== channels || !row.every(Number.isFinite))) throw Error('Invalid 100STYLE pose in ' + source.take)

  const [x0, , z0, angle] = raw[0]
  const cos = Math.cos(angle * rad), sin = Math.sin(angle * rad)
  const root = []
  const pose = new Float32Array(raw.length * bones.length * 7)
  const positions = bones.map(() => new Vector3())
  const rotations = bones.map(() => new Quaternion())
  const up = new Vector3(0, 1, 0)
  const euler = new Euler(0, 0, 0, 'YXZ')
  const yawRotation = new Quaternion()
  let yaw = 0
  for (const [frame, row] of raw.entries()) {
    const x = (row[0] - x0) / 100, z = (row[2] - z0) / 100
    const delta = (row[3] - angle) * rad - yaw
    yaw += Math.atan2(Math.sin(delta), Math.cos(delta))
    root.push([frame / rate, x * cos - z * sin, 0, x * sin + z * cos, yaw])
    yawRotation.setFromAxisAngle(up, -row[3] * rad)
    for (const { index, offset, rotationIndex, parent } of bones) {
      const position = positions[index]
      const rotation = rotations[index].setFromEuler(euler.set(
        row[rotationIndex + 1] * rad, row[rotationIndex] * rad, row[rotationIndex + 2] * rad,
      ))
      if (parent) {
        const p = parent.index
        position.fromArray(offset).applyQuaternion(rotations[p]).add(positions[p])
        rotation.premultiply(rotations[p])
      } else {
        position.set(0, row[1] / 100, 0)
        rotation.premultiply(yawRotation)
      }
      const cursor = (frame * bones.length + index) * 7
      position.toArray(pose, cursor)
      rotation.toArray(pose, cursor + 3)
    }
  }
  const key = source.id + '-' + side + '.bin'
  files.set(key, Buffer.from(pose.buffer))
  return { side, name: source.take + '.bvh · ' + begin + '–' + end, pose: '/assets/' + key, rate, root,
    start: 0, end: (finish - start) / rate, cue: leadFrames / rate, focusDuration: (end - begin) / rate }
}

export async function native100Style(local, files, math) {
  const reads = new Map()
  const sources = []
  for (const source of turns) {
    const { id, take, label, gait, windows } = source
    if (!reads.has(take)) {
      const bvh = readBvh(await readFile(join(local, '100style-prior-art-audit', take + '.bvh'), 'utf8'))
      files.set('100style-' + take + '.glb', drawSourceSkeleton(bvh.bones, math))
      reads.set(take, bvh)
    }
    const bvh = reads.get(take)
    sources.push({
      id, label: '100STYLE · ' + label + ' · BVH', gait, rootKind: 'mocap', rig: '100style-native',
      model: '/assets/100style-' + take + '.glb', bones: bvh.bones.map(bone => bone.name), rate: bvh.rate, credit,
      clips: windows.map((window, index) => extractTurn(source, bvh, window, index ? -1 : 1, files, math)),
    })
  }
  return sources
}
