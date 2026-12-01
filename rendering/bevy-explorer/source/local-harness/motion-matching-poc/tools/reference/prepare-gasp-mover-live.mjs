import assert from 'node:assert/strict'
import {copyFile, mkdir, readFile, writeFile} from 'node:fs/promises'
import {dirname,join} from 'node:path'
import {compileGaspMoverChooser, readPoseBanks} from './gasp-mover-pose-chooser.mjs'

const [indexDir, clipDir, timingDir, profilesFile, output,...options] = process.argv.slice(2)
assert(output, 'Pass the native index directory, compact clips, clip timing directory, blend profiles, and output directory')
const json = async path=>JSON.parse(await readFile(path,'utf8'))
const [allBanks, clips, sourceTiming, sourceTracks, profiles, earlyTransitions] = await Promise.all([
  readPoseBanks(indexDir),json(join(clipDir,'clips.json')),json(join(timingDir,'clip-timing.json')),
  readFile(join(timingDir,'root-tracks.bin')),json(profilesFile),
  json(join(dirname(profilesFile),'mover-early-transitions.json')),
])
assert(Object.keys(profiles).length>0 && Object.values(profiles).every(profile=>Array.isArray(profile) &&
  profile.length===clips.bones.length && profile.every(Number.isFinite)), 'Provide authored skeleton blend profiles')
const footSource=options.find(option=>option.startsWith('--foot-rig='))?.slice(11)
const leanSource=options.find(option=>option.startsWith('--additive-leans='))?.slice(17)
const strideWarp=options.includes('--stride-warp')
const orientationWarp=options.includes('--orientation-warp')
let footPlacement, additiveLeans
if(footSource){
  const frames=(await readFile(footSource,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
  const properties=frames.find(row=>row.footRig?.variables)?.footRig.variables
  assert(properties&&properties['Enable Foot Pinning']&&!properties.ClampFootMinHeightToReferencePose,
    'Expected the authored stock flat-ground foot pin configuration')
  footPlacement={contactThreshold:properties.FootContactLockThreshold,blendOutSeconds:properties.PinBlendOutSmoothingTime,
    radiusCm:properties.MaxFootPinRadius,maxYawRadians:properties.PinYawLimitDegrees*Math.PI/180,
    maxLegExtension:properties['Hyper Extension Limit Factor'],useIKTargets:properties.UseIKBoneTargets,
    pelvisSmoothingSeconds:properties['Pelvis Smoothing Time']}
  assert(Object.values(footPlacement).every(value=>typeof value==='boolean'||Number.isFinite(value)),'Invalid native FootPlacement settings')
  const initialized=frames.find(row=>row.footRig?.variables.LeftLegLength>60 && row.footRig.variables.RightLegLength>60)
  assert(initialized,'Missing native rig leg lengths')
  const {LeftLegLength,RightLegLength}=initialized.footRig.variables
  footPlacement.legLengthsCm=[LeftLegLength,RightLegLength]
  assert(Object.values(sourceTiming).some(record=>record.curves?.contact_l?.length&&record.curves?.contact_r?.length),
    'Foot placement requires the native contact curves')
}
if(leanSource){
  const rows=(await readFile(leanSource,'utf8')).trim().split(/\r?\n/)
  let assets
  for(const row of rows){
    if(!row.includes('"leanAssets"')) continue
    assets=JSON.parse(row).leanAssets
    break
  }
  assert(assets,'Missing native AdditiveLeans BlendSpace assets')
  const names={walk:'BS_Relaxed_Walk_Leans',run:'BS_Relaxed_Run_Leans',head:'BS_Relaxed_Lean_Head'}
  additiveLeans=Object.fromEntries(Object.entries(names).map(([field,name])=>{
    const asset=Object.entries(assets).find(([path])=>path.endsWith('.'+name))?.[1]
    assert(asset&&asset.bTargetWeightInterpolationEaseInOut&&
      asset.TargetWeightInterpolationSpeedPerSec===Math.fround(field==='head'?1.75:1.2)&&
      asset.axes.every(axis=>axis.Min===-1&&axis.Max===1&&axis.filter.InterpolationTime===0),
      'Unexpected native AdditiveLeans interpolation settings for '+name)
    const samples=[-1,0,1].map(x=>{
      const sample=asset.samples.find(({SampleValue})=>SampleValue[0]===x&&SampleValue[1]===0)
      assert(sample?.additivePose.length===clips.bones.length,'Missing native additive pose in '+name)
      const pose=sample.additivePose.flat()
      assert(pose.length===7*clips.bones.length&&pose.every(Number.isFinite),'Invalid native additive transform in '+name)
      return pose.map(Math.fround)
    })
    return [field,samples]
  }))
  assert(Object.values(sourceTiming).some(record=>record.curves?.disable_additiveleans?.length),
    'AdditiveLeans requires the native Disable_AdditiveLeans curve')
}
const banks = allBanks.filter(({index})=>!index.database.includes('Traversal'))
const chooser = await compileGaspMoverChooser(indexDir,allBanks)
const timing = {}, roots = []
let first=0
for (const clip of clips.clips) {
  const record=sourceTiming[clip.path]
  assert(record,'Missing native timing for '+clip.path)
  const {rootTrack} = record
  assert(rootTrack && (rootTrack.first+rootTrack.count)*28<=sourceTracks.length,'Missing native root track '+clip.path)
  roots.push(sourceTracks.subarray(rootTrack.first*28,(rootTrack.first+rootTrack.count)*28))
  const nativeEarly=earlyTransitions[clip.path]??[]
  const notifies=record.notifies.filter(event=>event.name!=='BP_NotifyState_EarlyTransition_C')
  assert.equal(record.notifies.length-notifies.length,nativeEarly.length,'Native early transition missing for '+clip.path)
  for (const event of nativeEarly) {
    const condition=['ALWAYS','GAIT_NOT_EQUAL'][event.TransitionCondition]
    const destination=['RE_TRANSITION','TRANSITION_TO_LOOP'][event.TransitionDestination]
    const gait=['WALK','RUN','SPRINT'][event.GaitNotEqual]
    assert(condition&&destination&&gait,'Unsupported native early transition '+clip.path)
    notifies.push({name:'BP_NotifyState_EarlyTransition_C',time:event.time,duration:event.duration,condition,destination,gait})
  }
  timing[clip.path]={...record,notifies,rootTrack:{...rootTrack,first}}
  first+=rootTrack.count
}
await mkdir(output,{recursive:true})
await Promise.all([
  copyFile(join(clipDir,'clips.bin'),join(output,'clips.bin')),
  writeFile(join(output,'root-tracks.bin'),Buffer.concat(roots)),
  writeFile(join(output,'manifest.json'),JSON.stringify({clips,timing,chooser,profiles,footPlacement,
    strideWarp,orientationWarp,additiveLeans,banks:banks.map(bank=>bank.index)})),
  ...banks.map(({data},index)=>writeFile(join(output,'bank-'+index+'.f32'),data)),
  ...banks.flatMap(({pca},index)=>pca?[writeFile(join(output,'bank-'+index+'.pca.f32'),pca)]:[]),
])
console.log(JSON.stringify({banks:banks.length,clips:clips.clips.length,chooserTables:chooser.tables.length,profiles:Object.keys(profiles)}))
