import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const rate = 60
const wrap = angle => Math.atan2(Math.sin(angle), Math.cos(angle))
const json = async path => JSON.parse(await readFile(path, 'utf8'))
const lines = async path => (await readFile(path, 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line))

function trajectoryClip(key, name, frames, cue, focusDuration, files) {
  files.set(key, Buffer.from(Float32Array.from(frames.flatMap(frame => frame.pose)).buffer))
  const root = frames.map(({ position, yaw }, i) => [i / rate, ...position, yaw])
  const clip = {
    name, pose: '/assets/' + key, rate, root, start: 0, end: root.at(-1)[0], cue, focusDuration,
  }
  if (frames.every(frame => frame.contacts)) clip.contacts = frames.map(frame => frame.contacts)
  return clip
}

function trajectorySource({ id, label, name, model, bones, frames, cue, focusDuration, credit, gait }, files) {
  const clip = trajectoryClip(id + '.bin', name, frames, cue, focusDuration, files)
  return { id, label, rig: 'godot', model, bones, rate, credit, gait, rootKind: 'recorded',
    clips: [{ ...clip, side: Math.sign(frames.at(-1).yaw) }] }
}

function sliceTurn(rows, edge, after) {
  if (edge < 18 || rows.length < edge + after + 1) throw Error('Incomplete native reversal')
  return rows.slice(edge - 18, edge + after + 1)
}

function bakeCapture(rows, parents, { Quaternion, Vector3 }) {
  const start = rows[0], origin = new Vector3(...start.position)
  const axis = new Vector3(0, 1, 0)
  const heading = new Quaternion().setFromAxisAngle(axis, -start.yaw)
  const root = new Vector3(), relative = new Quaternion()
  const p = new Vector3(), q = new Quaternion(), inv = new Quaternion()
  let delta = 0
  return rows.map(({ position, yaw, bones, contacts }) => {
    delta += wrap(yaw - start.yaw - delta)
    root.fromArray(position).sub(origin).applyQuaternion(heading)
    relative.setFromAxisAngle(axis, -yaw)
    const pose = parents.flatMap((parent, i) => {
      const offset = i * 7
      p.fromArray(bones, offset)
      q.fromArray(bones, offset + 3).normalize()
      if (parent < 0) {
        p.sub(new Vector3(...position)).applyQuaternion(relative)
        q.premultiply(relative)
      } else {
        inv.fromArray(bones, parent * 7 + 3).normalize().invert()
        p.sub(new Vector3().fromArray(bones, parent * 7)).applyQuaternion(inv)
        q.premultiply(inv)
      }
      return [...p.toArray(), ...q.toArray()]
    })
    return { position: root.toArray(), yaw: delta, pose, contacts }
  })
}

async function itsAshn(local, files, math) {
  const folder = join(local, 'night-itsashn')
  const { joints } = await json(join(folder, 'data/itsashn.json'))
  const model = 'itsashn-native-body.glb'
  files.set(model, join(folder, 'data/ItsAshn.glb'))
  return Promise.all([['walk', 'Walk'], ['jog', 'Jog'], ['run', 'Sprint']].map(async ([gait, label]) => {
    const tape = join(folder, 'parity/turn180-full-' + gait + '-W__fps60')
    const [{ frames: rows }, { frames: input }] = await Promise.all([json(tape + '.godot.json'), json(tape + '.input.json')])
    const edge = input.findIndex(([, forward]) => forward < -.1)
    const samples = sliceTurn(rows, edge, 66)
    if (samples.some(row => row.final.length !== joints.length * 7)) throw Error('Incomplete ItsAshn rig sample')
    const frames = bakeCapture(samples.map(({ root: [x, z, yaw], y, final, contact }) => ({
      position: [-x, y, z], yaw: -yaw, bones: final, contacts: contact,
    })), joints.map(joint => joint.parent), math)
    return trajectorySource({
      id: 'itsashn-' + gait, gait, label: 'ItsAshn · ' + label + ' · запись Godot',
      name: 'W→S · ' + label + ' · native controller', model: '/assets/' + model,
      bones: joints.map(joint => joint.name), frames, cue: .3, focusDuration: .85,
      credit: 'ItsAshn · Quaternius · поза после IK и траектория контроллера Godot · один оригинальный дубль',
    }, files)
  }))
}

async function sousaCapture(local, files, math) {
  const folder = join(local, 'native-rig-agent-sousa-suite/godot/sousa-turn180-full-jog-W')
  const [rows, poses, skeleton, { rig }] = await Promise.all([
    lines(join(folder, 'native.jsonl')), lines(join(folder, 'native.jsonl.rig.jsonl')),
    json(join(local, 'sousa-skin/skeleton.json')), json(join(local, 'sousa-port-data/samples.json')),
  ])
  const jointIndices = rig.map(joint => skeleton.findIndex(bone => bone.name === joint.name))
  if (jointIndices.includes(-1)) throw Error('Unmapped Sousa capture rig')
  const edge = rows.findIndex(row => row.stick[1] < -.1)
  const samples = sliceTurn(rows, edge, 90)
  const posesByTick = new Map(poses.map(row => [row.tick, row.bones]))
  const frames = bakeCapture(samples.map(({ tick, position, visual_yaw }) => ({
    position, yaw: visual_yaw,
    bones: jointIndices.flatMap(i => posesByTick.get(tick).slice(i * 7, (i + 1) * 7)),
  })), rig.map(() => -1), math)
  const model = 'sousa-native-body.glb'
  files.set(model, join(local, 'sousa-skin/Sousa.glb'))
  return trajectorySource({
    id: 'sousa-native-input', gait: 'mixed', label: 'Sousa · полный ввод · запись Godot',
    name: 'W→S · native controller', model: '/assets/' + model,
    bones: rig.map(joint => 'Sousa_' + joint.name), frames, cue: .3, focusDuration: 1.25,
    credit: 'Sousa Godot Motion Matching · траектория контроллера и поза оригинального VRM · один оригинальный дубль',
  }, files)
}

async function sousaAuthored(local, files, { Quaternion, Vector3 }) {
  const folder = join(local, 'sousa-port-data')
  const [{ rig, clips, rootYawF32 }, samples] = await Promise.all([
    json(join(folder, 'samples.json')), readFile(join(folder, 'samples.bin')),
  ])
  const stride = 24 + 8 * rig.length
  const position = rig.map(() => new Vector3())
  const rotation = rig.map(() => new Quaternion())
  const forward = new Vector3(0, 0, 1)
  const axis = new Vector3(0, 1, 0)
  const origin = new Vector3(), relative = new Quaternion()
  function readFrame(offset, rootOffset) {
    let yaw
    for (const [i, { parent, rest }] of rig.entries()) {
      const p = i < 2 ? position[i].set(...[0, 4, 8].map(n => samples.readFloatLE(offset + i * 12 + n))) :
        position[i].fromArray(rest)
      const q = rotation[i]
      const at = offset + 24 + i * 8
      if (i === 0 && rootYawF32) q.set(0, samples.readFloatLE(at), 0, samples.readFloatLE(at + 4)).normalize()
      else q.set(...[0, 2, 4, 6].map(n => samples.readInt16LE(at + n) / 32767)).normalize()
      if (i === 0) {
        forward.set(0, 0, 1).applyQuaternion(q)
        yaw = Math.atan2(forward.x, forward.z)
        rootOffset.copy(p)
        p.set(0, 0, 0)
        q.identity()
      } else {
        p.applyQuaternion(rotation[parent]).add(position[parent])
        q.premultiply(rotation[parent])
      }
    }
    return { position: rootOffset.toArray(), yaw,
      pose: position.flatMap((p, i) => [...p.toArray(), ...rotation[i].toArray()]) }
  }
  const sourceWindows = [
    // Intervals are in the 60 Hz Godot animation export. These are moving
    // reversals; the takes called *PivotTurn1 contain mostly quarter turns.
    ['walk', 'Walk', 'Walk1', [[332, 419], [3089, 3184]]],
    ['jog', 'Jog', 'Jog1', [[2390, 2471], [2590, 2674]]],
    ['run', 'Run', 'Run1', [[1839, 1914], [311, 384]]],
  ]
  return sourceWindows.map(([gait, label, clipName, turns]) => {
    const take = clips.find(clip => clip.name === clipName)
    if (!take) throw Error('Missing Sousa authored take ' + clipName)
    const id = 'sousa-authored-' + gait
    const selected = turns.map(([first, last], i) => {
      const start = first - 12, end = last + 12
      if (end >= take.count) throw Error('Incomplete Sousa authored take ' + clipName)
      const raw = Array.from({ length: end - start + 1 }, (_, frame) => readFrame((take.first + start + frame) * stride, origin))
      const initial = raw[0]
      const initialPos = new Vector3(...initial.position)
      relative.setFromAxisAngle(axis, -initial.yaw)
      let yaw = 0
      const frames = raw.map(({ position, yaw: angle, pose }) => {
        yaw += wrap(angle - initial.yaw - yaw)
        return { position: origin.fromArray(position).sub(initialPos).applyQuaternion(relative).toArray(), yaw, pose }
      })
      if (Math.abs(frames.at(-1).yaw) < 2.6) throw Error('Incomplete Sousa turn ' + clipName)
      const side = i === 0 ? 1 : -1
      const key = id + '-' + side + '.bin'
      return { ...trajectoryClip(key, clipName + ' · ' + first + '–' + last, frames, .2, (last - first) / rate, files), side }
    })
    return {
      id, label: 'Sousa · ' + label + ' · исходный root motion', rig: 'godot', gait, rootKind: 'mocap',
      model: '/assets/sousa-native-body.glb', bones: rig.map(joint => 'Sousa_' + joint.name), rate,
      credit: 'Sousa Godot Motion Matching · Godot AnimationLibrary · траектория записана в клипе', clips: selected,
    }
  })
}

export function makeBoneMannequin(mannequin, { Color, CylinderGeometry, SphereGeometry }) {
  const bufferViews = [], accessors = [], meshes = [], nodes = [], parts = []
  let length = 0
  const accessor = (attribute, type, componentType, bounds) => {
    const bytes = Buffer.from(attribute.array.buffer, attribute.array.byteOffset, attribute.array.byteLength)
    const padding = (-bytes.length) & 3
    const bufferView = bufferViews.length
    bufferViews.push({ buffer: 0, byteOffset: length, byteLength: bytes.length })
    parts.push(bytes, Buffer.alloc(padding))
    length += bytes.length + padding
    const index = accessors.length
    accessors.push({ bufferView, componentType, count: attribute.count, type, ...bounds })
    return index
  }
  const shape = (sphere) => {
    const geometry = sphere ? new SphereGeometry(1, 16, 12) : new CylinderGeometry(1, 1, 1, 12)
    geometry.computeBoundingBox()
    const { min, max } = geometry.boundingBox
    return {
      indices: accessor(geometry.index, 'SCALAR', 5123),
      attributes: {
        POSITION: accessor(geometry.attributes.position, 'VEC3', 5126, { min: min.toArray(), max: max.toArray() }),
        NORMAL: accessor(geometry.attributes.normal, 'VEC3', 5126),
      },
    }
  }
  for (const primitive of [shape(true), shape(false)]) {
    for (let material = 0; material < 3; material++) meshes.push({ primitives: [{ ...primitive, material }] })
  }
  const sphere = (name, radius, material) => ({ name, mesh: material, scale: [radius, radius, radius] })
  nodes.push(sphere('Hips', .14, 0))
  for (const [i, [, , radius, material]] of mannequin.entries()) {
    nodes.push({
      name: 'Segment_' + i, mesh: 3 + material, scale: [radius, 1, radius],
    }, sphere('Joint_' + i, radius * 1.08, material))
  }
  const materials = [0xd5d9e0, 0x6ea2ff, 0xff9f6e].map(rgb => ({
    pbrMetallicRoughness: { baseColorFactor: [...new Color(rgb).toArray(), 1], metallicFactor: 0, roughnessFactor: .65 },
  }))
  const gltf = Buffer.from(JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: nodes.map((_, i) => i) }],
    nodes, materials, meshes, buffers: [{ byteLength: length }], bufferViews, accessors,
  }))
  const text = Buffer.alloc((gltf.length + 3) & ~3, 32)
  gltf.copy(text)
  const header = Buffer.alloc(20), binary = Buffer.alloc(8)
  header.write('glTF')
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(28 + text.length + length, 8)
  header.writeUInt32LE(text.length, 12)
  header.write('JSON', 16)
  binary.writeUInt32LE(length, 0)
  binary.write('BIN', 4)
  return { glb: Buffer.concat([header, text, binary, ...parts]), bones: nodes.map(node => node.name) }
}

function resampleOrpan(rows, start, end, { Quaternion }) {
  const frames = []
  const lerp = (a, b, t) => a + (b - a) * t
  const q = new Quaternion(), next = new Quaternion()
  let i = rows.findIndex(row => row.tick >= start)
  if (i < 1) throw Error('Missing start of OrpanAp turn')
  for (let tick = start; tick <= end; tick++) {
    while (rows[i]?.tick < tick) i++
    const a = rows[i - 1], b = rows[i]
    if (!b || b.tick - a.tick > 2) throw Error('Missing frames in OrpanAp tune')
    const t = (tick - a.tick) / (b.tick - a.tick)
    frames.push({
      position: [lerp(a.root[0], b.root[0], t), 0, lerp(a.root[1], b.root[1], t)],
      yaw: a.yawRad + wrap(b.yawRad - a.yawRad) * t,
      bones: a.joints.flatMap(([, x, y, z, ...rotation], bone) => {
        const [, bx, by, bz, ...bRotation] = b.joints[bone]
        q.fromArray(rotation).normalize().slerp(next.fromArray(bRotation).normalize(), t)
        return [lerp(x, bx, t), lerp(y, by, t), lerp(z, bz, t), ...q.toArray()]
      }),
    })
  }
  return frames
}

async function orpanCapture(local, files, math) {
  const { mannequin } = await json(join(local, 'orpan-port/meta.json'))
  const { glb, bones } = makeBoneMannequin(mannequin, math)
  const model = 'orpan-native-body.glb'
  files.set(model, glb)
  const segments = mannequin.map((_, i) => [1 + i * 2, 2 + i * 2])
  return Promise.all([['jog', 'Normal'], ['run', 'Run (Shift)']].map(async ([gait, label]) => {
    const folder = join(local, 'native-rig-agent-orpan-suite/orpan-turn180-full-' + gait + '-W')
    const [{ rows }, { replay }] = await Promise.all([
      json(join(folder, 'native-rig.json')), json(join(folder, 'actual-input.json')),
    ])
    const input = replay.find(row => row.z > .1)
    if (!input) throw Error('Missing OrpanAp turn input')
    const edge = input.end - input.steps + 1
    const samples = resampleOrpan(rows, edge - 18, edge + 78, math)
    const frames = bakeCapture(samples, bones.map(() => -1), math)
    return { ...trajectorySource({
      id: 'orpan-native-' + gait, gait, label: 'OrpanAp · ' + label + ' · запись демо',
      name: 'W→S · ' + label + ' · native controller', model: '/assets/' + model,
      bones, frames, cue: .3, focusDuration: 1.15,
      credit: 'OrpanAp Motion Matching Playground · оригинальный браузерный контроллер и манекен · один оригинальный дубль',
    }, files), segments }
  }))
}

export async function nativeGodot(local, files, math) {
  const [itsAshnSources, sousa, authored, orpan] = await Promise.all([
    itsAshn(local, files, math), sousaCapture(local, files, math), sousaAuthored(local, files, math), orpanCapture(local, files, math),
  ])
  return [...itsAshnSources, sousa, ...authored, ...orpan]
}
