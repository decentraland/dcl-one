import { useLayoutEffect, useState } from 'react'
import {
  avatarShape as profileShape,
  BASE_MALE,
  itemShapes,
  type BodyShapeUrn
} from '../../../../shop/detail/lib/bodyShape'
import type { CatalogItem } from '../../../../shop/discovery/lib/catalogItem'
import {
  frameRenderer,
  type FrameRenderer,
  rendererOptions,
  type PreviewDeviceState
} from '../../../../shop/detail/lib/frameRenderer'
import PreviewFrame, {
  previewBase,
  UNITY_LOAD_TIMEOUT_MS,
  type PreviewFrameOptions,
  type PreviewRendererName
} from './PreviewFrame'
import styles from './PreviewFrame.module.css'
import { PreviewSurface } from './PreviewControls'

type WebItemPreviewProps = {
  card?: boolean
  item: CatalogItem
  urn: string | null
  avatarShape: BodyShapeUrn | null
  /** What the page knows of the device; null until it has read it on the client. */
  device: PreviewDeviceState | null
  show3d: boolean
  onShow: () => void
  account: string | null
  ownBody?: string | null
  profileLoading: boolean
  unityFlag: boolean | null
  /** Told when a renderer failed and the preview moved on from it. */
  onRendererFailed?: (renderer: FrameRenderer) => void
}
// The web preview, as decentraland.org's Shop draws it (shop@3a322cf9 ItemPreview): the shopper's own avatar when it
// can wear the item, otherwise a default one of a shape the item fits; the item alone in the item view; an emote on the
// avatar. The Bevy avatar preview on every device with WebGL; the Unity renderer only once Bevy failed, with the
// `unity-wearable-preview` flag on and a full device; where neither can draw, the item's thumbnail with its unavailable
// note. Figma's view toggle: Bevy draws it itself (rendering/avatar-preview), so a wearable keeps Bevy's controls; the
// page draws it over Unity (and over Babylon, Unity's own fallback), and mounts Unity with `hideControls` so its own
// switcher stays hidden. An emote keeps Unity's and Bevy's controls, its playback among them; the page's playbar is
// Babylon's.
export function WebItemPreview({
  card = false,
  item,
  urn,
  avatarShape,
  device,
  show3d,
  onShow,
  account,
  ownBody,
  profileLoading,
  unityFlag,
  onRendererFailed
}: WebItemPreviewProps) {
  const [view, setView] = useState<'avatar' | 'item'>('avatar')
  // What the preview reported, each for the frame and scene it reported it on: a new frame or scene starts loading.
  const [drawn, setDrawn] = useState<{ scene: string; by: PreviewRendererName } | null>(null)
  const [unityFailed, setUnityFailed] = useState(false)
  const [bevyFailed, setBevyFailed] = useState(false)
  const [generation, setGeneration] = useState(0)
  // A new item starts with a clean slate. Reset during render, so no frame shows the last item's failure.
  const [seenUrn, setSeenUrn] = useState(urn)
  if (seenUrn !== urn) {
    setSeenUrn(urn)
    setView('avatar')
    setUnityFailed(false)
    setBevyFailed(false)
  }
  const [replay, setReplay] = useState(0)
  // Frames the PreviewFrame replaced in place (Unity or Bevy booting again on the same scene): only the surface's reveal
  // ceiling reads it, so a replacement covers its own load.
  const [replaced, setReplaced] = useState(0)
  const canPreview = !!urn && item.category !== 'ens'
  const isEmote = item.category === 'emote'
  const wanted = canPreview && show3d
  const ownShape = ownBody ? profileShape({ avatar: { bodyShape: ownBody } }) : null
  const shopperShape = avatarShape ?? ownShape
  const shapes = itemShapes(item)
  const body =
    shopperShape && shapes.includes(shopperShape) ? shopperShape : (shapes[0] ?? BASE_MALE)
  const mismatch = !isEmote && !!shopperShape && !shapes.includes(shopperShape)
  const wearsOwn = !!ownShape && (isEmote || shapes.includes(ownShape))
  const itemAlone = !isEmote && view === 'item'
  // Mounted once with its final avatar, so the preview never loads a default and then the shopper's. Bevy does not wait
  // for the flag or the device probe.
  const drawWith =
    device === null
      ? null
      : frameRenderer(device, unityFlag, { bevy: bevyFailed, unity: unityFailed })
  const drawing = drawWith === 'bevy' || drawWith === 'unity' ? drawWith : null
  const settled = !(account && profileLoading) && drawWith !== null

  // A frame is mounted per renderer, preview origin, shopper and retry; a new item or view reloads its scene in place.
  const frame = [
    drawing ?? 'none',
    previewBase(urn ? [urn] : []),
    account ?? '',
    generation
  ].join('|')
  const scene = `${frame}|${urn}|${itemAlone ? 'item' : 'avatar'}`
  // Neither renderer can draw: the still image, as for a frame that failed.
  const failed = drawWith === 'none'
  const status: 'loading' | 'ready' | 'error' = failed
    ? 'error'
    : drawn?.scene === scene
      ? 'ready'
      : 'loading'
  const drawnBy = drawn?.scene === scene ? drawn.by : undefined
  const mounted = wanted && settled && drawing !== null

  // What a retired or replaced frame drew is not the next one's, even when the next one comes back under the same key.
  useLayoutEffect(() => {
    setDrawn(null)
  }, [mounted, frame])

  // The page's item view (its toggle, over Unity and Babylon; Bevy picks its own, and each item opens on the avatar). Unity
  // draws it itself from `type`, with the avatar's body shape and skin, so its item view only turns `type` to the item and
  // keeps the avatar's options: it could not unset them anyway, as it applies an update key by key (PreviewFrame mounts it
  // again for an unset one). The page never asks for Babylon itself, so its item view always keeps the avatar's options.
  const options: PreviewFrameOptions = {
    urns: urn ? [urn] : [],
    profile: wearsOwn ? account! : 'default',
    bodyShape: wearsOwn ? undefined : body,
    type: isEmote ? undefined : itemAlone ? 'wearable' : 'avatar',
    // The card and detail keep the same pose so the shopper can compare outfits and open a card mid-load.
    emote: isEmote ? undefined : drawing === 'bevy' ? 'idle' : 'fashion',
    disableBackground: true,
    // An emote's closer framing. Not for Bevy, which hides its own controls (its emote playback among them) wherever the
    // page frames the view itself, and the page's playbar is Babylon's only.
    wheelZoom: isEmote && drawing !== 'bevy' ? 1.5 : undefined,
    wheelStart: isEmote && drawing !== 'bevy' ? 100 : undefined,
    hideControls: !isEmote && drawing === 'unity' ? true : undefined,
    ...(drawing ? rendererOptions(drawing, 'marketplace') : {})
  }
  const ready = status === 'ready'

  if (card) {
    if (!mounted || drawing !== 'bevy') return null
    return (
      <span className={styles.card} inert aria-hidden="true" data-card-preview={status}>
        <PreviewFrame
          card
          ambient={isEmote}
          detailAccount={account}
          options={options}
          loadTimeoutMs={UNITY_LOAD_TIMEOUT_MS}
          onLoad={() => setDrawn({ scene, by: 'bevy' })}
          onReplaced={() => setDrawn(null)}
          onError={() => {
            setBevyFailed(true)
            onRendererFailed?.('bevy')
          }}
        />
      </span>
    )
  }

  return (
    <PreviewSurface
      name={item.name}
      status={show3d ? status : 'thumbnail'}
      thumbnail={!mounted || !ready || drawnBy === 'bevy' ? item.thumbnail : undefined}
      overlay={mounted}
      loading={mounted && status === 'loading' && !item.thumbnail}
      unavailable={show3d && failed}
      view={ready && !isEmote && drawnBy !== 'bevy' ? { current: view, select: setView } : undefined}
      emote={ready && drawnBy === 'babylon' && isEmote ? { replay, play: () => setReplay((n) => n + 1) } : undefined}
      show={!show3d && canPreview && device?.webgl ? onShow : undefined}
      shapeNote={mismatch && !itemAlone ? body : undefined}
      renderer={drawnBy}
      loadKey={`${scene}|${replaced}`}
    >
      {mounted && drawing ? (
        <PreviewFrame
          key={frame}
          detailAccount={account}
          options={options}
          replay={replay}
          loadTimeoutMs={UNITY_LOAD_TIMEOUT_MS}
          onLoad={(by) => setDrawn({ scene, by: by ?? drawing })}
          // A fresh iframe has drawn nothing yet, even for the same scene (a renderer booting again).
          onReplaced={() => {
            setDrawn(null)
            setReplaced((n) => n + 1)
          }}
          onError={() => {
            // The item alone failed where the avatar had drawn: back to the avatar, in a fresh frame. Before the
            // renderer: a preview that asked for Unity and drew with Babylon got this far on Babylon.
            if (itemAlone) {
              setView('avatar')
              setGeneration((n) => n + 1)
            } else if (drawing === 'bevy') {
              setBevyFailed(true)
              onRendererFailed?.('bevy')
            } else {
              setUnityFailed(true)
              onRendererFailed?.('unity')
            }
          }}
        />
      ) : null}
    </PreviewSurface>
  )
}
