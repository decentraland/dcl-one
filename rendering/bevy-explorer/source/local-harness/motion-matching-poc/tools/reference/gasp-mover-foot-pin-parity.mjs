import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {add,mul,rotate} from '../../references/itsashn-math.ts'
import {createGaspPlanarFootPin} from '../../references/gasp-mover/foot-pin.ts'

const paths=process.argv.slice(2).filter(arg=>!arg.startsWith('--'))
assert(paths.length,'Pass one or more complete stock Control Rig traces')
const xyz=(model,component)=>add(model.slice(0,3),rotate(model.slice(3,7),component.slice(0,3)))
const yaw=(model,component)=>{
  const side=rotate(mul(model.slice(3,7),component.slice(3,7)),[0,0,1])
  return Math.atan2(side[1],side[0])
}
let fail=false
for(const path of paths){
  const rows=(await readFile(path,'utf8')).trim().split(/\r?\n/).map(JSON.parse).filter(row=>row.type==='frame')
  assert(rows.length>120 && rows.every(row=>row.footRig?.variables),'Missing native Control Rig data')
  const values=rows[0].footRig.variables
  const settings={contactThreshold:values.FootContactLockThreshold,blendOutSeconds:values.PinBlendOutSmoothingTime,
    radiusCm:values.MaxFootPinRadius,maxYawRadians:values.PinYawLimitDegrees*Math.PI/180}
  const metrics={}
  for(const [suffix,side] of [['l','Left'],['r','Right']]){
    const pin=createGaspPlanarFootPin(settings)
    let maxPosition=0,maxWeight=0,lockMismatches=0,firstMismatch,firstPositionMismatch,contactSamples=0
    for (const row of rows) {
      const {variables,controlsComponent,inputCurves}=row.footRig
      const name='animated_toe_target_'+suffix+'_ctrl'
      const animated=controlsComponent[name]
      const target=controlsComponent['calculated_toe_target_'+suffix+'_ctrl']
      assert(animated && target,'Missing native toe targets')
      const point=xyz(row.meshWorld,animated), expected=xyz(row.meshWorld,target)
      const contact=inputCurves['contact_'+suffix]
      const predicted=pin.step({x:point[0],y:point[1],z:point[2],yaw:yaw(row.meshWorld,animated)},
        contact,variables['Enable Foot Pinning'],row.dt)
      contactSamples+=Number(contact>=settings.contactThreshold)
      const position=Math.hypot(expected[0]-predicted.x,expected[1]-predicted.y,expected[2]-predicted.z)
      const weight=Math.abs(variables[side+'PinWeight']-pin.weight)
      maxPosition=Math.max(maxPosition,position)
      maxWeight=Math.max(maxWeight,weight)
      if(position>.05)firstPositionMismatch??={tick:row.tick,position,contact,locked:pin.locked,weight:pin.weight}
      if(variables[side+'FootPinned']!==pin.locked || weight>1e-5){
        lockMismatches+=Number(variables[side+'FootPinned']!==pin.locked)
        firstMismatch??={tick:row.tick,nativeLocked:variables[side+'FootPinned'],locked:pin.locked,
          nativeWeight:variables[side+'PinWeight'],weight:pin.weight,contact}
      }
    }
    assert(contactSamples>5,'Trace did not exercise the pin')
    metrics[suffix]={contactSamples,maxPositionCm:maxPosition,maxWeight,lockMismatches,firstMismatch,firstPositionMismatch}
    fail||=maxPosition>.05 || maxWeight>1e-5 || lockMismatches>0
  }
  console.log(JSON.stringify({path,settings,frames:rows.length,metrics}))
}
if(fail&&process.argv.includes('--verify'))process.exitCode=1
