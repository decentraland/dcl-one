
import { dismissToast, showToast } from '../../design'
import type { TextureOptimizationMessage } from '@explorer-core/engine/protocol'

export const TEXTURE_TOAST_KEY = 'texture-optimization'

export function textureToastKey(sceneId: string): string {
  return `${TEXTURE_TOAST_KEY}:${sceneId}`
}

const UNITS = ['KB', 'MB', 'GB']

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`
  let value = bytes
  let unit = ''
  for (const u of UNITS) {
    value /= 1024
    unit = u
    if (value < 1024) break
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${unit}`
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

export type TextureNotice =
  | { kind: 'progress'; text: string }
  | { kind: 'ready'; text: string }
  | { kind: 'failed'; text: string }

export function textureNotice(msg: TextureOptimizationMessage, sawProgress = false): TextureNotice | null | undefined {
  if (!msg.enabled) return null
  switch (msg.state) {
    case 'running':
      return { kind: 'progress', text: `Optimizing textures… ${msg.done} / ${msg.total}` }
    case 'ready': {
      if (msg.replay && !sawProgress) return undefined
      const saved = msg.bytesBefore > 0 ? ` · ${formatBytes(msg.bytesBefore)} → ${formatBytes(msg.bytesAfter)}` : ''
      const kept = msg.failed > 0 ? ` (${plural(msg.failed, 'texture stays', 'textures stay')} PNG)` : ''
      return { kind: 'ready', text: `Textures optimized${saved}${kept} — Reload to see them` }
    }
    case 'failed':
      return {
        kind: 'failed',
        text:
          msg.failed > 0
            ? `${plural(msg.failed, "texture couldn't", "textures couldn't")} be optimized and stay as PNG`
            : "Textures couldn't be optimized; the preview keeps serving the last optimized files"
      }
  }
}

/** How long a progress toast stays with no update. Long enough for one large texture's encode,
 *  during which the CLI has no new count to send. */
export const PROGRESS_STALE_MS = 60_000

const progressShown = new Set<string>()
const staleTimers = new Map<string, ReturnType<typeof setTimeout>>()

function forgetProgress(sceneId: string): void {
  const timer = staleTimers.get(sceneId)
  if (timer != null) clearTimeout(timer)
  staleTimers.delete(sceneId)
  progressShown.delete(sceneId)
}

export function showTextureOptimization(msg: TextureOptimizationMessage, reload: (scene: string) => void): void {
  const key = textureToastKey(msg.sceneId)
  const notice = textureNotice(msg, progressShown.has(msg.sceneId))
  if (notice === undefined) return
  forgetProgress(msg.sceneId)
  if (notice?.kind === 'progress') {
    progressShown.add(msg.sceneId)
    staleTimers.set(
      msg.sceneId,
      setTimeout(() => {
        forgetProgress(msg.sceneId)
        dismissToast(key)
      }, PROGRESS_STALE_MS)
    )
  }
  if (notice === null) {
    dismissToast(key)
    return
  }
  switch (notice.kind) {
    case 'progress':
      showToast(notice.text, { key, duration: null, busy: true })
      return
    case 'ready':
      showToast(notice.text, {
        key,
        duration: null,
        dismissible: true,
        action: { label: 'Reload', ariaLabel: 'Reload scene to see optimized textures', onClick: () => reload(msg.sceneId) }
      })
      return
    case 'failed':
      showToast(notice.text, { key, duration: null, tone: 'error', dismissible: true })
  }
}
