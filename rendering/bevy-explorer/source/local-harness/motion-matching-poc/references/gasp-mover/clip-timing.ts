import {gaspBlendAlpha} from './blend.ts'
import type {GaspClipManifest} from './clip-library.ts'
import type {GaspRootMotionTiming} from './root-motion.ts'
import {sampleGaspRichCurve,type GaspRichCurveKey} from './curves.ts'

export type GaspNotify = {
  name: string
  time: number
  duration: number
  condition?: string
  destination?: string
  gait?: string
  unresolvedEarlyTransition?: boolean
}
export type GaspClipTiming = Readonly<Record<string, GaspRootMotionTiming & {
  phaseCurve: readonly GaspRichCurveKey[]
  notifies: readonly GaspNotify[]
}>>

type Layer = {
  asset: string
  phase: number
  elapsed: number
  seconds: number
  delay: number
  curve: Parameters<typeof gaspBlendAlpha>[3]
  boneSeconds?: Readonly<Float32Array>
}

export function createGaspClipTiming(meta: Readonly<GaspClipManifest>, timing: GaspClipTiming) {
  const aliases = new Map<string,string>()
  const curveBone = new Map([['contact_l',meta.bones.indexOf('ball_l')],['contact_r',meta.bones.indexOf('ball_r')]])
  for (const space of meta.blendSpaces) {
    const center=space.samples.find(sample=>sample.position.every(value=>value===0))
    if (center) aliases.set(space.path,center.path)
  }
  const clip = (path:string) => timing[aliases.get(path)??path]
  const keysFor=(path:string,name:string)=>{
    const data=clip(path), key=name.toLowerCase()
    return data?.curves?.[key]??(key==='phase'?data?.phaseCurve:undefined)
  }

  function curve(path:string, phase:number, name:string) {
    return sampleGaspRichCurve(keysFor(path,name),phase)
  }

  function blendedCurve(layers:readonly Layer[], name:string) {
    let result=0, residual=1
    const bone=curveBone.get(name.toLowerCase())??0
    for (const [index,layer] of layers.entries()) {
      const weight=index===layers.length-1 ? 1 :
        gaspBlendAlpha(layer.elapsed,layer.boneSeconds?.[bone]??layer.seconds,layer.delay,layer.curve)
      result+=curve(layer.asset,layer.phase,name)*residual*weight
      residual*=1-weight
    }
    return result
  }

  function activeNotifies(path:string,phase:number) {
    return (clip(path)?.notifies??[]).filter(event=>event.name==='BP_NotifyState_EarlyTransition_C' &&
      phase>=event.time && phase<event.time+event.duration)
  }

  return {curve,blendedCurve,activeNotifies,hasCurve:(path:string,name:string)=>Boolean(keysFor(path,name)?.length)}
}
