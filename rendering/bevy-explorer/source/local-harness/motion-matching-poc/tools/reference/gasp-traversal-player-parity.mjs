import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {mixGaspLocalJoint} from '../../references/gasp-mover/blend.ts'
import {createGaspClipLibrary} from '../../references/gasp-mover/clip-library.ts'
import {poseRelativeTo} from '../../references/gasp-mover/pose-query.ts'
import {createGaspTraversalPlayer} from '../../references/gasp-mover/traversal-player.ts'

const [traversalDir,groundDir,notifyPath,...nativePaths]=process.argv.slice(2)
assert(traversalDir&&groundDir&&notifyPath&&nativePaths.length,
  'Pass the traversal bank, ground bank, native notify export, and stock Mover frame traces')
const json=async path=>JSON.parse(await readFile(path,'utf8'))
const [manifest,timing,montages,clipBytes,rootBytes,ground,groundBytes,notifies]=await Promise.all([
  json(join(traversalDir,'clips.json')),json(join(traversalDir,'clip-timing.json')),json(join(traversalDir,'montages.json')),
  readFile(join(traversalDir,'clips.bin')),readFile(join(traversalDir,'root-tracks.bin')),
  json(join(groundDir,'manifest.json')),readFile(join(groundDir,'clips.bin')),json(notifyPath),
])
assert.deepEqual(manifest.bones,ground.clips.bones)
assert.deepEqual(manifest.parents,ground.clips.parents)
const traversalClips=createGaspClipLibrary(manifest,clipBytes)
const groundClips=createGaspClipLibrary(ground.clips,groundBytes)
const watched=['pelvis','spine_01','spine_02','spine_03','spine_04','spine_05','clavicle_l','clavicle_r',
  'upperarm_l','upperarm_r','lowerarm_l','lowerarm_r','hand_l','hand_r','neck_01','neck_02','head']
  .map(name=>{const index=manifest.bones.indexOf(name); assert(index>=0); return index})
const base=new Float32Array(manifest.bones.length*7), sample=new Float32Array(base.length)
const stockMover='/Game/Blueprints/SandboxCharacter_Mover.SandboxCharacter_Mover_C'
const capsule=([x,y,z,qx,qy,qz,qw])=>({x,y,z,yaw:Math.atan2(2*(qw*qz+qx*qy),1-2*(qy*qy+qz*qz))})
const dist=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z)
const degrees=180/Math.PI

function sourcePose(row) {
  const source=row.blendStackSources.find(entry=>entry.role==='main')
  const stack=source?.nodes.find(node=>node.kind==='AnimNode_BlendStack')?.players
  assert(stack?.length,'Expected native base Blend Stack telemetry')
  for(let i=stack.length-1;i>=0;i--){
    const layer=stack[i]
    const library=traversalClips.clips.has(layer.asset)?traversalClips:groundClips
    library.sample({asset:layer.asset,phase:layer.phaseSec},i===stack.length-1?base:sample)
    if(i===stack.length-1)continue
    for(let j=0;j<base.length;j+=7)mixGaspLocalJoint(base,sample,j,layer.blendInWeight)
  }
  return base
}

function poseError(joints,local) {
  let worst=0
  for(const index of watched) {
    const child=joints[manifest.bones[index]], parent=joints[manifest.bones[manifest.parents[index]]]
    const expected=poseRelativeTo(child,parent), offset=index*7
    let dot=0,lengthSquared=0
    for(let i=3;i<7;i++){
      dot+=expected[i]*local[offset+i]
      lengthSquared+=local[offset+i]**2
    }
    const angle=2*Math.acos(Math.min(1,Math.abs(dot)/Math.sqrt(lengthSquared)))*degrees
    worst=Math.max(worst,angle)
  }
  return worst
}

function worldError(joints,pose) {
  let worst=0
  for(const index of watched) {
    const [x,y,z]=joints[manifest.bones[index]]
    const i=index*7
    worst=Math.max(worst,Math.hypot(pose[i]-x,pose[i+1]-y,pose[i+2]-z))
  }
  return worst
}

for(const path of nativePaths) {
  const [lines,log]=await Promise.all([readFile(path,'utf8'),readFile(path.replace(/\.ndjson$/,'.log'),'utf8')])
  const [header,...frames]=lines.trim().split(/\r?\n/).map(JSON.parse)
  assert.equal(header.pawn,stockMover)
  assert.equal(header.movement,'Mover')
  assert.equal(frames.pop().frames,frames.length)
  const first=frames.findIndex(row=>row.activeMontage)
  const activate=frames[first]
  assert(first>=0&&activate.warpTargets&&frames[first+1].movementMode==='Traversing')
  const release=frames.findIndex((row,index)=>index>first&&!row.activeMontage)
  assert(release>first&&frames[release].movementMode==='Traversing'&&frames[release+1].movementMode!=='Traversing')
  const nativeMontage=activate.activeMontage.asset
  const montage=montages.montages.find(entry=>entry.montage===nativeMontage)
  const settings=notifies.find(entry=>entry.montage===nativeMontage)?.properties
  assert(montage&&settings?.BlendOutCondition.includes('FORCE_BLEND_OUT'),'Expected captured native force-blend cases')
  const player=createGaspTraversalPlayer(manifest,clipBytes,timing,rootBytes,montage,
    {seconds:settings.BlendOutTime,condition:'force'})

  const steps=new Map()
  for(const result of log.matchAll(/AnimRootMotion(?:_SimDriven)?\. SimF (\d+)[^\r\n]*?\(dt ([\d.]+)\) Range \[([\d.]+), ([\d.]+)\]/g))
    steps.set(Number(result[1]),{ms:Math.round(Number(result[2])*1000),from:Number(result[3]),to:Number(result[4])})
  const samples=[...steps.values()]
  assert(samples.length>=release-first,'Missing native integer-millisecond traversal steps')
  const selectedPhase=Math.round(activate.activeMontage.phaseSec*header.fps-1)/header.fps
  const targets=Object.fromEntries(Object.entries(activate.warpTargets).map(([name,value])=>[name,capsule(value)]))
  const support=targets.BackFloor&&{surfaceZCm:targets.BackFloor.z,capsuleHalfHeightCm:activate.capsuleHalfHeight}
  player.start({capsule:capsule(activate.actor),targets,phase:selectedPhase,playRate:activate.activeMontage.playRate,
    visualOffsetCm:activate.meshWorld[2]-activate.actor[2]})
  const before=player.moverPhase
  let capsuleMaxCm=0,visualPhaseError=0,entryWeightError=0,entryPoseErrorDeg=0,tailPoseErrorDeg=0,moverPhaseError=0
  let worldPoseErrorCm=0
  let lastVisible=-1
  for(let i=first;i<frames.length;i++) {
    const row=frames[i]
    if(i>first&&i<=release){
      const step=samples[i-first-1]
      const from=player.moverPhase
      player.advanceMover(step.ms,row.dt,support)
      moverPhaseError=Math.max(moverPhaseError,Math.abs(from-step.from),Math.abs(player.moverPhase-step.to))
      capsuleMaxCm=Math.max(capsuleMaxCm,dist(player.capsule,capsule(row.actor)))
    }
    player.advanceVisual(row.dt)
    if(i===first)assert.equal(player.moverPhase,before,'Visual activation must not advance the capsule clock')
    assert.equal(player.movementActive,i<release,'Movement handoff did not occur at the native notify')
    if(row.activeMontage){
      visualPhaseError=Math.max(visualPhaseError,Math.abs(player.renderPhase-row.activeMontage.phaseSec))
      entryWeightError=Math.max(entryWeightError,Math.abs(player.weight-row.activeMontage.weight))
    }
    if(i>=release&&!player.visualActive)break
    const renderRoot=i<=release?player.capsule:capsule(row.actor)
    const {localPose,ecsLocalPose,worldPose}=player.pose(sourcePose(row),renderRoot)
    const error=poseError(row.joints,localPose)
    if(i<=release)entryPoseErrorDeg=Math.max(entryPoseErrorDeg,error)
    else tailPoseErrorDeg=Math.max(tailPoseErrorDeg,error)
    worldPoseErrorCm=Math.max(worldPoseErrorCm,worldError(row.joints,worldPose))
    assert(localPose.every(Number.isFinite)&&worldPose.every(Number.isFinite))
    const foot=manifest.bones.indexOf('foot_l')*7
    const sdkOrder=[1,2,0,4,5,3,6]
    for(let i=0;i<7;i++)
      assert.equal(ecsLocalPose[foot+i],Math.fround(localPose[foot+sdkOrder[i]]*(i<3?.01:1)))
    lastVisible=i
  }
  const actualCutoff=frames[lastVisible].tick,expectedCutoff=frames[release].tick+Math.ceil(settings.BlendOutTime*header.fps)-1
  const [vx,vy,vz]=frames[release+1].velocity
  const velocityErrorCm=dist(player.velocity,{x:vx,y:vy,z:vz})
  const report={scenario:header.tape.name,montage:nativeMontage,renderedFrames:lastVisible-first+1,
    moverFrames:release-first,selectedPhase,releaseTick:frames[release].tick,actualCutoff,expectedCutoff,
    capsuleMaxCm,velocityErrorCm,visualPhaseError,moverPhaseError,entryWeightError,entryPoseErrorDeg,tailPoseErrorDeg,worldPoseErrorCm}
  console.log(JSON.stringify(report))
  assert(capsuleMaxCm<=1,'Traversal player capsule exceeded one centimetre')
  assert(velocityErrorCm<=1,'Final traversal velocity diverges from native handoff')
  assert(moverPhaseError<=.00051,'Traversal Mover clock diverges')
  assert(visualPhaseError<=.000002&&entryWeightError<=.000002,'Montage visual phase or weight diverges')
  assert(entryPoseErrorDeg<=.5&&tailPoseErrorDeg<=.5,'Composited torso pose diverges from the native slot')
  assert(worldPoseErrorCm<=2,'Projected upper-body position diverges from the native slot')
  assert(Math.abs(actualCutoff-expectedCutoff)<=1,'Unexpected blend-out envelope duration')
  const releasedCapsule={...player.capsule}
  player.advanceMover(17,activate.dt,support)
  assert.deepEqual(player.capsule,releasedCapsule,'The visual tail must not move the released capsule')

  if(path===nativePaths[0]){
    const gated=createGaspTraversalPlayer(manifest,clipBytes,timing,rootBytes,montage,
      {seconds:settings.BlendOutTime,condition:'movement-input'})
    const notify=montage.notifies.find(notify=>notify.name==='BP_NotifyState_TraversalBlendOut_C')
    gated.start({capsule:capsule(activate.actor),targets,phase:notify.start-activate.dt/2,
      visualOffsetCm:activate.meshWorld[2]-activate.actor[2]})
    gated.advanceVisual(activate.dt)
    assert(gated.movementActive,'Movement-input notify must wait for input inside the window')
    gated.advanceVisual(activate.dt,{movementInput:true,falling:false})
    assert(!gated.movementActive&&gated.visualActive,'The notify must release movement and preserve the visual tail')
  }
}
