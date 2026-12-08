// Windows laptops often run WebGPU on the integrated GPU, and nothing here can pick the other one: the player switches the browser in Windows' graphics settings, then relaunches.
// This decides when the HUD shows that guide (IntegratedGpuGuide.tsx): Windows with an Intel adapter. An AMD APU looks like a discrete card, so it gets no guide.

import type { GpuAdapterInfo } from './gpu'

/** Intel's discrete Arc architectures (`gen-12hp`, `xe-2hpg`): the reliable tell, since the bare "Arc" brand also names Core Ultra iGPUs. */
const INTEL_DISCRETE_ARCHITECTURES = new Set(['gen12hp', 'xe2hpg'])
const INTEL_DISCRETE_MODEL = /\bArc(?:\(TM\))?\s+[AB]\d{3}\b/i

export function integratedGpuOnWindows(adapter: GpuAdapterInfo | null, ua: string = navigator.userAgent): boolean {
  if (adapter == null || !/Windows NT/.test(ua)) return false
  const intel = adapter.vendor.toLowerCase() === 'intel' || /\bIntel\b/i.test(adapter.description)
  if (!intel) return false
  const architecture = adapter.architecture.toLowerCase().replace(/[^a-z0-9]/g, '')
  return !INTEL_DISCRETE_ARCHITECTURES.has(architecture) && !INTEL_DISCRETE_MODEL.test(adapter.description)
}

export interface ChromiumBrowser {
  name: string
  /** The flags page for "Force high performance GPU", behind the browser's own scheme. Every
   *  Chromium build also accepts `chrome://`, so the default is never wrong, only less familiar. */
  flagsUrl: string
}

export function chromiumBrowser(ua: string = navigator.userAgent): ChromiumBrowser {
  const [name, scheme] = /\bEdg\//.test(ua) ? ['Edge', 'edge'] : /\bOPR\//.test(ua) ? ['Opera', 'opera'] : ['Chrome', 'chrome']
  return { name, flagsUrl: `${scheme}://flags/#force-high-performance-gpu` }
}
