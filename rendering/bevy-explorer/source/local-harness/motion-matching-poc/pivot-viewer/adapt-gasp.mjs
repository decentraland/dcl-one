// Bake the native glTF-space GASP performance onto the dressed DCL skeleton.
import { readFile } from 'node:fs/promises'

async function skeleton(file, math) {
  const raw = await readFile(file)
  const doc = JSON.parse(raw.subarray(20, 20 + raw.readUInt32LE(12)))
  const nodes = doc.nodes.map(node => {
    const bone = new math.Object3D()
    bone.name = node.name ?? ''
    if (node.translation) bone.position.fromArray(node.translation)
    if (node.rotation) bone.quaternion.fromArray(node.rotation)
    if (node.scale) bone.scale.fromArray(node.scale)
    return bone
  })
  doc.nodes.forEach((node, i) => node.children?.forEach(child => nodes[i].add(nodes[child])))
  const root = new math.Group()
  doc.scenes[doc.scene ?? 0].nodes.forEach(i => root.add(nodes[i]))
  root.updateMatrixWorld(true)
  return root
}

export async function adaptGasp(files, sources, math) {
  const native = sources.find(source => source.id === 'gasp-full')
  const nativeSources = sources.filter(source => source.rig === 'gasp')
  const nativeClips = new Map(nativeSources.flatMap(source => source.clips.map(clip => [clip.pose, clip])))
  const [ue, dcl] = await Promise.all(['gasp-body.glb', 'dcl-body.glb'].map(key => skeleton(files.get(key), math)))
  const names = { Hips: 'pelvis', Spine: 'spine_01', Spine1: 'spine_03', Spine2: 'spine_05', Neck: 'neck_01', Head: 'head' }
  const children = {}
  for (const [prefix, suffix] of [['Left', 'l'], ['Right', 'r']]) {
    for (const [part, source] of Object.entries({ Shoulder: 'clavicle', Arm: 'upperarm', ForeArm: 'lowerarm', Hand: 'hand',
      UpLeg: 'thigh', Leg: 'calf', Foot: 'foot', ToeBase: 'ball' })) names[prefix + part] = source + '_' + suffix
    for (const [part, next] of Object.entries({ Shoulder: 'Arm', Arm: 'ForeArm', ForeArm: 'Hand', Hand: 'HandMiddle1',
      UpLeg: 'Leg', Leg: 'Foot', Foot: 'ToeBase' })) children[prefix + part] = prefix + next
    for (const digit of ['Index', 'Middle', 'Ring', 'Pinky', 'Thumb']) {
      for (let i = 1; i <= 3; i++) {
        const key = prefix + 'Hand' + digit + i
        names[key] = digit.toLowerCase() + '_0' + i + '_' + suffix
        if (i < 3) children[key] = prefix + 'Hand' + digit + (i + 1)
      }
    }
  }
  const pos = bone => bone.getWorldPosition(new math.Vector3())
  const rot = bone => bone.getWorldQuaternion(new math.Quaternion())
  const leg = (rig, labels) => {
    const [a, b, c] = labels.map(label => pos(rig.getObjectByName(label)))
    return a.distanceTo(b) + b.distanceTo(c)
  }
  const ratio = leg(dcl, ['Avatar_LeftUpLeg','Avatar_LeftLeg','Avatar_LeftFoot']) / leg(ue, ['thigh_l','calf_l','foot_l'])
  const bindings = []
  dcl.traverse(target => {
    const part = target.name.replace(/^Avatar_/, '')
    const name = names[part]
    if (!name) return
    const source = ue.getObjectByName(name)
    const rest = rot(target)
    const next = children[part]
    if (next) {
      const targetAxis = pos(dcl.getObjectByName('Avatar_' + next)).sub(pos(target)).normalize()
      const sourceAxis = pos(ue.getObjectByName(names[next])).sub(pos(source)).normalize()
      rest.premultiply(new math.Quaternion().setFromUnitVectors(targetAxis, sourceAxis))
    }
    bindings.push({ target, source, alignment: rot(source).invert().multiply(rest) })
  })
  if (bindings.length !== Object.keys(names).length) throw Error('Incomplete DCL humanoid bind')
  const hips = dcl.getObjectByName('Avatar_Hips'), pelvis = ue.getObjectByName('pelvis')
  const hipRest = pos(hips), pelvisRest = pos(pelvis)
  const toes = ['Left', 'Right'].map((side, i) => {
    const target = dcl.getObjectByName('Avatar_' + side + 'ToeBase')
    const source = ue.getObjectByName(i ? 'ball_r' : 'ball_l')
    return { source, target, targetY: pos(target).y, sourceY: pos(source).y }
  })
  const hipIndex = bindings.findIndex(binding => binding.target === hips)
  const rawBones = native.bones.map((name,i) => i ? ue.getObjectByName(name) : undefined)
  const q = new math.Quaternion(), parent = new math.Quaternion(), p = new math.Vector3()
  for (const [url, clip] of nativeClips) {
    const key = url.slice('/assets/'.length)
    const raw = files.get(key)
    const data = new Float32Array(raw.buffer, raw.byteOffset, raw.length / 4)
    const stride = rawBones.length * 7
    const output = new Float32Array(data.length / stride * bindings.length * 7)
    const anchors = [null, null]
    const up = new math.Vector3(0, 1, 0)
    for (let frame = 0; frame < data.length / stride; frame++) {
      rawBones.forEach((bone, i) => {
        if (!bone) return
        const n = frame * stride + i * 7
        bone.position.set(data[n], data[n+2], data[n+1]).multiplyScalar(.01)
        bone.quaternion.set(-data[n+3], -data[n+5], -data[n+4], data[n+6]).normalize()
      })
      ue.updateMatrixWorld(true)
      pelvis.getWorldPosition(p).sub(pelvisRest).multiplyScalar(ratio).add(hipRest)
      hips.position.copy(hips.parent.worldToLocal(p))
      bindings.forEach(({ target, source, alignment }, index) => {
        source.getWorldQuaternion(q).multiply(alignment)
        target.parent.getWorldQuaternion(parent).invert()
        target.quaternion.copy(parent.multiply(q)).normalize()
        const out = (frame * bindings.length + index) * 7
        target.position.toArray(output, out)
        target.quaternion.toArray(output, out+3)
      })
      // Preserve source toe clearance relative to each rig's standing sole.
      const desired = Math.min(...toes.map(toe => toe.targetY + (pos(toe.source).y - toe.sourceY) * ratio))
      const current = Math.min(...toes.map(toe => pos(toe.target).y))
      // Follow the source toe's travel through support, including its natural toe roll.
      // Keep the offset at touchdown so the DCL rig retains its own stance width.
      const yaw = clip.root[frame][4]
      const correction = new math.Vector3()
      let totalWeight = 0
      toes.forEach((toe, i) => {
        const contact = clip.contacts[frame][i]
        if (contact <= .2) { anchors[i] = null; return }
        const error = pos(toe.target).sub(pos(toe.source)).applyAxisAngle(up, yaw)
        error.y = 0
        anchors[i] ??= error.clone()
        const weight = math.MathUtils.smoothstep(contact, .2, .75)
        correction.addScaledVector(anchors[i].clone().sub(error), weight)
        totalWeight += weight
      })
      correction.divideScalar(Math.max(1, totalWeight)).clampLength(0, .08).applyAxisAngle(up, -yaw)
      hips.getWorldPosition(p).add(correction).y += desired - current
      hips.position.copy(hips.parent.worldToLocal(p))
      hips.position.toArray(output, (frame * bindings.length + hipIndex) * 7)
    }
    files.set('dcl-' + key, Buffer.from(output.buffer))
  }
  return nativeSources.map(source => ({
    ...source, rig: 'gasp-dcl', model: '/assets/dcl-body.glb', bones: bindings.map(b => b.target.name),
    id: 'dcl-'+source.id, label: source.label.replace('GASP', 'GASP → DCL'),
    clips: source.clips.map(clip => ({ ...clip, pose: clip.pose.replace('/assets/', '/assets/dcl-') })),
  }))
}
