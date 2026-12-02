import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeBoneMannequin } from './native-godot.mjs'

const rate = 30
const trials = [
  { gait: 'walk', label: 'Walk', file: 'Male1_B15_WalkTurnAround.bvh', window: [127, 144, 208, 221] },
  { gait: 'run', label: 'Run', file: 'Male1_C17_RunTurnAround.bvh', window: [16, 32, 82, 91] },
]
const wrap = radians => Math.atan2(Math.sin(radians), Math.cos(radians))

async function bvhLoader(local) {
  const resource = 'examples/jsm/loaders/BVHLoader.js'
  try {
    return (await import('three/addons/loaders/BVHLoader.js')).BVHLoader
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
    return (await import(pathToFileURL(join(local, 'pivot-viewer-deps/node_modules/three', resource)))).BVHLoader
  }
}

function measuredClip({ skeleton, clip }, [first, cue, focusEnd, last], edges, { Quaternion, Vector3 }) {
  const bones = skeleton.bones
  const tracks = new Map(clip.tracks.map(track => [track.name, track.values]))
  const parents = bones.map(bone => bones.indexOf(bone.parent))
  const positions = bones.map(() => new Vector3())
  const rotations = bones.map(() => new Quaternion())
  const channels = bones.map(({ name }) => [tracks.get(name + '.position'), tracks.get(name + '.quaternion')])
  const left = bones.findIndex(bone => bone.name === 'LeftUpLeg')
  const right = bones.findIndex(bone => bone.name === 'RightUpLeg')
  const toes = bones.flatMap((bone, i) => bone.name.endsWith('ToeBase') ? [i] : [])
  if (left < 0 || right < 0 || toes.length !== 2 || last >= clip.tracks[0].times.length ||
    Math.abs(clip.tracks[0].times[1] - 1 / rate) > .00001) throw Error('Unexpected ACCAD skeleton or motion timebase')

  const samples = []
  let heading = 0
  for (let frame = first; frame <= last; frame++) {
    for (const [i, parent] of parents.entries()) {
      const [translation, rotation] = channels[i]
      const p = positions[i], q = rotations[i]
      if (translation) {
        p.fromArray(translation, frame * 3)
        q.fromArray(rotation, frame * 4).normalize()
      } else {
        p.copy(bones[i].position)
        q.identity()
      }
      // BVHLoader adds the BVH root rest offset to its absolute position key.
      if (i === 0) p.sub(bones[0].position)
      p.multiplyScalar(.01)
      if (parent >= 0) {
        p.applyQuaternion(rotations[parent]).add(positions[parent])
        q.premultiply(rotations[parent])
      }
    }
    // ACCAD's hips use a nonstandard bind axis. Use the captured left/right
    // hip line for facing, oriented to the actual forward entry direction.
    const side = positions[left].clone().sub(positions[right])
    const angle = Math.atan2(-side.z, side.x)
    heading += wrap(angle - heading)
    samples.push({ heading, points: positions.map(p => p.clone()) })
  }

  const start = samples[0], up = new Vector3(0, 1, 0)
  const initialHeading = start.heading
  const ground = Math.min(...samples.flatMap(({ points }) => toes.map(i => points[i].y)))
  const q = new Quaternion()
  const vectors = [new Vector3(), new Vector3()]
  const root = [], poses = new Float32Array(samples.length * (1 + edges.length * 2) * 7)
  for (const [i, { heading, points }] of samples.entries()) {
    const relative = points[0].clone().sub(start.points[0]).applyAxisAngle(up, -initialHeading)
    root.push([i / rate, relative.x, 0, relative.z, heading - initialHeading])
    let offset = i * (1 + edges.length * 2) * 7
    const localPoint = (index, out) => {
      out.copy(points[index])
      out.x -= points[0].x
      out.y -= ground
      out.z -= points[0].z
      return out.applyAxisAngle(up, -heading)
    }
    const write = (p, r) => {
      p.toArray(poses, offset)
      r.toArray(poses, offset + 3)
      offset += 7
    }
    write(localPoint(0, vectors[0]), q.identity())
    for (const [parent, child] of edges) {
      const a = localPoint(parent, vectors[0]), b = localPoint(child, vectors[1])
      q.setFromUnitVectors(up, a.sub(b).negate().normalize())
      localPoint(parent, a).add(b).multiplyScalar(.5)
      write(a, q)
      write(b, q.identity())
    }
  }
  const end = root.at(-1)[0], side = Math.sign(root.at(-1)[4])
  if (Math.abs(root.at(-1)[4]) < 2.65 || root[cue - first][3] < .1) throw Error('Invalid ACCAD moving reversal')
  return { root, poses, side, end, cue: (cue - first) / rate, focusDuration: (focusEnd - cue) / rate }
}

export async function nativeAccad(local, files, math) {
  const folder = join(local, 'accad-native')
  const captures = await Promise.all(trials.map(({ file }) => readFile(join(folder, file), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
  })))
  if (!captures.some(Boolean)) return []
  const BVHLoader = await bvhLoader(local)
  const loader = new BVHLoader()
  return trials.flatMap(({ gait, label, file, window }, index) => {
    if (!captures[index]) return []
    const capture = loader.parse(captures[index])
    const joints = capture.skeleton.bones
    const edges = joints.slice(1).map((bone, i) => {
      const parent = joints.indexOf(bone.parent)
      const material = /Left/.test(bone.name) ? 1 : /Right/.test(bone.name) ? 2 : 0
      const radius = Math.max(.018, Math.min(.065, bone.position.length() * .002))
      return [parent, i + 1, radius, material]
    })
    const { glb, bones } = makeBoneMannequin(edges, math)
    const { poses, ...motion } = measuredClip(capture, window, edges, math)
    const id = 'accad-native-' + gait
    files.set(id + '.glb', glb)
    files.set(id + '.bin', Buffer.from(poses.buffer))
    return [{
      id, label: 'ACCAD · ' + label + ' · оригинальный BVH', model: '/assets/' + id + '.glb',
      bones, rate, gait, rig: 'accad', rootKind: 'mocap',
      segments: edges.map((_, i) => [1 + i * 2, 2 + i * 2]),
      clips: [{ ...motion, name: file, pose: '/assets/' + id + '.bin', start: 0 }],
      credit: 'ACCAD / The Ohio State University · CC BY 3.0 · исходная скелетная запись',
    }]
  })
}
