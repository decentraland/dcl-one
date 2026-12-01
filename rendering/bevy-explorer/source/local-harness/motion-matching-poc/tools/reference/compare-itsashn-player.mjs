import assert from 'node:assert/strict'
import {readFile,writeFile} from 'node:fs/promises'
import {analysisBank} from './capture-bank.mjs'

const path=process.argv[2]
assert(path?.endsWith('.jsonl'),'Pass a Bevy right-rig capture')
const stem=path.slice(0,-'.jsonl'.length)
const [header,...rows]=(await readFile(path,'utf8')).trim().split(/\r?\n/).map(line=>JSON.parse(line))
const read=async name=>JSON.parse(await readFile(stem+name,'utf8'))
const [bank,native,replay,report]=await Promise.all([
  analysisBank(header,'itsashn',{nativeRequired:false}),
  read('.itsashn-godot-poses.json'),read('.itsashn-godot-input.json'),read('.native-rig-report.json'),
])
const warmup=replay.frames.length-report.summary.ticks
const byFrame=new Map(report.viewportFrameTicks.map(({frame,tick})=>[frame,native.frames[warmup+tick-1]]))
const byTake=new Map(bank.pieces.map(piece=>[piece.take,piece]))
const errors=[]
let observed=0,requested=0,active=0
for (const row of rows) {
  const pose=byFrame.get(row.i)
  if(!pose) continue
  observed++
  const take=pose.root[5]
  const piece=byTake.get(take), clip=bank.meta.clips[take]
  const keys=[piece.key,piece.alternate].filter(Boolean)
  const wanted=row.extra.anim_state?.src?.split('/').pop()?.replace(/\.glb$/,'')
  if(keys.includes(wanted)) requested++
  const match=row.extra.anim?.filter(playing=>keys.includes(playing.clip)).sort((a,b)=>b.w-a.w)[0]
  if(!match) continue
  active++
  const sampled=match.t*(piece.last-piece.first)/piece.rate
  const error=Math.abs(sampled-(pose.phase-clip.t0))
  errors.push(1000*(clip.loop?Math.min(error,Math.abs(clip.duration-error)):error))
}
assert(observed && errors.length,'Missing engine animation telemetry at delivered worker frames')
const phaseRmsMs=Math.sqrt(errors.reduce((sum,error)=>sum+error**2,0)/errors.length)
const summary={scenario:header.scenario,observed,requested,active,phaseRmsMs,phaseMaxMs:Math.max(...errors)}
await writeFile(stem+'.itsashn-player-phase.json',JSON.stringify(summary,null,2))
console.log(JSON.stringify(summary))
assert(requested>=observed*.99 && active>=observed*.99 && phaseRmsMs<1,'ItsAshn player clip or phase drifted')
