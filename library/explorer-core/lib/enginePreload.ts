// Shared by the small Sites route and the HUD. Keep these imports safe for server rendering.
import { probeGpu, type GpuProbe } from './gpu'
import { hasBypassCookie, isChromiumBased, isMobile } from './isMobile'

export const ENGINE_WASM_PATH = 'pkg/webgpu_build_bg.wasm'

export function webGateReason(params: URLSearchParams, inShell: boolean): 'mobile' | 'browser' | 'gpu' | null {
  if (params.get('nogate') === '1') return null
  if (isMobile() || params.get('gate') === '1') return 'mobile'
  if (params.get('gate') === 'browser') return 'browser'
  if (params.get('gate') === 'gpu') return 'gpu'
  if (!isChromiumBased() || (inShell && !crossOriginIsolated)) return 'browser'
  return null
}

// The route starts this probe while the HUD loads. Both must use the same decision and adapter.
let probe: Promise<GpuProbe> | undefined
export function bootGpu(params: URLSearchParams): Promise<GpuProbe> {
  if (params.get('nogate') === '1' || hasBypassCookie()) return Promise.resolve({ usable: true, adapter: null })
  return (probe ??= probeGpu())
}

let preloaded = false
export function preloadEngineBytes(engineDir: string): void {
  if (preloaded || window.__bevyBootConfig != null) return
  preloaded = true
  const link = document.createElement('link')
  link.rel = 'preload'
  link.setAttribute('as', 'fetch')
  // Match the mode of initEngine's fetch so it consumes this response.
  link.crossOrigin = 'anonymous'
  link.href = engineDir + '/' + ENGINE_WASM_PATH
  document.head.appendChild(link)
}
