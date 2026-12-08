import { useEffect, useMemo, useRef, useState } from 'react'
import { PreviewProjection, PreviewRenderer } from '@dcl/schemas'
import { WearablePreview, createWearablePreviewController } from '../WearablePreview'
import { usePreviewRenderer } from '../../hooks/usePreviewRenderer'
import { track } from '@/data/lib/creators/analytics'
import { captureError } from '@/data/lib/creators/monitoring'
import { ItemType, hasEmptyModelMetrics, type ItemMetrics } from '@/data/lib/creators/items'
import {
  isPreviewEmpty,
  retryWhilePreviewReloads,
  toEmoteWithBlobs,
  toWearableWithBlobs
} from '@/data/lib/creators/preview'
import { renderPosedThumbnail } from '@/data/lib/creators/renderPosedThumbnail'
import { getThumbnailPose, isAutoThumbnailStale } from '@/data/lib/creators/thumbnailPose'
import type { PreviewDraft, PreviewResult } from '@/data/lib/creators/draftPreview'
import styles from './ItemDraftModal.module.css'

const PREVIEW_ID = 'draft-processor'
const THUMBNAIL_SIZE = 1024
// A controller call against a scene being replaced throws; a few attempts absorb that without hiding a broken file.
const MAX_ATTEMPTS = 4
const RETRY_DELAY_MS = 750
// A Unity scene that never loads wedges the instance, so an overrunning run remounts the iframe once, then fails the draft.
export const BOOT_BUDGET_MS = 45_000
export const RUN_BUDGET_MS = 20_000
export const READ_BUDGET_MS = 75_000

export type PreviewFailure = 'timeout' | 'error'

type Props = {
  draft: PreviewDraft
  flow: 'add_items' | 'item_file_change'
  batchSize?: number
  onResult: (id: string, result: PreviewResult) => void
  onError: (id: string, reason: PreviewFailure) => void
}

type Run = {
  runKey: string
  done: boolean
  busy: boolean
  loadPending: boolean
  attempts: number
  retryTimer: number
  startedAt: number
  mounts: number
}

type LoadPhase = 'idle' | 'update-sent' | 'loaded'

export function DraftProcessor({ draft, flow, batchSize = 1, onResult, onError }: Props) {
  const renderer = usePreviewRenderer()
  const [mountCount, setMountCount] = useState(0)
  const pose = draft.type === ItemType.WEARABLE ? getThumbnailPose(draft.category) : null
  const runKey = `${draft.id}:${pose ?? ''}`
  const runRef = useRef<Run>({
    runKey: '',
    done: false,
    busy: false,
    loadPending: false,
    attempts: 0,
    retryTimer: 0,
    startedAt: 0,
    mounts: 1
  })

  if (runRef.current.runKey !== runKey) {
    const previous = runRef.current
    window.clearTimeout(previous.retryTimer)
    runRef.current = {
      runKey,
      done: false,
      busy: false,
      loadPending: false,
      attempts: 0,
      retryTimer: 0,
      startedAt: performance.now(),
      mounts: previous.runKey.startsWith(`${draft.id}:`) ? previous.mounts : 1
    }
  }

  const isEmote = draft.type === ItemType.EMOTE
  const iframeKey = `${isEmote ? 'emote' : 'wearable'}-${mountCount}`
  const bootedRef = useRef({ iframeKey: '', booted: false })
  if (bootedRef.current.iframeKey !== iframeKey) bootedRef.current = { iframeKey, booted: false }

  const report = (run: Run, outcome: 'ok' | PreviewFailure) => {
    track('bd_item_preview_processed', {
      flow,
      renderer: renderer ?? null,
      item_type: draft.type,
      outcome,
      duration_ms: Math.round(performance.now() - run.startedAt),
      attempts: run.mounts,
      batch_size: batchSize
    })
  }

  const fail = (run: Run, reason: PreviewFailure) => {
    run.done = true
    window.clearTimeout(run.retryTimer)
    report(run, reason)
    onError(draft.id, reason)
  }

  // The iframe is kept across drafts, so a new model travels as an UPDATE message. Until it is out, any LOAD belongs to the previous scene.
  const loadRef = useRef<{ draftId: string; phase: LoadPhase }>({ draftId: '', phase: 'idle' })
  if (loadRef.current.draftId !== draft.id) {
    loadRef.current = { draftId: draft.id, phase: 'idle' }
  }

  const watchdogRef = useRef(0)
  const armWatchdog = (budget: number) => {
    window.clearTimeout(watchdogRef.current)
    const run = runRef.current
    watchdogRef.current = window.setTimeout(() => {
      if (runRef.current !== run || run.done) return
      if (run.mounts > 1) {
        captureError(new Error('The preview did not process the model in time'), {
          flow,
          step: 'preview_timeout',
          renderer,
          itemType: draft.type
        })
        fail(run, 'timeout')
        setMountCount(count => count + 1)
        return
      }
      window.clearTimeout(run.retryTimer)
      runRef.current = {
        ...run,
        busy: false,
        loadPending: false,
        attempts: 0,
        retryTimer: 0,
        mounts: run.mounts + 1
      }
      loadRef.current = { draftId: draft.id, phase: 'idle' }
      setMountCount(count => count + 1)
    }, budget)
  }

  const attempt = () => {
    const run = runRef.current
    if (run.done) return
    if (run.busy) {
      run.loadPending = true
      return
    }
    run.busy = true

    void (async () => {
      try {
        const controller = createWearablePreviewController(PREVIEW_ID)

        if (draft.type === ItemType.EMOTE) {
          const length = await controller.emote.getLength()
          if (length > 0) {
            await controller.emote.goTo(Math.floor(Math.random() * length))
          }
        }

        const screenshot = () =>
          retryWhilePreviewReloads(() => controller.scene.getScreenshot(THUMBNAIL_SIZE, THUMBNAIL_SIZE))
        // The initial model-less render's LOAD can land after the UPDATE; metrics read from that empty scene are not a failure.
        const metrics: ItemMetrics | null =
          draft.type === ItemType.WEARABLE
            ? await retryWhilePreviewReloads(() => controller.scene.getMetrics()).catch((error: unknown) => {
                if (isPreviewEmpty(error)) return null
                throw error
              })
            : (draft.metrics ?? {})
        if (!metrics || (draft.type === ItemType.WEARABLE && hasEmptyModelMetrics(metrics))) return

        const result: PreviewResult = { metrics, thumbnail: null, thumbnailCategory: draft.category }
        if (!draft.thumbnail || isAutoThumbnailStale(draft)) {
          result.thumbnail = pose
            ? await renderPosedThumbnail(draft.contents, draft.model, pose).catch((error: unknown) => {
                console.warn('Posed thumbnail render failed, falling back to preview screenshot', error)
                return screenshot()
              })
            : await screenshot()
        }

        if (runRef.current !== run || run.done) return
        run.done = true
        report(run, 'ok')
        onResult(draft.id, result)
      } catch (error) {
        if (runRef.current !== run || run.done) return
        run.attempts++
        if (run.attempts >= MAX_ATTEMPTS) {
          console.error('Preview processing failed:', error)
          fail(run, 'error')
          return
        }
        run.retryTimer = window.setTimeout(attempt, RETRY_DELAY_MS)
      } finally {
        run.busy = false
        if (run.loadPending && runRef.current === run && !run.done) {
          run.loadPending = false
          attempt()
        }
      }
    })()
  }

  useEffect(() => {
    if (loadRef.current.phase === 'loaded') attempt()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runKey])

  useEffect(() => {
    if (renderer === undefined) return
    armWatchdog(bootedRef.current.booted ? RUN_BUDGET_MS : BOOT_BUDGET_MS)
    return () => window.clearTimeout(watchdogRef.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runKey, iframeKey, renderer])

  const blob = useMemo(
    () => (isEmote ? toEmoteWithBlobs(draft.contents, draft.id) : toWearableWithBlobs(draft.contents, draft.id)),
    [isEmote, draft.contents, draft.id]
  )

  return (
    <div className={styles.hiddenPreview} aria-hidden data-testid="draft-processor">
      {renderer !== undefined && (
        <WearablePreview
          key={iframeKey}
          id={PREVIEW_ID}
          blob={blob}
          unity={renderer === PreviewRenderer.UNITY}
          disableBackground
          disableAutoRotate
          projection={PreviewProjection.ORTHOGRAPHIC}
          {...(isEmote ? { profile: 'default', disableFace: true, disableDefaultWearables: true, skin: '000000' } : {})}
          onUpdate={() => {
            if (loadRef.current.phase === 'idle') loadRef.current.phase = 'update-sent'
          }}
          onLoad={() => {
            // A LOAD before this iframe's UPDATE is its model-less boot scene; only a later one means the model is coming.
            if (loadRef.current.phase === 'idle') return
            bootedRef.current.booted = true
            if (loadRef.current.phase === 'update-sent') armWatchdog(READ_BUDGET_MS)
            loadRef.current.phase = 'loaded'
            attempt()
          }}
          onError={() => {
            const run = runRef.current
            if (run.done || run.busy) return
            run.attempts++
            if (run.attempts >= MAX_ATTEMPTS) {
              fail(run, 'error')
            } else {
              window.clearTimeout(run.retryTimer)
              run.retryTimer = window.setTimeout(attempt, RETRY_DELAY_MS)
            }
          }}
        />
      )}
    </div>
  )
}
