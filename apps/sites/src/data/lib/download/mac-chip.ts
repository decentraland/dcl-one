export type MacChip = "apple_silicon" | "intel" | "unknown";

/**
 * A Mac's chip from its GPU name. Intel GPUs are checked first: Chrome prefixes every Mac renderer with "ANGLE (Apple, ...)".
 * Only a named M-series chip proves Apple Silicon; Safari's generic "Apple GPU" stays unknown.
 */
export function macChipFromRenderer(renderer: string): MacChip {
  if (/intel|amd|radeon|nvidia|geforce|quadro/i.test(renderer)) return "intel";
  if (/\bApple M\d/.test(renderer)) return "apple_silicon";
  return "unknown";
}

export function detectMacChip(): MacChip {
  let renderer = "";
  try {
    const gl = document.createElement("canvas").getContext("webgl");
    const info = gl?.getExtension("WEBGL_debug_renderer_info");
    if (gl && info) renderer = String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL));
    // Some browsers cap live WebGL contexts.
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
  } catch {
    // No WebGL here: the renderer stays unnamed, and so the chip unknown.
  }
  return macChipFromRenderer(renderer);
}

export function isTouchMac(): boolean {
  return navigator.maxTouchPoints > 1;
}

type Build = { osKey: string; arch: string };

export function preferChip<T extends Build>(chip: MacChip, primary: T, others: T[]): { primary: T; others: T[] } {
  if (primary.osKey !== "macos") return { primary, others };
  const arch = chip === "intel" ? "amd64" : chip === "apple_silicon" ? "arm64" : null;
  const match = arch && arch !== primary.arch ? others.find((o) => o.osKey === "macos" && o.arch === arch) : undefined;
  if (!match) return { primary, others };
  return { primary: match, others: others.map((o) => (o === match ? primary : o)) };
}
