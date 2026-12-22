import type { CSSProperties } from "react";

// The Bevy preview's default view frames the avatar about a fifth larger than the three.js renderer did; zoom 24 pulls
// the camera back to the size and place the box has always shown it. Calibrated for Bevy only: under the Unity fallback
// the same value travels in the mount URL and may frame the avatar differently.
export const AVATAR_ZOOM = 24;

// The preview draws a soft floor shadow that can reach the iframe's sides and bottom, where the frame would cut it
// straight. Fading those edges to transparent leaves no hard line at any width; the avatar itself sits well inside.
const EDGE_FADE = [
  "linear-gradient(to right, transparent 0, #000 18%, #000 82%, transparent 100%)",
  "linear-gradient(to bottom, #000 0, #000 85%, transparent 100%)",
].join(", ");

// The preview fills its box and takes no input: the page shows the avatar and does not let it be turned or zoomed.
export const AVATAR_BOX: CSSProperties = {
  position: "relative",
  width: "100%",
  height: "100%",
  pointerEvents: "none",
  maskImage: EDGE_FADE,
  WebkitMaskImage: EDGE_FADE,
  maskComposite: "intersect",
  WebkitMaskComposite: "source-in",
};
