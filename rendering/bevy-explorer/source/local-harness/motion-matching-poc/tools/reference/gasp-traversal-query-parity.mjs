import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {createRecordedWorldBones, poseRelativeTo} from '../../references/gasp-mover/pose-query.ts'
import {createGaspTraversalQuery} from '../../references/gasp-mover/traversal-query.ts'
import {createGaspTraversalChooser} from '../../references/gasp-mover/traversal-chooser.ts'
import {gaspSearch} from '../../references/gasp-search.ts'
import {compileGaspTraversalChooser} from './gasp-mover-pose-chooser.mjs'

const [indexDir, ...args] = process.argv.slice(2)
const cases=args.filter(arg=>!arg.startsWith('--'))
const authored=args.find(arg=>arg.startsWith('--authored='))?.slice(11)
assert(indexDir && cases.length && cases.length % 2 === 0,
  'Pass the traversal index directory and pairs of decoded queries and native stock Mover frame traces')
const stockMover = '/Game/Blueprints/SandboxCharacter_Mover.SandboxCharacter_Mover_C'
const traverseDatabase = 'CHT_TraversalMontages_Mover.CHT_TraversalMontages_Mover:PSD_Traversal'
const [index, bytes] = await Promise.all([
  readFile(join(indexDir, 'PSD_Traversal.json'), 'utf8').then(JSON.parse),
  readFile(join(indexDir, 'PSD_Traversal.f32')),
])
assert(index.database.endsWith(traverseDatabase) && index.cardinality === 18, 'Expected the authored Mover traversal bank')
const captureQuery = createGaspTraversalQuery(index.cardinality,index.channels)
const data=new Float32Array(bytes.buffer,bytes.byteOffset,bytes.byteLength/4)
const matcher=gaspSearch(index,data)
const chooserMeta=authored&&await compileGaspTraversalChooser(authored,index)
const chooser=chooserMeta&&createGaspTraversalChooser(chooserMeta,index,data)
const filterTypes=new Map(chooserMeta?.tables.flatMap(table=>table.filters.map(filter=>[filter.key,filter.type]))??[])
const readRows = async path => (await readFile(path, 'utf8')).trim().split(/\r?\n/).map(JSON.parse)

for (let i = 0; i < cases.length; i += 2) {
  const [queries, frames] = await Promise.all([readRows(cases[i]), readRows(cases[i + 1])])
  const header = frames[0]
  assert.equal(header.pawn, stockMover, 'Expected the original Mover pawn')
  assert.equal(header.movement, 'Mover')
  const queryRows = queries.filter(row => row.query?.length === index.cardinality)
  assert.equal(queryRows.length, 1, 'Expected one native traversal query and one positive capture')
  const [native] = queryRows
  const start = frames.find(row => row.type === 'frame' && row.activeMontage)
  const frontWarp = start?.warpTargets?.FrontLedge
  assert(Array.isArray(frontWarp) && frontWarp.length === 7, 'Expected native FrontLedge warp telemetry')

  const histories = Object.fromEntries(native.histories.map(history => [history.role, history]))
  const footBones = {foot_l: 71, foot_r: 78}
  assert(Object.values(footBones).every(bone => histories.None.boneMap.some(([index]) => index === bone)),
    'Missing stock mannequin foot history')
  const historyBone = createRecordedWorldBones(histories, {None: footBones})
  const meshRotation = poseRelativeTo(start.meshWorld, start.actor).slice(3)
  // PoseSearch consumes the unlifted surface; the later warp target lifts it by half a centimetre.
  const front = [frontWarp[0],frontWarp[1],frontWarp[2]-.5,...frontWarp.slice(3)]
  let canReadHistory=true
  const resolveQuery=captureQuery({worldBone:(...args)=>{
    assert(canReadHistory,'A raycast reply should not reread mutable pose history')
    return historyBone(...args)
  }})
  canReadHistory=false
  const vector=resolveQuery(front,meshRotation)

  const valid = native.candidates.filter(([,flags]) => flags & 7)
  const selected = valid.filter(([,flags]) => flags & 4)
  assert.equal(selected.length, 1, 'Expected one native current pose')
  const [[stockPose, , stockCost]] = selected
  const eligible = new Set(valid.map(([pose]) => pose))
  const result = matcher.search(vector, pose => eligible.has(pose))
  const chosen = matcher.source(result.pose)
  const queryMaxError = Math.max(...vector.map((value, i) => Math.abs(value - native.query[i])))
  const costMaxError = Math.max(...valid.map(([pose, , cost]) => Math.abs(matcher.score(vector, pose) - cost)))
  const phaseErrorSeconds = Math.abs(chosen.time + start.dt * start.activeMontage.playRate - start.activeMontage.phaseSec)
  const eligibleMontages = [...new Set(valid.map(([pose]) => matcher.source(pose).path))]
  assert(queryMaxError <= .005, 'Reconstructed features diverge from native history and ledge')
  assert(costMaxError <= .00001, 'Reconstructed search costs diverge')
  assert.equal(result.pose, stockPose, 'Search with the measured native eligibility chose a different pose')
  assert(Math.abs(result.cost - stockCost) <= .00001)
  assert.equal(chosen.path, start.activeMontage.asset)
  assert(phaseErrorSeconds <= .00001, 'Native montage clock did not start at the selected pose')
  let action
  if(chooser){
    const context=Object.fromEntries(queries.filter(row=>row.type==='chooserValue'&&filterTypes.has(row.key)&&
      Math.abs(row.time-native.time)<.00001).map(row=>{
      const buffer=Buffer.from(row.bytes)
      const type=filterTypes.get(row.key)
      const value=type==='range'?buffer.readDoubleLE():type==='boolean'?Boolean(buffer.readUInt8()):buffer.readUInt8()
      return [row.key,value]
    }))
    const result=chooser.choose(context,vector)
    assert.equal(result?.pose,stockPose,'Authored geometry and movement filters selected a different pose')
    assert.deepEqual(new Set(result.eligibleMontages),new Set(eligibleMontages),'Authored filters admitted a different montage group')
    assert.equal(chooser.choose({...context,HasFrontLedge:false},vector),undefined,'Flat approach should not traverse')
    action=result.action
  }
  console.log(JSON.stringify({scenario: header.tape.name, montage: chosen.path, phase: chosen.time,
    queryMaxError, costMaxError, phaseErrorSeconds, cost: result.cost, eligiblePoses: eligible.size, eligibleMontages,action}))
}
