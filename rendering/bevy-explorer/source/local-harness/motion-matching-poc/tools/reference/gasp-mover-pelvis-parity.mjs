import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {gaspAlignLegBone,gaspDampPelvis,gaspPelvisTarget} from '../../references/gasp-mover/foot-placement.ts'
import {cross,dot,length,sub,unit} from '../../references/itsashn-math.ts'

const paths=process.argv.slice(2)
assert(paths.length,'Pass rig-instrumented Unreal takes')
for(const path of paths){
  const rows=(await readFile(path,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
    .filter(row=>row.type==='frame' && row.footRig?.work)
  assert(rows.length>60)
  const keys=Object.keys(rows[0].footRig.work)
  const register=(suffix,count)=>{
    const matches=keys.filter(key=>key.endsWith(`____${suffix}`))
    assert.equal(matches.length,count,suffix)
    return matches
  }
  const hips=register('Clamp_Pelvis_Offset_GetTransform_Transform',2)
  const reach=register('Clamp_Pelvis_Offset_RigVMFunction_MathVectorLength_Result',2)
  const [pose]=register('Update_Pelvis_Control_Subtract_B',1)
  const [targetDelta]=register('Update_Pelvis_Control_Subtract_Result',1)
  let targetMax=0,dampMax=0,axisMax=0,steps=0,clamps=0
  for(let i=1;i<rows.length;i++){
    const {dt,footRig:{work,variables,controlsComponent:controls}}=rows[i]
    if(!work[pose]||!work[targetDelta])continue
    const pelvis=work[pose]
    const legs=['l','r'].map((side,leg)=>{
      const legLength=variables[leg===0?'LeftLegLength':'RightLegLength']
      const maximumReach=Math.max(work[reach[leg]],legLength*variables['Hyper Extension Limit Factor'])
      return {hip:work[hips[leg]].slice(0,3),ankleGoal:controls[`foot_${side}_ctrl`].slice(0,3),
        animatedToe:controls[`animated_toe_target_${side}_ctrl`].slice(0,3),
        targetToe:controls[`toe_${side}_ctrl`].slice(0,3),maximumReach}
    })
    const unclamped=gaspPelvisTarget(pelvis,controls.animated_pelvis_ctrl.slice(0,3),
      legs.map(leg=>({...leg,maximumReach:Infinity})))
    const target=gaspPelvisTarget(pelvis,controls.animated_pelvis_ctrl.slice(0,3),legs)
    const offset=sub(target,pelvis)
    if(length(sub(target,unclamped))>1e-5)clamps++
    targetMax=Math.max(targetMax,length(sub(offset,work[targetDelta])))
    const previous=rows[i-1].footRig.variables['Pelvis Offset']
    const damped=gaspDampPelvis(previous,offset,dt,variables['Pelvis Smoothing Time'])
    dampMax=Math.max(dampMax,length(sub(damped,variables['Pelvis Offset'])))
    for(const side of ['l','r']){
      const [thigh,calf,foot]=['thigh','calf','foot'].map(bone=>rows[i].joints[`${bone}_${side}`])
      const upper=unit(sub(calf,thigh)),lower=unit(sub(foot,calf)),plane=unit(cross(upper,lower))
      if(length(plane)<.99)continue
      for(const [bone,direction] of [[thigh,upper],[calf,lower]]){
        const q=gaspAlignLegBone([0,0,0,1],direction,plane,side==='r')
        const cosine=Math.abs(dot([...q.slice(0,3)],bone.slice(3,6))+q[3]*bone[6])
        axisMax=Math.max(axisMax,Math.acos(Math.min(1,cosine))*360/Math.PI)
      }
    }
    steps++
  }
  console.log(JSON.stringify({path,steps,clamps,targetMaxCm:targetMax,dampedMaxCm:dampMax,axisMaxDeg:axisMax}))
  assert(steps>60 && targetMax<.001 && dampMax<.001 && axisMax<.04,'Native pelvis control or solved leg axes deviate')
}
