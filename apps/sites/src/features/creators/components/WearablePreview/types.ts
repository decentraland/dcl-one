import type {
  BodyShape,
  EmoteWithBlobs,
  IPreviewController,
  PreviewEmote,
  PreviewProjection,
  PreviewRenderer,
  PreviewUnityMode,
  WearableWithBlobs
} from '@dcl/schemas'

export type WearablePreviewController = {
  emote: Pick<
    IPreviewController['emote'],
    'events' | 'getLength' | 'goTo' | 'play' | 'pause' | 'stop' | 'hasSound' | 'enableSound' | 'disableSound'
  >
  scene: Pick<IPreviewController['scene'], 'getScreenshot' | 'getMetrics' | 'changeZoom' | 'panCamera'>
  physics: Pick<IPreviewController['physics'], 'setSpringBonesParams'>
}

export type WearablePreviewProps = {
  id: string
  blob?: WearableWithBlobs | EmoteWithBlobs
  profile?: string
  bodyShape?: BodyShape
  skin?: string
  eyes?: string
  hair?: string
  urns?: string[]
  emote?: PreviewEmote
  projection?: PreviewProjection
  zoom?: number
  wheelZoom?: number
  wheelStart?: number
  disableBackground?: boolean
  disableAutoRotate?: boolean
  disableFace?: boolean
  disableDefaultWearables?: boolean
  disableDefaultEmotes?: boolean
  unity?: boolean
  unityMode?: PreviewUnityMode
  dev?: boolean
  onLoad?: (renderer?: PreviewRenderer) => void
  onError?: (error: Error) => void
  onUpdate?: () => void
}

type ControlsProps = {
  previewId: string
  /** Share the page's controller: a second one drops the requests the first has in flight. */
  controller?: WearablePreviewController
  className?: string
}

export type EmoteControlsProps = ControlsProps & {
  hideFrameInput?: boolean
  hideSoundButton?: boolean
}

export type TranslationControlsProps = ControlsProps & {
  vertical?: boolean
  verticalPosition?: 'left' | 'right'
}
