// The layout of the dust's and the air jump ring's sprite sheets, which the scene plays (locomotion-vfx.ts) and
// tools/textures.ts bakes. A sheet is a lump over a particle's life, DUST_FRAMES frames in DUST_TILES columns and rows,
// the first at the top left; each is the lump from one of its sides. This module imports nothing, so the bake, which
// Node runs on its own, reads it as the scene does.
export const DUST_TILES = { x: 4, y: 2 } as const;
export const DUST_FRAMES = DUST_TILES.x * DUST_TILES.y;
// the dust's sheets, one for each of DUST_SIDES sides of the lump, and the ring's, one for each of RING_SIDES
export const DUST_SIDES = 4;
export const RING_SIDES = 2;
// a side's sheet in assets/textures
export const dustFile = (side: number) => `dust-${side}.png`;
export const ringFile = (side: number) => `ring-${side}.png`;
