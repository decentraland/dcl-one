import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'

const paths = process.argv.slice(2)
assert(paths.length, 'Pass one or more positioned stock Mover NDJSON traces')

function changes(rows, value) {
  const result = []
  for (const row of rows) {
    const key = value(row)
    if (!result.length || result[result.length-1].value !== key)
      result.push({tick:row.tick,time:row.time,value:key})
  }
  return result
}

for (const path of paths) {
  const data = (await readFile(path,'utf8')).trim()
  assert(data, 'Empty traversal trace: '+path)
  const [header,...body] = data.split(/\r?\n/).map(line=>JSON.parse(line))
  const complete = body.pop()
  assert.equal(header.movement,'Mover','Traversal evidence requires the stock Mover')
  assert(header.tape?.spawn && header.startActor,'Missing explicit capsule spawn')
  assert.equal(complete.type,'complete')
  assert.equal(complete.frames,body.length)
  assert(body.every((row,i)=>row.type==='frame' && row.tick===i && row.actor?.length===7),'Discontinuous trace')
  const pressFrames = body.filter((row,i)=>row.input.jump && !body[i-1]?.input.jump)
  assert(pressFrames.length,'Expected an explicit stock traverse input')
  const first = body[0], last = body[body.length-1]
  const mountFrames = body.filter(row=>row.activeMontage)
  let apex = first
  for (const row of body) if(row.actor[2]>apex.actor[2])apex=row
  console.log(JSON.stringify({
    scenario:header.tape.name,pawn:header.pawn,map:header.world,frames:body.length,
    pressFrames:pressFrames.map(row=>({tick:row.tick,time:row.time,actor:row.actor.slice(0,3),
      actions:row.actions.filter(action=>/IA_(Jump|Traverse)\b/.test(action.action))})),
    modeChanges:changes(body,row=>row.movementMode??null),
    montageChanges:changes(body,row=>row.activeMontage?.asset??null),
    firstMontage:mountFrames[0]?.activeMontage,lastMontage:mountFrames[mountFrames.length-1]?.activeMontage,
    warpTargets:mountFrames.length?changes(mountFrames,row=>JSON.stringify(row.warpTargets??null))
      .map(row=>({...row,value:JSON.parse(row.value)})):undefined,
    floorChanges:changes(body,row=>row.floorContact?.surface??null),
    apex:{tick:apex.tick,positionCm:apex.actor.slice(0,3)},
    displacementCm:last.actor.slice(0,3).map((value,i)=>value-first.actor[i]),
  }))
}
