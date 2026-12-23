import { bootGpu, preloadEngineBytes, webGateReason } from '@explorer-core/lib/enginePreload'

// The standalone app document redirects to the shell. Only its embedded app boots the engine.
export async function preloadPlayEngine(): Promise<void> {
  if (window.parent === window || window.__bevyBootConfig != null) return
  const params = new URLSearchParams(location.search)
  if (params.get('mock') === '1' || params.get('showcase') === '1') return
  const inShell = !(window as { credentialless?: boolean }).credentialless
  if (webGateReason(params, inShell) != null) return
  if ((await bootGpu(params)).usable) preloadEngineBytes(new URL('/play/engine', location.origin).href)
}
