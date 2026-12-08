// COOP/COEP escape hatch. The hosting site serves `COEP: require-corp`, which blocks catalyst <img> loads (no CORP header).
// The shared service worker at the package root rewrites navigations to `COEP: credentialless`, keeping crossOriginIsolated. Vite serves the same worker at /service_worker.js in dev.
import { PAGE_DIR } from '@hud-host'

// One-shot reload guard, separate from the engine's `sw_reloaded`, which shares this origin's sessionStorage.
const FLAG = 'coi_sw_reloaded'

export function registerCoiServiceWorker(): void {
  if (!('serviceWorker' in navigator)) return

  // The SW scope is the package directory, but a hosted entry URL without a trailing slash lies outside it. Canonicalize to the directory form; the reload below then gets the rewrite.
  if (!location.pathname.endsWith('/') && !location.pathname.endsWith('.html')) {
    history.replaceState(history.state, '', `${location.pathname}/${location.search}${location.hash}`)
  }

  navigator.serviceWorker
    .register(new URL('service_worker.js', PAGE_DIR))
    .then((reg) => {
      if (navigator.serviceWorker.controller) {
        sessionStorage.removeItem(FLAG)
        return
      }
      // Uncontrolled (first visit or hard reload): reload ONCE when the worker is active; the flag stops a broken worker reload-looping.
      // serviceWorker.ready never resolves here (it matches the no-slash creation URL), so watch the registration.
      const reloadOnce = (): void => {
        if (sessionStorage.getItem(FLAG)) {
          sessionStorage.removeItem(FLAG)
          console.error('[coi] service worker failed to take control after reload')
        } else {
          sessionStorage.setItem(FLAG, 'true')
          window.location.reload()
        }
      }
      if (reg.active) {
        reloadOnce()
        return
      }
      const pending = reg.installing ?? reg.waiting
      pending?.addEventListener('statechange', () => {
        if (pending.state === 'activated') reloadOnce()
      })
    })
    .catch((e: unknown) => console.log('[coi] service worker registration failed:', e))
}
