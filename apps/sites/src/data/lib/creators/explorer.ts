import { Env } from './config'
import { config } from './config'
import { track } from './analytics'
import { openExternal, openProtocolLink } from './navigation'
import { playUrl, siteUrl } from '../catalyst/bases'
import { BUILDER_PREVIEW_CHANNEL, type BuilderPreviewNote } from '@play/shell/builderPreview'

/** Where Preview in World opens: the web Explorer at `/play`, or the desktop client through its deep link. */
export type PreviewTarget = 'web' | 'desktop'

type LaunchOptions = {
  /** How long to wait for the tab to lose focus before assuming no desktop client is installed. */
  timeoutMs?: number
}

function resolveDclEnv(): 'zone' | 'today' | 'org' {
  if (config.is(Env.DEVELOPMENT)) return 'zone'
  if (config.is(Env.STAGING)) return 'today'
  return 'org'
}

/**
 * `decentraland://` deep link that cold-starts the desktop explorer with an unreleased builder
 * collection injected. The client fetches it from the builder API with the logged-in wallet, lands
 * in the per-environment preview world and opens the backpack right away.
 */
export function buildCollectionPreviewDeepLink(collectionId: string): string {
  const params = new URLSearchParams()
  params.set('self-preview-builder-collections', collectionId)
  params.set('dclenv', resolveDclEnv())
  params.set('realm', config.get('PREVIEW_WORLD'))
  params.set('force-open-backpack', 'true')
  return `decentraland://?${params.toString()}`
}

/**
 * The web Explorer at `/play` on the collection self-preview, with the same world and Backpack as the deep link.
 * It reads the builder from its own base domain, as this site does, so no service URL travels in the link.
 */
export function buildCollectionPreviewUrl(collectionId: string): string {
  return playUrl({
    selfPreviewBuilderCollections: collectionId,
    realm: config.get('PREVIEW_WORLD'),
    forceOpenBackpack: 'true'
  })
}

function isElectronApp(): boolean {
  const w = window as Window & { process?: { type?: string } }
  return w.process?.type === 'renderer' || navigator.userAgent.includes('Electron')
}

/**
 * Opens the desktop explorer on the collection preview. Must run synchronously inside a user
 * gesture so the browser allows the protocol navigation. Resolves `true` when the tab loses focus
 * within the timeout (the OS routed the scheme to an installed client), `false` otherwise.
 */
export function launchCollectionPreview(
  collectionId: string,
  { timeoutMs = 750 }: LaunchOptions = {}
): Promise<boolean> {
  if (typeof window === 'undefined' || isElectronApp()) return Promise.resolve(false)

  let opened = false
  const onLoseFocus = () => {
    opened = true
  }
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') onLoseFocus()
  }
  const cleanup = () => {
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('pagehide', onLoseFocus)
    window.removeEventListener('blur', onLoseFocus)
  }

  document.addEventListener('visibilitychange', onVisibilityChange, { passive: true })
  window.addEventListener('pagehide', onLoseFocus, { passive: true })
  window.addEventListener('blur', onLoseFocus, { passive: true })

  try {
    openProtocolLink(buildCollectionPreviewDeepLink(collectionId))
  } catch {
    cleanup()
    return Promise.resolve(false)
  }

  return new Promise(resolve => {
    setTimeout(() => {
      cleanup()
      resolve(opened)
    }, timeoutMs)
  })
}

/** A web launch settles after this, so a double click opens one tab. */
const WEB_SETTLE_MS = 1000

/**
 * Opens the collection preview on `target` and resolves whether it opened: always `true` for the web, whose tab
 * can't be observed. The web tab opens before any await so the browser counts the click; the desktop falls back to
 * the download page when no client takes over.
 */
export async function previewCollection(collectionId: string, target: PreviewTarget): Promise<boolean> {
  if (target === 'web') {
    openExternal(buildCollectionPreviewUrl(collectionId))
    await new Promise(resolve => setTimeout(resolve, WEB_SETTLE_MS))
    return true
  }
  const launched = await launchCollectionPreview(collectionId)
  if (!launched) openExternal(siteUrl('/download'))
  return launched
}

const launching = new Set<string>()

/** Launches the preview from a collection page and tracks it; a click while that launch is settling is ignored. */
export function previewCollectionFromDetail(collectionId: string, itemCount: number, target: PreviewTarget): void {
  if (launching.has(collectionId)) return
  launching.add(collectionId)
  void previewCollection(collectionId, target)
    .then(launched =>
      track('bd_preview_in_world_opened', {
        collection_id: collectionId,
        item_count: itemCount,
        launched,
        target,
        trigger: 'detail'
      })
    )
    .finally(() => launching.delete(collectionId))
}

/**
 * Tells a /play tab previewing `collectionId` in this browser that it changed, so it reloads the
 * drafts now rather than at its next poll. Only a hint: the tab lists the collection itself.
 */
export function nudgeCollectionPreview(collectionId: string): void {
  if (typeof BroadcastChannel === 'undefined') return
  const channel = new BroadcastChannel(BUILDER_PREVIEW_CHANNEL)
  channel.postMessage({ v: 1, collectionId: collectionId.toLowerCase() } satisfies BuilderPreviewNote)
  channel.close()
}
