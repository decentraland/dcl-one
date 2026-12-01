import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'

const [nativePath,bevyPath,...options]=process.argv.slice(2)
assert(nativePath&&bevyPath?.endsWith('.jsonl'),'Pass stock positioned and Bevy fixture traces')
const threshold=Number(options.find(option=>option.startsWith('--target-cm='))?.slice(12)??6.5)
assert([6.5,3,1].includes(threshold),'Choose --target-cm=6.5, 3, or 1')
const lines=async path=>(await readFile(path,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
const [native,bevy,worker]=await Promise.all([
  lines(nativePath),lines(bevyPath),readFile(bevyPath.replace(/\.jsonl$/,'.worker.json'),'utf8').then(JSON.parse),
])
assert.equal(native[0].movement,'Mover')
assert(native[0].tape.spawn,'Expected an explicit stock capsule spawn')
const source=native.filter(row=>row.type==='frame')
const profile=bevy.filter(row=>row.type==='frame')
const engineByFrame=new Map(profile.map(row=>[row.extra.engine_frame,row]))
const sampled=native[0].sampledTime===true
const nativePress=source.findIndex(row=>row.activeMontage)
const rises=(rows,getJump)=>rows.flatMap((row,index)=>getJump(row)&&(!index||!getJump(rows[index-1]))?[index]:[])
const approachPress=rises(source,row=>row.input.jump).findLastIndex(index=>index<=nativePress)
const bevyPress=rises(profile,row=>row.in?.jump)[approachPress]
assert(nativePress>=1&&bevyPress>=1,'Both fixtures must contain the traversal trigger')
const finish=source.findIndex((row,index)=>index>nativePress+1&&row.movementMode!=='Traversing')
assert(finish>nativePress+1)
const bevyFor=(row,index)=>sampled ? engineByFrame.get(row.input.engineFrame) : profile[bevyPress+index-nativePress]
const worldOrigin=bevy[0].extra.start_pos
const stockOrigin=source[sampled?native[0].tape.settle-1:nativePress-bevyPress].actor
const errors=[]
for(let index=nativePress;index<=finish;index++){
  const native=source[index],actual=bevyFor(native,index)
  assert(actual,'Bevy capture is missing a traversal frame')
  if(sampled)assert(Math.abs(native.dt-actual.dt)<1e-6,'Native traversal did not use the recorded frame delta')
  const x=(actual.pos[0]-worldOrigin[0])*100-(native.actor[1]-stockOrigin[1])
  const y=(actual.pos[1]-worldOrigin[1])*100-(native.actor[2]-stockOrigin[2])
  const z=(actual.pos[2]-worldOrigin[2])*100-(native.actor[0]-stockOrigin[0])
  errors.push({index,frame:actual.extra.engine_frame,time:actual.t,horizontal:Math.hypot(x,z),vertical:y,
    sceneReply:actual.extra.scene_reply_frames,sceneTick:actual.extra.scene_tick,error:Math.hypot(x,y,z)})
}
const peak=errors.reduce((a,b)=>a.error>=b.error?a:b)
const rms=Math.sqrt(errors.reduce((sum,row)=>sum+row.error**2,0)/errors.length)
const frames=worker.filter(row=>row[15]==='Traversing')
const expected=source[nativePress].activeMontage
const clip=expected.asset.split('.').at(-1).replace(/^AM_/,'')
const [chosen]=JSON.parse(await readFile(bevyPath.replace(/\.jsonl$/,'.traversal.json'),'utf8'))
assert(frames.length>10&&chosen,'Expected a traversal montage to play in Bevy')
const clipMatches=frames.some(row=>row[14]===clip)&&chosen.path===expected.asset
const startPhaseError=Math.abs(chosen.time-(expected.phaseSec-source[nativePress].dt*expected.playRate))
const end=bevyFor(source[finish],finish)
console.log(JSON.stringify({scenario:native[0].tape.name,sampled,clip,clipMatches,startPhaseError,bevyClip:frames[0][14],
  framesCompared:errors.length,visibleTraversalUpdates:frames.length,
  peak,rms,threshold,atHandoff:{position:end.pos,grounded:end.grounded,referenceMode:source[finish].movementMode}}))
if(options.includes('--verify')){
  assert(clipMatches,'Expected the same authored traversal montage in Unreal and Bevy')
  assert(startPhaseError<1e-6,'Expected the same traversal start phase in Unreal and Bevy')
  assert(peak.error<=threshold,'Live Bevy traversal exceeded '+threshold+' cm')
}
