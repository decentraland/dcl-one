import {createGaspBlendStack, type GaspBlendOptions} from './blend.ts'
import {composeGaspWorldPose, createGaspClipLibrary, type GaspClipManifest} from './clip-library.ts'
import type {ChooserSelection} from './pose-chooser.ts'
import type {PoseVector} from './pose-query.ts'
import type {GaspRootMotionLayer} from './root-motion.ts'

const flat:PoseVector = [0,0,0]

interface GaspPlaybackOptions extends Omit<GaspBlendOptions, 'boneCount'> {
  /** Authored UE time-profile scales, in the exported skeleton order. */
  profiles: Readonly<Record<string, readonly number[]>>
}

export function createGaspMoverPlayback(
  manifest: Readonly<GaspClipManifest>,
  bytes: Uint8Array,
  options: Readonly<GaspPlaybackOptions>,
) {
  const library = createGaspClipLibrary(manifest, bytes)
  const stack = createGaspBlendStack<string>({...options,boneCount:manifest.bones.length})
  const localPose = new Float32Array(manifest.bones.length * 7)
  const componentPose = new Float32Array(localPose.length)
  let samples=new WeakMap<Readonly<GaspRootMotionLayer>,{frame:number,pose:Float32Array}>()
  let frame=0
  const identity = [0,0,0,0,0,0,1] as const
  let startTime = 0, curves = ''

  function reset() {
    stack.reset()
    startTime = 0
    curves = ''
    samples=new WeakMap()
    frame=0
  }

  function play(selection: Readonly<ChooserSelection>) {
    const {path, phaseSeconds, blendParameters, loop, settings} = selection
    const active = stack.layers[0]
    const curveSignature = JSON.stringify(settings.curves ?? [])
    const forceSeek = settings.rate === 0 && Math.abs(startTime - phaseSeconds) > settings.phaseTolerance
    const differs = !active || active.asset !== path || active.mirror !== settings.mirror
    const source = library.clips.get(path) ?? library.flatSamples.get(path)
    if (!source || settings.mirror || blendParameters.some(value=>value!==0)) {
      throw new Error('Unsupported GASP Mover playback asset ' + path)
    }
    if (settings.inertial || settings.curves?.length) throw new Error('Unsupported GASP Mover inertial or curve override ' + path)
    const playbackRate = settings.rate * source.rate
    if (differs || settings.forceBlend || forceSeek || curves !== curveSignature) {
      const profile = settings.blendProfile && options.profiles[settings.blendProfile]
      if (settings.blendProfile && !profile) throw new Error('Missing GASP Blend Profile ' + settings.blendProfile)
      const curve = settings.blendOption === 'Linear' ? 'linear' :
        settings.blendOption === 'QuadraticInOut' ? 'quadratic-in-out' : undefined
      if (!curve) throw new Error('Unsupported GASP blend option ' + settings.blendOption)
      stack.blendTo({asset:path, phase:phaseSeconds, clipSeconds:source.duration,
        rate:playbackRate, mirror:settings.mirror, loop, seconds:settings.blendTime, curve,
        floatPhase:library.clips.has(path),
        boneSeconds:profile ? Float32Array.from(profile, scale => scale * settings.blendTime) : undefined})
      startTime = phaseSeconds
      curves = curveSignature
    } else {
      stack.setRate(playbackRate)
    }
  }

  function advanceTime(dt: number) {
    stack.advance(dt)
    frame++
  }

  function sampleLayer(layer:Readonly<GaspRootMotionLayer>) {
    let sample=samples.get(layer)
    if(!sample){
      sample={frame:-1,pose:new Float32Array(localPose.length)}
      samples.set(layer,sample)
    }
    if(sample.frame!==frame){
      library.sample({asset:layer.asset,phase:layer.phase,mirror:layer.mirror},sample.pose)
      sample.frame=frame
    }
    return sample.pose
  }

  function compose() {
    return stack.compose((layer,into)=>into.set(sampleLayer(layer)),localPose)
  }

  function composeComponent() {
    composeGaspWorldPose(localPose, manifest.parents, identity, componentPose)
  }

  return {reset, play, advanceTime, sampleLayer, compose, composeComponent, localPose, componentPose,
    updateRates:stack.updateRates,
    get layers() {return stack.layers},
    get playing() {
      const layer=stack.layers[0]
      return layer && {path:layer.asset,phaseSeconds:layer.phase,mirror:layer.mirror,blendParameters:flat}
    }}
}
