// Photos laid over a LAND map's stage: each image covers a square of the grid, placed in parcels from
// the grid's top-left corner, so the stage's pan and zoom move them with the parcels. The host says
// which images a view needs (a satellite pyramid, for one); this layer keeps the images of the last
// view under the new ones until every new one has loaded or failed, so a pan or a zoom never opens a
// gap, and only the new images' requests start.

import { memo, useRef, useState } from "react";

import { GRID_PARCELS } from "../../../shop/land/atlas";
import styles from "./MapImagery.module.css";

/** One image over the map: `left`, `top` and `size` in parcels from the grid's top-left corner. */
export type MapImage = { key: string; url: string; left: number; top: number; size: number };

/** The images of earlier views kept under the current ones at most. */
const MAX_KEPT = 96;
/** How far each image reaches past its square, in parcels, so a fractional zoom shows no seam. */
const BLEED = 0.02;

const pct = (parcels: number) => `${(parcels / GRID_PARCELS) * 100}%`;

/** The same array while the keys do not change, so a pan inside the same tiles renders nothing. */
export function useStableImages(images: readonly MapImage[]): readonly MapImage[] {
  const last = useRef(images);
  const prev = last.current;
  if (prev !== images && (prev.length !== images.length || prev.some((image, i) => image.key !== images[i]?.key))) {
    last.current = images;
  }
  return last.current;
}

type Layers = { images: readonly MapImage[]; kept: readonly MapImage[]; settled: ReadonlySet<string> };

/** The layers for a new view: the images drawn before it and not in it stay under it, unless it is all drawn already. */
function nextLayers(was: Layers, images: readonly MapImage[]): Layers {
  const wanted = new Set(images.map((image) => image.key));
  const settled = new Set<string>();
  const kept = new Map<string, MapImage>();
  for (const image of [...was.kept, ...was.images].slice(-MAX_KEPT)) {
    if (!wanted.has(image.key) && was.settled.has(image.key)) kept.set(image.key, image);
  }
  for (const key of was.settled) if (wanted.has(key) || kept.has(key)) settled.add(key);
  const allIn = images.every((image) => settled.has(image.key));
  return { images, kept: allIn ? [] : [...kept.values()], settled };
}

/** The images in `images` order (the host puts the coarsest first), over those of earlier views still needed. */
export const MapImagery = memo(function MapImagery({ images, crossOrigin }: { images: readonly MapImage[]; crossOrigin?: "anonymous" }) {
  const [layers, setLayers] = useState<Layers>(() => ({ images, kept: [], settled: new Set() }));
  // worked out while rendering, not in an effect, so no frame drops the kept images before the new ones draw
  let current = layers;
  if (layers.images !== images) {
    current = nextLayers(layers, images);
    setLayers(current);
  }
  const { kept } = current;

  // an image that loaded or failed no longer waits; once the whole view has, the kept images go
  const settle = (key: string) =>
    setLayers((was) => {
      if (was.settled.has(key)) return was;
      const settled = new Set(was.settled);
      settled.add(key);
      const allIn = was.images.every((image) => settled.has(image.key));
      return { ...was, settled, kept: allIn ? [] : was.kept };
    });

  const draw = (image: MapImage) => (
    <img
      key={image.key}
      className={styles.image}
      src={image.url}
      alt=""
      draggable={false}
      decoding="async"
      crossOrigin={crossOrigin}
      onLoad={() => settle(image.key)}
      onError={() => settle(image.key)}
      style={{ left: pct(image.left - BLEED), top: pct(image.top - BLEED), width: pct(image.size + 2 * BLEED), height: pct(image.size + 2 * BLEED) }}
    />
  );

  return (
    <div className={styles.root} aria-hidden="true">
      {/* one list, so an image keeps its element when it moves from the wanted images to the kept ones */}
      {[...kept, ...images].map(draw)}
    </div>
  );
});
