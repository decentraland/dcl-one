import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {composeGaspWorldPose, createGaspClipLibrary} from '../../references/gasp-mover/clip-library.ts'
import {mixGaspLocalJoint} from '../../references/gasp-mover/blend.ts'

const [bank, ...options] = process.argv.slice(2)
const paths = options.filter(option=>!option.startsWith('--'))
const anchoredRoot = options.includes('--native-root')
assert(bank && paths.length, 'Pass the local clip bank and native trace paths')
const meta = JSON.parse(await readFile(join(bank, 'clips.json'), 'utf8'))
const library = createGaspClipLibrary(meta, await readFile(join(bank, 'clips.bin')))
const stride = meta.bones.length * 7
const blended = new Float32Array(stride)
const layer = new Float32Array(stride)
const world = new Float32Array(stride)

for (const path of paths) {
  const rows = (await readFile(path, 'utf8')).trim().split(/\r?\n/).map(JSON.parse)
  let samples = 0, missingFrames = 0, profiledBlends = 0
  const unsupported = new Map()
  const errors = new Map()
  for (const row of rows) {
    const node = row.blendStackSources?.find(x => x.role==='main')?.nodes.find(x => x.kind==='AnimNode_BlendStack')
    if (!node?.players.length) continue
    try {
      for (let depth = node.players.length - 1; depth >= 0; depth--) {
        const player = node.players[depth]
        try {
          library.sample({asset:player.asset, phase:player.phaseSec, mirror:player.mirror,
            parameters:player.blendParameters}, depth===node.players.length-1 ? blended : layer)
        } catch (error) {
          unsupported.set(player.asset, (unsupported.get(player.asset) ?? 0) + 1)
          throw error
        }
        if (depth===node.players.length-1) continue
        if (player.blendWeightCount && !player.boneBlendWeights) profiledBlends++
        for (let joint = 0; joint < meta.bones.length; joint++) {
          const alpha = player.boneBlendWeights?.[joint] ?? player.blendInWeight
          mixGaspLocalJoint(blended, layer, 7*joint, alpha)
        }
      }
    } catch (error) {
      if (!error.message.startsWith('Unsupported GASP source sample')) throw error
      missingFrames++
      continue
    }

    if (anchoredRoot) blended.set([0,0,0,0,0,0,1])
    composeGaspWorldPose(blended, meta.parents, anchoredRoot?row.joints.root:row.meshWorld, world)
    for (const [index, bone] of library.bones.entries()) {
      const joint = row.joints[bone]
      assert(joint, 'Native rig did not record ' + bone)
      const i = index * 7
      const delta = Math.hypot(joint[0] - world[i], joint[1] - world[i+1], joint[2] - world[i+2])
      const entry = errors.get(bone) ?? {bone, squared:0, max:0,tick:row.tick}
      entry.squared += delta ** 2
      if (delta > entry.max) {
        entry.max = delta
        entry.tick = row.tick
      }
      errors.set(bone, entry)
    }
    samples++
  }
  assert(samples > 0, 'No usable native pose samples')
  const summary = [...errors.values()].map(({squared, ...row}) => ({...row, rms:Math.sqrt(squared / samples)}))
  const major = new Set(['root','pelvis','spine_05','head','ball_l','ball_r','hand_l','hand_r'])
  console.log(JSON.stringify({path,anchoredRoot,samples,missingFrames,profiledBlends,unsupported:[...unsupported],
    major:summary.filter(x=>major.has(x.bone)),
    worst:summary.sort((a,b)=>b.max-a.max).slice(0,5)}))
}
