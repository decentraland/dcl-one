import { useQuery } from '@tanstack/react-query'
import { PreviewRenderer } from '@dcl/schemas'
import { previewRendererOverride } from '@/data/lib/creators/config'
import { track } from '@/data/lib/creators/analytics'
import { measureDownlinkMbps } from '@web-core/connection-speed'
import { FeatureFlag, getIsFeatureEnabled } from '@/data/lib/creators/featureFlags'
import { pickRenderer, type RendererDecision } from '@/data/lib/creators/pickRenderer'

async function decide(): Promise<RendererDecision> {
  // A URL override needs neither the flag nor the probe: it forces Babylon either way.
  if (previewRendererOverride) {
    return pickRenderer({ override: previewRendererOverride, unityEnabled: false, measuredMbps: null })
  }
  const unityEnabled = await getIsFeatureEnabled(FeatureFlag.UNITY_WEARABLE_PREVIEW)
  // The probe runs only when the link decides: a flag off, data saver or a low device already picked Babylon.
  let decision = pickRenderer({ override: null, unityEnabled, measuredMbps: null })
  let measuredMbps: number | null = null
  if (decision.renderer === PreviewRenderer.UNITY) {
    measuredMbps = await measureDownlinkMbps()
    decision = pickRenderer({ override: null, unityEnabled, measuredMbps })
  }
  try {
    track('bd_preview_renderer_picked', {
      renderer: decision.renderer,
      reason: decision.reason,
      measured_mbps: measuredMbps === null ? null : Math.round(measuredMbps * 10) / 10
    })
  } catch {
    // Reporting never holds the preview back.
  }
  return decision
}

/**
 * The renderer every preview mounts with, decided once per page load: `undefined` while the flag and link probe are pending.
 * The `?unity=false` override forces Babylon for debugging.
 */
export function usePreviewRenderer(): PreviewRenderer | undefined {
  return useQuery({
    queryKey: ['preview-renderer'],
    queryFn: decide,
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false
  }).data?.renderer
}
