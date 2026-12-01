import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

export async function readVoxellData(root) {
  const assets = resolve(root, '.local/voxell-upstream/assets')
  const [json, glb] = await Promise.all([
    readFile(resolve(assets, 'motion_data/motion_data.json'), 'utf8'),
    readFile(resolve(assets, 'glb/model_skeleton_mixamo.glb')),
  ])
  const database = JSON.parse(json)
  const model = JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12)))
  const hips = model.nodes.find(node => node.name === database.joints[0].name)
  // apply_root_transform in Voxell writes only hips Y. XZ stay at the model bind offset.
  database.hipBindXZ = [hips.translation[0] * .01, hips.translation[2] * .01]
  return database
}
