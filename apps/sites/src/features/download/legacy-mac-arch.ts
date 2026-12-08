/**
 * The legacy site's `mac_arch` on a download `Click` (decentraland/sites `src/modules/macArchHint.ts`), kept so the warehouse series does not shift.
 * Any renderer naming Apple counts as Apple Silicon, including masked Safari and Chrome's ANGLE prefix. Installer selection uses `detectMacChip` instead.
 */
export type LegacyMacArch = "apple_silicon" | "intel" | "unknown";

export function legacyMacArchFromRenderer(renderer: string | null): LegacyMacArch {
  if (!renderer) return "unknown";
  if (/apple/i.test(renderer)) return "apple_silicon";
  // NVIDIA shipped only in Intel-era Macs, so any of these vendors proves an Intel Mac.
  if (/intel|amd|radeon|nvidia|geforce|quadro/i.test(renderer)) return "intel";
  return "unknown";
}

function readWebGlRenderer(): string | null {
  const canvas = document.createElement("canvas");
  const gl = (canvas.getContext("webgl") || canvas.getContext("experimental-webgl")) as WebGLRenderingContext | null;
  if (!gl) return null;
  const debugInfo = gl.getExtension("WEBGL_debug_renderer_info");
  const renderer = debugInfo ? String(gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL)) : null;
  // Some browsers cap live WebGL contexts.
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  return renderer;
}

function detect(): LegacyMacArch | null {
  if (!/Macintosh/.test(navigator.userAgent)) return null;
  if (navigator.maxTouchPoints > 1) return null;
  try {
    return legacyMacArchFromRenderer(readWebGlRenderer());
  } catch {
    return "unknown";
  }
}

// The GPU cannot change during a page load: one WebGL context at most.
let cached: LegacyMacArch | null | undefined;

export function legacyMacArch(): LegacyMacArch | null {
  if (cached === undefined) cached = detect();
  return cached;
}

export function resetLegacyMacArch(): void {
  cached = undefined;
}
