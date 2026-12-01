import assert from 'node:assert/strict'
import { readFile,writeFile } from 'node:fs/promises'
import {analysisBank} from './capture-bank.mjs'
import {replaySousaInput} from './replay-sousa-input.mjs'
const readTrace = async path=>(await readFile(path,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
const rms = values=>Math.sqrt(values.reduce((s,v)=>s+v*v,0)/values.length)
const rounded = value=>Number(value.toFixed(2))

// Compare requests and the animation player separately. Bevy records the
// applied input on frame i. Godot row i samples the pose before that input.
assert(process.argv.length>2,'Pass one or more Bevy movement trace JSONL files')
const recordRightRig = process.argv.includes('--native-rig')
for (const path of process.argv.slice(2).filter(v=>v!=='--require-worker' && v!=='--native-rig')) {
  const trace=await readTrace(path)
  const header=trace[0]
  const {meta:data,pieces,native:bytes}=await analysisBank(header,'sousa')
  const fixture=bytes.toString().trim().split(/\r?\n/).map(JSON.parse)
  const byKey=new Map(pieces.map(piece=>[piece.key,piece]))
  for (const piece of pieces) if (piece.alternate) byKey.set(piece.alternate,piece)
  const first=data.clips.map((_,i)=>pieces.find(p=>p.take===i).first)
  const frames=trace.filter(r=>r.type==='frame')
  const replay=process.argv.includes('--require-worker') || recordRightRig
    ? await replaySousaInput(path,header,frames,data,{recordRightRig}) : undefined
  function measure(native,indices) {
  let asked=0, dominant=0, fallback=0, ambiguousEnd=0, settled=0, settledMatches=0
  let matchedBlend=0
  const phase=[],settledPhase=[],dominantPhase=[],yaw=[]
  const selectionStarts=native.map((row,i)=>row.selection_count!==native[i-1]?.selection_count?i:0)
  for(let i=1;i<native.length;i++)selectionStarts[i] ||= selectionStarts[i-1]
  const timeAt=(row,tick)=>native[row].selected_time+
    (tick-selectionStarts[row]+(selectionStarts[row]===0 ? Math.round(header.extra.settle*60)-1 : 0))/60
  for (const [i,frame] of frames.entries()) {
    const index=indices[i]
    const ref=native[index]
    const start=selectionStarts[index]
    const take=data.clips.findIndex(c=>ref.selected_clip.endsWith('/'+c.name))
    assert(take>=0)
    const nativeTime=Math.min(data.clips[take].duration,timeAt(index,index))
    const key=frame.extra.anim_state?.src?.split('/').at(-1)?.replace(/\.glb$/,'')
    if (byKey.get(key)?.take===take) asked++
    if (index-start>15) {
      settled++
      if (byKey.get(key)?.take===take) settledMatches++
    }
    const active=frame.extra.anim ?? []
    if (active.some(a=>!byKey.has(a.clip) && a.w>.01)) fallback++
    const main=active.reduce((best,a)=>!best || a.w>best.w ? a : best,undefined)
    const piece=byKey.get(main?.clip)
    // Default Sousa spring crosses 50% on its eighth 60 Hz sample.
    const expectedMain=start>0 && index-start<7 ? native[start-1].selected_clip : ref.selected_clip
    const outgoing=start>0 && index-start<7
    const matchesDominant=piece && expectedMain.endsWith('/'+data.clips[piece.take].name)
    // A running one-shot at seek==duration is encoded as modulo one. The next
    // record of the finished node holds at .9999. Keep this ambiguity countable.
    const adjacentPhase=at=>frames[at]?.extra.anim?.find(a=>a.clip===main?.clip)?.t ?? 0
    const bracketedEnd=main?.t===0 && adjacentPhase(i-1)>.99 && adjacentPhase(i+1)>.99
    if (matchesDominant) {
      matchedBlend++
      const expected=Math.min(data.clips[piece.take].duration,outgoing?timeAt(start-1,start):nativeTime)
      const seconds=(piece.first-first[piece.take]+main.t*(piece.last-piece.first))/piece.rate
      if (!bracketedEnd && !(main.t===0 && expected>=(piece.last-first[piece.take])/piece.rate-.02))
        dominantPhase.push(1000*(seconds-expected))
    }
    if (piece?.take===take) {
      dominant++
      const seconds=(piece.first-first[take]+main.t*(piece.last-piece.first))/piece.rate
      // The LOCOMOTION recorder encodes a phase rounded to 1 as zero.
      // At a held last key this cannot distinguish an end pose from a wrap.
      if (bracketedEnd || main.t===0 && nativeTime>=(piece.last-first[take])/piece.rate-.02) ambiguousEnd++
      else {
        const error=(seconds-nativeTime)*1000
        phase.push(error)
        if (index-start>15) settledPhase.push(error)
      }
    }
    const diff=frame.yaw_avatar*Math.PI/180+ref.visual_yaw
    yaw.push(Math.atan2(Math.sin(diff),Math.cos(diff))*180/Math.PI)
  }
  return {frames:frames.length,settled,settledMatches,
    requestedTake:asked,dominantTake:dominant,matchingDominantDuringBlend:matchedBlend,stockBlendFrames:fallback,ambiguousEnd,
    phaseRmsMsOnMatchingTake:rounded(rms(phase)),dominantPhaseSamples:dominantPhase.length,
    phaseRmsMsOnExpectedDominant:rounded(rms(dominantPhase)),settledPhaseRmsMs:rounded(rms(settledPhase)),headingRmsDeg:rounded(rms(yaw))}
  }
  const nominal=measure(fixture,frames.map(frame=>Math.min(fixture.length-1,Math.round(frame.t*60)+1)))
  const result=replay ? measure(replay.rows,replay.indices) : nominal
  const report={scenario:header.scenario,dt:header.extra.dt_mode,...result,...(replay && {nominal,worker:replay.worker})}
  console.log(JSON.stringify(report))
  if(replay) await writeFile(path.replace(/\.jsonl$/,'.comparison.json'),JSON.stringify(report,null,2))
  if (header.extra.dt_mode==='fixed') {
    const {settled,settledMatches,dominantTake:dominant,matchingDominantDuringBlend:matchedBlend,
      settledPhaseRmsMs,stockBlendFrames:fallback,headingRmsDeg}=result
    assert(settled>0 && settledMatches===settled,header.scenario+' SDK still requests the wrong take after 250 ms')
    assert(dominant>=.75*frames.length,header.scenario+' missing dominant player clips')
    assert(matchedBlend>=.9*frames.length && settledPhaseRmsMs<100,header.scenario+' player transition or settled cursor diverged')
    assert.equal(fallback,0,header.scenario+' default locomotion leaked into the matched pose')
    assert(headingRmsDeg<5,header.scenario+' avatar faces away from native motion')
  }
}
