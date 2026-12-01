import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {o3dePlayer,o3deSearch} from '../../references/o3de.ts'

const local=resolve(import.meta.dirname,'../../.local'), packed=resolve(local,'o3de-port-data')
const load=file=>readFileSync(resolve(packed,file))
const meta=JSON.parse(load('meta.json')),bytes=load('features.bin')
const features=new Float32Array(bytes.buffer,bytes.byteOffset,bytes.byteLength/4)
const matcher=o3deSearch(meta,features)
function readRows(path){
  const [header,...rows]=readFileSync(path,'utf8').trim().split(/\r?\n/)
  const keys=header.split(',')
  return rows.map(r=>Object.fromEntries(r.split(',').map((v,i)=>[keys[i],Number(v)])))
}
assert(process.argv[2],'Pass native replay CSV files with .queries.csv sidecars')
for(const path of process.argv.slice(2)){
  const player=o3dePlayer(meta,features,load('poses.bin'))
  const rows=readRows(path),queryRows=readRows(path+'.queries.csv')
  assert(rows.length>60 && queryRows.length>0,'Native replay is empty or is still being written')
  const searches=new Map(queryRows.map(q=>[q.tick,q]))
  let matches=0,maxRoot=0,maxBone=0,maxCost=0,maxFeature=0,maxTime=0,maxBlend=0,firstFrameError
  let exactQueries=0,exactBuckets=0,correctClips=0,previous=-1,switches=0
  for(const row of rows){
    player.step(row.inputX,row.inputY,0,row.dt)
    const nativeQuery=searches.get(row.tick)
    if(nativeQuery){
      const q=Float32Array.from({length:59},(_,i)=>nativeQuery['f'+i])
      const ids=matcher.candidates(q),winner=matcher.search(q)
      if(ids[0]===nativeQuery.firstCandidate && ids.length===nativeQuery.candidateCount)exactBuckets++
      if(winner.row===nativeQuery.bestRow)exactQueries++
      maxCost=Math.max(maxCost,Math.abs(winner.cost-nativeQuery.cost))
      for(let i=0;i<q.length;i++)maxFeature=Math.max(maxFeature,Math.abs(q[i]-player.query[i]))
    }
    const expected=row.selectedFrame>1e12?-1:row.selectedFrame
    if(expected===player.selectedRow)matches++
    else firstFrameError??={tick:row.tick,expected,actual:player.selectedRow}
    if(row.clip===player.take && row.prevClip===player.previousTake)correctClips++
    maxTime=Math.max(maxTime,Math.abs(row.clipTime-player.clipTime),Math.abs(row.prevTime-player.previousTime))
    maxBlend=Math.max(maxBlend,Math.abs(row.blend-player.blendWeight))
    const s=player.state
    maxRoot=Math.max(maxRoot,Math.hypot(s[0]-row.rootX,s[1]-row.rootY))
    for(const [joint,key] of [['C_pelvis_JNT','pelvis'],['L_foot_JNT','left'],['R_foot_JNT','right']]){
      const i=7+3*meta.joints.findIndex(j=>j.name===joint)
      maxBone=Math.max(maxBone,Math.hypot(s[i]-row[key+'X'],s[i+1]-row[key+'Z'],s[i+2]-row[key+'Y']))
    }
    if(player.selectedRow!==previous)switches++
    previous=player.selectedRow
  }
  console.log(JSON.stringify({file:path,ticks:rows.length,matches,switches,queries:searches.size,exactQueries,exactBuckets,
    correctClips,maxCost,maxFeature,maxRoot,maxBone,maxTime,maxBlend,firstFrameError}))
  assert.equal(exactBuckets,searches.size,'KD candidate bucket differs for native query')
  assert.equal(exactQueries,searches.size,'Narrow-phase winner differs for native query')
  assert.equal(matches,rows.length,'Native and SDK choose different source rows')
  assert.equal(correctClips,rows.length,'Source and target playback handles diverged')
  assert(maxRoot<.005 && maxBone<.005 && maxTime<.001 && maxBlend<.001,'Root, pose or transition clocks diverged')
}
