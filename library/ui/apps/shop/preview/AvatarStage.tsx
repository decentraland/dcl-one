// The avatar in the wearable-preview iframe, for the fitting room and outfit pages, as decentraland.org's Shop draws them. Renderer order: Bevy (`shop-bevy-avatar-preview`), then Unity (`unity-wearable-preview`), else Babylon. A renderer that fails or stays silent is not asked again for this stage's life. Covered until the preview has drawn what it was last sent.

import { useState, type ReactNode } from 'react'
import { frameRenderer, rendererOptions } from '../../../../shop/detail/lib/frameRenderer'
import PreviewFrame, {
  previewBase,
  UNITY_LOAD_TIMEOUT_MS,
  type PreviewFrameOptions
} from './PreviewFrame'

export type AvatarStageProps = {
  device: 'none' | 'full' | 'lite' | null
  unityFlag: boolean | null
  bevyFlag: boolean | null
  options: Omit<PreviewFrameOptions, 'unity' | 'bevy' | 'unityMode'>
  unityMode?: 'builder' | 'marketplace'
  cover?: ReactNode
  unavailable?: ReactNode
}

export function AvatarStage({
  device,
  unityFlag,
  bevyFlag,
  options,
  unityMode = 'builder',
  cover = null,
  unavailable
}: AvatarStageProps) {
  const full = device === 'full'
  // A renderer failing sends the stage to the next one for the rest of its life.
  const [bevyFailed, setBevyFailed] = useState(false)
  const [unityFailed, setUnityFailed] = useState(false)

  const renderer =
    device === null || device === 'none'
      ? null
      : frameRenderer(
          full,
          { bevy: bevyFlag, unity: unityFlag },
          { bevy: bevyFailed, unity: unityFailed }
        )
  const settled = renderer !== null
  // The renderer and its mode are read once, from the mount URL: a new one is a new frame, drawn again from the start.
  const frame = `${renderer === 'babylon' || renderer === null ? 'babylon' : `${renderer}:${unityMode}`}|${previewBase(options.urns)}`
  const scene = `${frame}|${JSON.stringify(options)}`
  // The drawn-or-failed state belongs to this visit: returning to these options starts over, covered and mounted, so no frame shows the last answer.
  const [visit, setVisit] = useState({ scene, drawn: false, failed: false })
  const current = visit.scene === scene ? visit : { scene, drawn: false, failed: false }
  if (current !== visit) setVisit(current)
  const answer = (change: { drawn: true } | { failed: true }) =>
    setVisit((v) => (v.scene === scene ? { ...v, ...change } : v))
  // A Babylon failure keeps the stage down for this visit only: the next change tries again.
  const mounted = settled && !current.failed
  const ready = mounted && current.drawn

  if (device === 'none') return <>{unavailable ?? cover}</>
  return (
    <>
      {mounted && renderer ? (
        <PreviewFrame
          key={frame}
          options={{ ...options, ...rendererOptions(renderer, unityMode) }}
          loadTimeoutMs={renderer === 'babylon' ? undefined : UNITY_LOAD_TIMEOUT_MS}
          onLoad={() => answer({ drawn: true })}
          // A fresh iframe has drawn nothing yet, even for the same items (Unity booting again).
          onReplaced={() => setVisit((v) => (v.scene === scene ? { ...v, drawn: false } : v))}
          onError={() =>
            renderer === 'bevy'
              ? setBevyFailed(true)
              : renderer === 'unity'
                ? setUnityFailed(true)
                : answer({ failed: true })
          }
        />
      ) : null}
      {ready ? null : settled && !mounted ? (unavailable ?? cover) : cover}
    </>
  )
}
