import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {readFile,writeFile} from 'node:fs/promises'
import {resolve} from 'node:path'

const trace = process.argv.at(-1)
assert(trace?.endsWith('.jsonl'), 'Pass the Bevy movement trace')
const prefix = trace.slice(0,-'.jsonl'.length)
const scenario = prefix.slice(prefix.lastIndexOf('gasp-')+5)
const folder = resolve(import.meta.dirname,'../../.local/night-gasp')
const readLines = async file => (await readFile(file,'utf8')).trim().split(/\r?\n/).map(x=>JSON.parse(x))
const jump = scenario.startsWith('jump-')
const cmc = process.env.MM_GASP_VARIANT==='cmc'
const nativeDirectory = cmc
  ? (jump ? 'cmc-jump' : 'cmc-suite')
  : (jump ? 'continuation' : 'mover-horizontal')
const nativeDirectories=jump && cmc ? [nativeDirectory,'cmc-jump-diagonal','cmc-jump-held-out',
  'cmc-jump-qa/captures','cmc-jump-qa/holdout'] : [nativeDirectory]
const nativePath=nativeDirectories.map(dir=>resolve(folder,dir,scenario+'.headless.ndjson')).find(existsSync)
assert(nativePath,'No native capture for '+scenario)
const [native,render,worker] = await Promise.all([
  readLines(nativePath),
  readLines(trace),
  readFile(prefix+'.worker.json','utf8').then(JSON.parse),
])
const frames = render.filter(row=>Array.isArray(row.vel) && row.extra)
assert(frames.length>90 && worker.length>60, 'Expected player and scene-worker captures')
const active = frames.map(row=>(row.extra?.anim ?? []).filter(entry=>entry.clip.startsWith('mm_gasp_') && entry.w>.3))
const setup = active.filter(row=>row.length).length
assert(setup>.85*frames.length && active.flat().some(a=>a.t>.04), 'GASP retarget is missing on the actual player')

let sx=0, sy=0
const start = native.findIndex(row=>row.type==='frame' && (row.input.forward || row.input.right || row.input.jump))-1
assert(start>=0)
const initial = worker.find(row=>Math.hypot(row[3], row[4])>.5)
assert(initial || jump, 'No input received by the GASP controller')
const dir = native[start+1].input
const alignment = initial ? Math.atan2(initial[3],initial[4])-Math.atan2(dir.right,dir.forward) : 0
const sin = Math.sin(alignment), cos = Math.cos(alignment)
const settle = native[0].tape.settle
const nativeOrigin = native[Math.max(1,settle)].actor
const bevyOrigin = frames[0].pos
const absolutePosition = frames.flatMap(frame=>{
  const reference = native[1+settle+Math.round(frame.t*60)]
  if (reference?.type!=='frame') return []
  const x=(reference.actor[1]-nativeOrigin[1])/100, z=(reference.actor[0]-nativeOrigin[0])/100
  const planar = Math.hypot(frame.pos[0]-bevyOrigin[0]-cos*x-sin*z,
    frame.pos[2]-bevyOrigin[2]-cos*z+sin*x)
  const lift = frame.pos[1]-bevyOrigin[1]-(reference.actor[2]-nativeOrigin[2])/100
  return [{planar,lift,t:frame.t}]
})
assert(absolutePosition.length>60,'Expected matching absolute capsule samples')
const capsule = {
  compared: absolutePosition.length,
  planarRmsM: Math.sqrt(absolutePosition.reduce((sum,row)=>sum+row.planar**2,0)/absolutePosition.length),
  planarMaxM: Math.max(...absolutePosition.map(row=>row.planar)),
  planarEndM: absolutePosition.at(-1).planar,
  verticalMaxM: Math.max(...absolutePosition.map(row=>Math.abs(row.lift))),
}
let compared = 0, sameClip = 0
for (const row of worker) {
  const f = native[start+row[1]]
  if (f?.type!=='frame') continue
  const x=f.velocity[1]/100, z=f.velocity[0]/100
  sx+=(row[12]-cos*x-sin*z)**2
  sy+=(row[13]-cos*z+sin*x)**2
  const clip = f.blendStackSources.find(x=>x.role==='main')?.nodes.find(x=>x.asset)?.asset.split('.').pop()
  sameClip += Number(clip===row[14]); compared++
}
assert(compared>60)
const velocityRmsMps = Math.sqrt((sx+sy)/compared)
let rightRig
try {
  const packets=JSON.parse(await readFile(prefix+'.right-rig.json','utf8'))
  const ticks=Object.groupBy(packets,p=>p.tick)
  const complete=Object.values(ticks).filter(group=>group.flatMap(p=>p.joints).length===93)
  assert(complete.length>30, 'The stock mannequin bones are missing from the capture')
  let distanceSquared=0, footSquared=0, airFootSquared=0, footMax=0, samples=0, feet=0, airFeet=0
  let maxLegLengthErrorM = 0
  for (const group of complete) {
    const reference = native[start+group[0].tick]
    if (reference?.type!=='frame') continue
    const [actorX,actorY,actorZ] = reference.actor
    const ground = actorZ-reference.capsuleHalfHeight
    const joints = group.flatMap(x=>x.joints)
    for (const [name,px,py,pz] of joints) {
      const [nx,ny,nz] = reference.joints[name]
      const bx=(ny-actorY)/100, bz=(nx-actorX)/100
      const difference = (px-bx*cos-bz*sin)**2+(py-(nz-ground)/100)**2+(pz-bz*cos+bx*sin)**2
      distanceSquared+=difference; samples++
      if (/^(foot|ball)_[lr]$/.test(name)) {
        footSquared+=difference;feet++
        footMax=Math.max(footMax,Math.sqrt(difference))
        if (jump && !reference.grounded) {airFootSquared+=difference;airFeet++}
      }
    }
    const published = new Map(joints.map(([name,...pose])=>[name,pose]))
    const distance = (a,b) => Math.hypot(a[0]-b[0],a[1]-b[1],a[2]-b[2])
    for (const side of ['l','r']) for (const [parent,child] of [['thigh','calf'],['calf','foot'],['foot','ball']]) {
      const a=parent+'_'+side, b=child+'_'+side
      const expected=distance(reference.joints[a],reference.joints[b])/100
      const length=distance(published.get(a),published.get(b))
      maxLegLengthErrorM=Math.max(maxLegLengthErrorM,Math.abs(length-expected))
    }
  }
  rightRig={completeFrames:complete.length,bones:93,samples,
    positionRmsM:Math.sqrt(distanceSquared/samples),footRmsM:Math.sqrt(footSquared/feet),footMaxM:footMax,maxLegLengthErrorM,
    ...(airFeet ? {airFootRmsM:Math.sqrt(airFootSquared/airFeet)} : {})}
} catch (error) {
  if (error.code!=='ENOENT') throw error
}

const summary={scenario, compared, sameClip, velocityRmsMps, playerFrames:frames.length,
  retargetFrames:setup, clips:[...new Set(active.flat().map(x=>x.clip))], capsule, rightRig,
  ...(jump ? {nativeApexM:Math.max(...native.slice(1,-1).map(row=>(row.actor[2]-native[1].actor[2])/100)),
    bevyApexM:Math.max(...frames.map(row=>row.pos[1]-frames[0].pos[1])),
    launchVelocityMps:Math.max(...worker.map(row=>row[16]))} : {})}
if (cmc) {
  summary.avatarCameraYawMaxDeg=Math.max(...frames.map(frame=>{
    const delta=frame.yaw_avatar-frame.yaw_camera
    return Math.abs(delta-360*Math.round(delta/360))
  }))
  assert(summary.avatarCameraYawMaxDeg<8,'The CMC player lost camera-relative facing')
}
if (jump) {
  const scene=process.env.MM_REFERENCE_SCENE
  assert(scene===undefined || /^[a-z0-9-]+$/.test(scene), 'Invalid reference scene directory')
  const bankPath=scene ? resolve(folder,'..',scene,'data/gasp-motion.json-0.bin')
    : resolve(folder,cmc ? 'export-cmc' : 'export','motion.json')
  const bank=JSON.parse(await readFile(bankPath,'utf8'))
  const jumpClips=new Set(bank.segments.flatMap((segment,i)=>segment.kind==='jump' ? ['mm_gasp_'+i] : []))
  summary.airFrames=frames.filter(frame=>!frame.grounded).length
  summary.playerJumpFrames=active.filter((entries,i)=>!frames[i].grounded &&
    entries.some(entry=>jumpClips.has(entry.clip))).length
  summary.apexErrorM = Math.abs(summary.bevyApexM-summary.nativeApexM)
  assert(summary.nativeApexM>.5 && summary.apexErrorM<.15 && summary.launchVelocityMps>3,
    'The actual player jump did not reach the native apex within 15 cm')
  assert(summary.airFrames>20 && summary.playerJumpFrames>=.8*summary.airFrames,
    'The actual player did not animate the GASP jump in the air')
  if (cmc) {
    const landClips=new Set(bank.segments.flatMap((segment,i)=>segment.kind==='land' ? ['mm_gasp_'+i] : []))
    summary.playerLandFrames=active.filter((entries,i)=>frames[i].grounded &&
      entries.some(entry=>landClips.has(entry.clip))).length
    if (bank.segments.some(segment=>segment.id===scenario+'-land')) {
      assert(summary.playerLandFrames>3,'The CMC landing clip did not play on the actual player')
    }
  }
}
if (nativeDirectory==='mover-horizontal' && scenario.startsWith('turn90-')) {
  const facing = frames.filter(row=>row.in?.right && row.t>2.5 && Math.abs(row.vel[0])>.5)
    .map(row => Math.sin(row.yaw_avatar*Math.PI/180)*Math.sign(row.vel[0])).sort((a,b)=>a-b)
  summary.playerFacingDot = facing[Math.floor(facing.length/2)]
  assert(facing.length>5 && summary.playerFacingDot>.75,'The central avatar faces away from the lateral stride')
}
await writeFile(prefix+'.gasp-report.json',JSON.stringify(summary,null,2)+'\n')
console.log(JSON.stringify(summary))
if (process.env.MM_GASP_QA==='1' && cmc && /^jump-jog-W[AD]-tap0\.1/.test(scenario)) {
  assert(rightRig?.airFootRmsM < .20, 'Diagonal launch frame does not match the native airborne feet')
}
