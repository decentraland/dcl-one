import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const [capture, nativeRoot] = process.argv.slice(2)
if (!nativeRoot) throw Error('Pass the Explorer capture and local native reference directories')
for (const mode of ['classic','learned']) {
  const {frames:native} = JSON.parse(await readFile(join(nativeRoot, 'holden-'+mode, 'trace.json'), 'utf8'))
  const explorer = (await readFile(join(capture, mode+'-reversal.jsonl'), 'utf8')).trim().split('\n')
    .map(JSON.parse).filter(row=>row.type==='frame')
  const input = explorer.find(row=>row.in.fwd<0)
  const edge = native.findIndex(row=>row.fwd<0)
  const nativeZero = native.find((row,i)=>i>edge && row.simulation.z<native[i-1].simulation.z)
  const explorerZero = explorer.find(row=>row.t>=input.t && row.vel[2]<0)
  const n0 = native[0].simulation
  const e0 = explorer[0].pos
  const errors = explorer.flatMap(row=>{
    const i = Math.round(row.t*60)
    if (!native[i]) return []
    // Native capture serializes both axes negated. SDK camera maps the source's right to +X.
    const n = native[i].simulation
    return [{t:row.t,error:Math.hypot(row.pos[0]-e0[0]+n.x-n0.x,row.pos[2]-e0[2]-n.z+n0.z)}]
  })
  const result = {
    mode, ticks: errors.length, nativeReverseMs:Math.round((nativeZero.t-native[edge].t)*1000),
    explorerReverseMs:Math.round((explorerZero.t-input.t)*1000),
    atReversalErrorCm:Math.round(errors.find(row=>row.t>=input.t).error*1000)/10,
    maxTravelErrorCm:Math.round(Math.max(...errors.map(row=>row.error))*1000)/10,
  }
  console.log(JSON.stringify(result))
  assert(Math.abs(result.explorerReverseMs-result.nativeReverseMs)<35)
  assert(result.atReversalErrorCm<2)
  // Includes SDK frame transport and capsule integration through release.
  assert(result.maxTravelErrorCm<16)
}
