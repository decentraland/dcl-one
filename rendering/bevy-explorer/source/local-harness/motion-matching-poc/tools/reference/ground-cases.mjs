import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { cameraYawAt } from './camera-circle.mjs'

const control = row => ({fwd:row.fwd ?? 0, right:row.right ?? 0, walk:!!row.walk, sprint:!!row.sprint})
const same = (a,b) => a.fwd===b.fwd && a.right===b.right && a.walk===b.walk && a.sprint===b.sprint
const round = value => +value.toFixed(6)
const fps = 60
const direction = value => value>.5 ? 1 : value<-.5 ? -1 : 0

export function groundInputs(scenario, hz, settle = scenario.settle) {
  const warmup = Math.round(settle * hz)
  const length = Math.round(scenario.duration * hz)
  let cursor = 0
  let input = control({})
  return Array.from({length:warmup + length}, (_,i) => {
    const tick = i - warmup
    const t = tick / hz
    while (cursor < scenario.events.length && scenario.events[cursor].t <= t + 1e-9) {
      input = control(scenario.events[cursor++])
    }
    return {tick,t,...input,yaw:cameraYawAt(scenario,t)}
  })
}

function normalize(id, scenario, events, camera = scenario.camera) {
  assert(/^[\w.-]+$/.test(id))
  assert(events.length && events[0].t===0 && events.every((e,i) =>
    e.t>=0 && e.t<=scenario.duration && (i===0 || e.t>events[i-1].t) &&
    [-1,0,1].includes(e.fwd ?? 0) && [-1,0,1].includes(e.right ?? 0)))
  const cameraTrack = camera?.length ? camera.map(k=>({t:k.t,yaw:k.yaw,pitch:k.pitch ?? 0})) :
    [{t:0,yaw:scenario.camera_yaw ?? 0,pitch:0}]
  return {
    format:2,id,seed:scenario.seed ?? 1,fps:scenario.fps ?? fps,settle:scenario.settle ?? 1,
    duration:scenario.duration,camera_yaw:cameraTrack[0].yaw,camera:cameraTrack,
    events:events.map(e=>({t:e.t,...control(e),jump:false})),
  }
}

const headings = [
  [1,0],[1,1],[0,1],[-1,1],[-1,0],[-1,-1],[0,-1],[1,-1],
]
const gaits = [{walk:true},{},{sprint:true}]

function turnMatrix() {
  return headings.flatMap(([fwd,right],from)=>gaits.map((gait,g)=> {
    const events = []
    let tick = 0
    for(const [to,[nextFwd,nextRight]] of headings.entries()) {
      events.push({t:tick/fps,fwd,right,...gait})
      tick += 30
      events.push({t:tick/fps,fwd:nextFwd,right:nextRight,...gaits[(to+g)%gaits.length]})
      tick += 24
      events.push({t:tick/fps})
      tick += 20
    }
    return normalize('matrix-'+from+'-'+g,{duration:(tick+45)/fps,camera_yaw:[0,117,-136][g]},events)
  }))
}

function freestyle(seed) {
  let state = seed
  const rand = n => {
    state = (Math.imul(state,1664525)+1013904223)>>>0
    return Math.floor(state/0x100000000*n)
  }
  const events = [], camera = []
  let tick = 0, yaw = [-137,-43,37,163][seed-1]
  while(tick<840) {
    const direction=rand(10)
    const [fwd,right]=headings[direction] ?? [0,0]
    events.push({t:tick/fps,fwd,right,...gaits[rand(3)]})
    camera.push({t:tick/fps,yaw,pitch:rand(46)-23})
    tick+=2+rand(34)
    yaw=((yaw+rand(148)-74+540)%360)-180
  }
  events.push({t:tick/fps})
  return normalize('freestyle-seed-'+seed,{duration:(tick+60)/fps,seed},events,camera)
}

const ground = f => f.grounded && !f.in.jump && Math.abs(f.pos[1])<.075 &&
  !f.extra?.locomotion?.sliding && !f.extra?.locomotion?.stunned &&
  (f.extra?.locomotion?.glide ?? 'closed')==='closed'

function ownerWindows(id, frames) {
  const windows = []
  let start = 0
  while(start<frames.length) {
    if(!ground(frames[start])) {start++;continue}
    let end=start+1
    while(end<frames.length && ground(frames[end]) && frames[end].t-frames[start].t<=10)end++
    const part=frames.slice(start,end)
    if(part.length>90 && part.at(-1).t-part[0].t>2.3 &&
       part.some(f=>Math.hypot(f.in.fwd,f.in.right)>.5)) {
      const startTime=part[0].t
      const relative=f=>round(f.t-startTime)
      const events=[]
      for(const f of part) {
        const next=control({...f.in,fwd:direction(f.in.fwd),right:direction(f.in.right)})
        if(!events.length || !same(next,events.at(-1)))events.push({t:relative(f),...next})
      }
      const camera=part.map(f=>({t:relative(f),yaw:f.extra?.cam?.yaw ?? f.yaw_camera,pitch:f.extra?.cam?.pitch ?? 0}))
      const scenario=normalize('owner-'+id+'-ground-'+(windows.length+1),
        {duration:relative(part.at(-1)),settle:1},events,camera)
      windows.push({scenario,from:startTime,to:part.at(-1).t})
    }
    start=end
  }
  return windows
}

export async function writeGroundCases(locomotion, dest) {
  const out=join(dest,'cases')
  await mkdir(out,{recursive:true})
  const inventory=[]
  async function add(scenario, group, source, interval) {
    assert(!inventory.some(row=>row.id===scenario.id), 'Duplicate case '+scenario.id)
    const file=scenario.id+'.json'
    await writeFile(join(out,file),JSON.stringify(scenario)+'\n')
    inventory.push({id:scenario.id,group,file,source,interval,fps:scenario.fps,duration:scenario.duration})
  }
  for(const folder of ['flat-2040/suites/h-core','flat-2040/suites/h-rest','scenarios-anim-h']) {
    for(const file of (await readdir(join(locomotion,folder))).filter(f=>f.endsWith('.json')).sort()) {
      const source=folder+'/'+file
      const native=JSON.parse(await readFile(join(locomotion,source),'utf8'))
      const id=(folder==='scenarios-anim-h'?'h-long-':'h-')+native.id+'-fps'+native.fps
      assert(native.events.every(e=>!e.jump), 'Unexpected jump in horizontal fixture '+source)
      await add(normalize(id,native,native.events),'locomotion-horizontal',source)
    }
  }
  for(const id of ['r3s1','r3s1b','r3s2']) {
    const source='night/feel/out/'+id+'/play.jsonl'
    const rows=(await readFile(join(locomotion,source),'utf8')).trim().split(/\r?\n/).map(JSON.parse)
    const frames=rows.filter(f=>f.type==='frame')
    for(const {scenario,from,to} of ownerWindows(id,frames)) await add(scenario,'owner-grounded',source,{from,to})
    const tape='scenarios-free/fullrun/'+id+'-full.scenario.json'
    const scenario=JSON.parse(await readFile(join(locomotion,tape),'utf8'))
    // Retain the real camera and simultaneous inputs over the whole recording.
    // This projection exercises movement on flat ground with jump disabled.
    const events=[]
    for(const event of scenario.events) {
      if(!events.length || !same(control(event),control(events.at(-1))))events.push(event)
    }
    await add(normalize('owner-'+id+'-flat-controls',scenario,events),'owner-projected',tape)
  }
  for(const scenario of turnMatrix())await add(scenario,'turn-matrix','generated')
  for(let seed=1;seed<=4;seed++)await add(freestyle(seed),'generated-freestyle','generated')
  await writeFile(join(dest,'manifest.json'),JSON.stringify(inventory,null,2)+'\n')
  return inventory
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const [locomotion,destination='.local/ground-parity']=process.argv.slice(2)
  assert(locomotion,'Pass the LOCOMOTION work directory')
  const cases=await writeGroundCases(locomotion,destination)
  for(const [name,group] of Object.entries(Object.groupBy(cases,row=>row.group)))console.log(name,group.length)
}
