import { Env } from './config'
import { config } from './config'
import { track } from './analytics'
import { openExternal, openProtocolLink } from './navigation'

type LaunchOptions = {
  timeoutMs?: number
}

function resolveDclEnv(): 'zone' | 'today' | 'org' {
  if (config.is(Env.DEVELOPMENT)) return 'zone'
  if (config.is(Env.STAGING)) return 'today'
  return 'org'
}

export function buildCollectionPreviewDeepLink(collectionId: string): string {
  const params = new URLSearchParams()
  params.set('self-preview-builder-collections', collectionId)
  params.set('dclenv', resolveDclEnv())
  params.set('realm', config.get('PREVIEW_WORLD'))
  params.set('force-open-backpack', 'true')
  return `decentraland://?${params.toString()}`
}

function isElectronApp(): boolean {
  const w = window as Window & { process?: { type?: string } }
  return w.process?.type === 'renderer' || navigator.userAgent.includes('Electron')
}

/** Opens the desktop explorer on the collection preview. Must run inside a user gesture so the browser allows the protocol navigation. Resolves `true` when the tab loses focus within the timeout (an installed client took the scheme). */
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

export async function previewCollection(collectionId: string): Promise<boolean> {
  const launched = await launchCollectionPreview(collectionId)
  if (!launched) openExternal(config.get('DOWNLOAD_URL'))
  return launched
}

const launching = new Set<string>()

export function previewCollectionFromDetail(collectionId: string, itemCount: number): void {
  if (launching.has(collectionId)) return
  launching.add(collectionId)
  void previewCollection(collectionId)
    .then(launched =>
      track('bd_preview_in_world_opened', {
        collection_id: collectionId,
        item_count: itemCount,
        launched,
        trigger: 'detail'
      })
    )
    .finally(() => launching.delete(collectionId))
}
