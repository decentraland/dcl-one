// An avatar dressed in a set of items, in the preview iframe: the fitting room and the outfit pages, as
// decentraland.org's Shop draws them (shop@32377959 FittingRoom, OutfitPreview). The Bevy avatar preview on every device
// with WebGL; Unity only once Bevy failed, with the `unity-wearable-preview` flag on and a full device. A renderer that
// fails to start or stays silent is not asked for again for the rest of the stage's life; one that errors after its
// frame has drawn is not asked again for those options only. Where neither can draw the stage shows its still image.
// Covered until the preview has drawn what it was last sent.

import { useState, type ReactNode } from 'react'
import {
  frameRenderer,
  rendererOptions,
  type PreviewDeviceState
} from '../../../../shop/detail/lib/frameRenderer'
import PreviewFrame, {
  previewBase,
  UNITY_LOAD_TIMEOUT_MS,
  type PreviewFrameOptions
} from './PreviewFrame'

export type AvatarStageProps = {
  /** What the page knows of the device; null until it has read it on the client. */
  device: PreviewDeviceState | null
  unityFlag: boolean | null
  /** What to draw. The renderer is the stage's to pick. */
  options: Omit<PreviewFrameOptions, 'unity' | 'bevy' | 'unityMode'>
  /** Unity's mode, and Bevy's: `builder`, the default, draws a mannequin in exactly these items. */
  unityMode?: 'builder' | 'marketplace'
  /** Over the stage until the preview has drawn what it was last sent. */
  cover?: ReactNode
  /** In the preview's place when it cannot draw: no WebGL, or every renderer failed. The cover when absent. */
  unavailable?: ReactNode
}

export function AvatarStage({
  device,
  unityFlag,
  options,
  unityMode = 'builder',
  cover = null,
  unavailable
}: AvatarStageProps) {
  // A renderer failing sends the stage to the next one for the rest of its life.
  const [bevyFailed, setBevyFailed] = useState(false)
  const [unityFailed, setUnityFailed] = useState(false)
  // An error from a frame that has drawn is about the options it was last sent (a wearable that did not resolve): they
  // stay without Bevy, and the next change of options asks again.
  const optionsKey = `${unityMode}|${JSON.stringify(options)}`
  const [erroredOptions, setErroredOptions] = useState<string | null>(null)
  // The frame (renderer and preview origin) that has drawn at least once: its later errors are not failures to start.
  const [drewFrame, setDrewFrame] = useState<string | null>(null)

  const renderer =
    device === null
      ? null
      : frameRenderer(device, unityFlag, {
          bevy: bevyFailed || erroredOptions === optionsKey,
          unity: unityFailed
        })
  const settled = renderer !== null
  // The renderer and its mode are read once, from the mount URL: a new one is a new frame, drawn again from the start.
  const drawing = renderer === 'bevy' || renderer === 'unity' ? renderer : null
  const frame = `${drawing ? `${drawing}:${unityMode}` : 'none'}|${previewBase(options.urns)}`
  const scene = `${frame}|${JSON.stringify(options)}`
  // Whether the preview has drawn belongs to this visit to these options: coming back to options drawn before starts
  // over, covered and mounted. Reset during render, so no frame shows the last visit's answer.
  const [visit, setVisit] = useState({ scene, drawn: false })
  const current = visit.scene === scene ? visit : { scene, drawn: false }
  if (current !== visit) setVisit(current)
  const mounted = drawing !== null
  const ready = mounted && current.drawn

  return (
    <>
      {drawing ? (
        <PreviewFrame
          key={frame}
          options={{ ...options, ...rendererOptions(drawing, unityMode) }}
          loadTimeoutMs={UNITY_LOAD_TIMEOUT_MS}
          onLoad={() => {
            setDrewFrame(frame)
            setVisit((v) => (v.scene === scene ? { ...v, drawn: true } : v))
          }}
          // A fresh iframe has drawn nothing yet, even for the same items (a renderer booting again).
          onReplaced={() => setVisit((v) => (v.scene === scene ? { ...v, drawn: false } : v))}
          onError={() => {
            if (drawing === 'bevy') {
              if (drewFrame === frame) setErroredOptions(optionsKey)
              else setBevyFailed(true)
            } else setUnityFailed(true)
          }}
        />
      ) : null}
      {ready ? null : settled && !mounted ? (unavailable ?? cover) : cover}
    </>
  )
}
