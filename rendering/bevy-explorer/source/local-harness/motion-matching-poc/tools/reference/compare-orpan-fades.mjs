// Compare two transition durations on identical delivered input and render frames.
import assert from 'node:assert/strict'
import {readFile,writeFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {native} from '../../.local/orpan-port/native.mjs'
import {fitOrpanFade} from '../../references/orpan-fade.ts'

const local=resolve(import.meta.dirname,'../../.local')
const pieces=JSON.parse(await readFile(resolve(local,'player-clips/manifest.json'),'utf8')).orpan
const durations=new Map(pieces.map(p=>[p.key,(p.last-p.first)/p.rate]))

function fadesByPacket(packets,settle){
  const core=native(),{P,R}=core,constant=Number(P.half)*1.67835/(2*Math.LN2)
  let dynamic=constant,tick=0
  const step=()=>{
    const outgoing=R.cf+R.ph,speed=R.warp,switches=R.sw
    core.sim(1/60)
    if(R.sw!==switches)dynamic=fitOrpanFade(core,outgoing,speed)
  }
  for(let i=0;i<Math.round(settle*60);i++)step()
  return packets.map(([at,end,steps,x,z,run])=>{
    core.setInput(x,z,Boolean(run))
    for(let i=0;i<steps;i++)step()
    tick+=steps
    assert.equal(tick,end,'Missing Orpan worker packet')
    return {at,constant,dynamic}
  })
}

// Bevy AnimationTransitions::play / advance_transitions. Preserve the phases
// observed in the original capture. Extrapolate by the recorded speed only
// when the alternative transition still needs an outgoing clip that has ended.
function transitions(){
  let previous=new Map(),layers=[]
  return (next,delay,dt,observed)=>{
    if(next!==layers.at(-1)?.key){
      const exists=layers.some(l=>l.key===next)
      const share=exists?previous.get(next).w:layers.length?0:1
      if(exists){
        layers=layers.filter(l=>l.key!==next)
        let remaining=1-share
        for(let i=layers.length-1;i>=0;i--){
          const w=previous.get(layers[i].key)?.w??0
          layers[i].share=remaining>0?Math.min(1,w/remaining):1
          remaining-=w
        }
      }
      layers.push({key:next,share,rate:delay?1/delay:Infinity})
    }
    for(const l of layers)l.share=Math.min(1,l.share+dt*l.rate)
    const weighted=new Map()
    let available=1
    for(let i=layers.length-1;i>=0;i--){
      const l=layers[i]
      const w=i===0?available:l.share*available
      weighted.set(l.key,w)
      available-=w
    }
    const full=layers.findLastIndex(l=>l.share>=1)
    if(full>0)layers=layers.slice(full)
    const states=[]
    for(const [clip,w] of weighted){
      if(w<=0)continue
      const known=observed.find(a=>a.clip===clip),last=previous.get(clip)
      assert(known || last,'Missing original phase for '+clip)
      const t=known?.t??Math.min(1,last.t+dt*last.speed/durations.get(clip))
      states.push({clip,w,t,speed:known?.speed??last.speed})
    }
    previous=new Map(states.map(s=>[s.clip,s]))
    return states.sort((a,b)=>b.w-a.w)
  }
}

for(const file of process.argv.slice(2)){
  const [header,...all]=(await readFile(file,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
  const packets=JSON.parse(await readFile(file.replace(/\.jsonl$/,'.worker.json'),'utf8'))
  const lookup=fadesByPacket(packets,header.extra.settle)
  const frames=all.filter(r=>r.type==='frame')
  const branches={control:transitions(),constant:transitions(),dynamic:transitions()},outputs=[]
  let published=0,main,lastObserved=[]
  const controlErrors=[]
  for(const row of frames){
    const observed=row.extra.anim
    const put=row.extra.stage?.reply?.relay?.b_put
    while(put!==undefined && published+1<lookup.length && lookup[published+1].at<put+1)published++
    const key=row.extra.anim_state.src?.split('/').pop()?.replace(/\.glb$/,'')
    if(!main)main=observed[0]?.clip
    const incoming=observed.find(a=>a.clip===key),before=lastObserved.find(a=>a.clip===key)
    // A request can arrive one frame before playback. When the requested
    // layer is already fading out, the first rising weight marks activation.
    if(key!==main && incoming && (!before || incoming.w>before.w || incoming.w===1))main=key
    const delays={control:row.extra.anim_state.transition,constant:lookup[published].constant,dynamic:lookup[published].dynamic}
    const output={}
    for(const [name,simulate] of Object.entries(branches))output[name]=simulate(main,delays[name],row.dt,observed)
    if(row.t>.5){
      const keys=new Set([...observed,...output.control].map(a=>a.clip))
      for(const clip of keys)controlErrors.push((output.control.find(a=>a.clip===clip)?.w??0)-(observed.find(a=>a.clip===clip)?.w??0))
    }
    outputs.push(output)
    lastObserved=observed
  }
  const metric={scenario:header.scenario,frames:frames.length,controlWeightsRms:
    Math.sqrt(controlErrors.reduce((s,e)=>s+e*e,0)/controlErrors.length),controlWeightsMax:Math.max(...controlErrors.map(Math.abs))}
  await writeFile(file.replace(/\.jsonl$/,'.fade-ab.json'),JSON.stringify({metric,outputs}))
  console.log(JSON.stringify(metric))
}
