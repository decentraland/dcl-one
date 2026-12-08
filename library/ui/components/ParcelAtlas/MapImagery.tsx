// Photos laid over a LAND map's stage: each image covers a square of the grid, placed in parcels from
// the grid's top-left corner, so the stage's pan and zoom move them with the parcels. The host says
// which images a view needs (a satellite pyramid, for one); this layer keeps the images of the last
// view under the new ones until every new one has loaded or failed, so a pan or a zoom never opens a
// gap, and only the new images' requests start. An image is its URL: a new capture under a new URL
// is a new image. One that fails is asked for again a few times, further apart each time, so a busy
// server's tile comes back without a pan or a zoom.

import { memo, useEffect, useRef, useState } from "react";

import { GRID_PARCELS } from "../../../shop/land/atlas";
import styles from "./MapImagery.module.css";

/** One image over the map: `left`, `top` and `size` in parcels from the grid's top-left corner. */
export type MapImage = { url: string; left: number; top: number; size: number };

/** The images of earlier views kept under the current ones at most. */
const MAX_KEPT = 96;
/** How far each image reaches past its square, in parcels, so a fractional zoom shows no seam. */
const BLEED = 0.02;
/** The waits before a failed image is asked for again; after the last, it is left to the atlas. */
export const RETRY_MS = [5_000, 15_000, 45_000] as const;

const pct = (parcels: number) => `${(parcels / GRID_PARCELS) * 100}%`;

/** The same array while the URLs do not change, so a pan inside the same tiles renders nothing. */
export function useStableImages(images: readonly MapImage[]): readonly MapImage[] {
  const last = useRef(images);
  const prev = last.current;
  if (prev !== images && (prev.length !== images.length || prev.some((image, i) => image.url !== images[i]?.url))) {
    last.current = images;
  }
  return last.current;
}

type Layers = {
  images: readonly MapImage[];
  kept: readonly MapImage[];
  /** The URLs of the mounted images that have loaded or failed: either way they no longer wait. */
  settled: ReadonlySet<string>;
};

/** The layers for a new view: the drawn images it does not want stay under it, unless it is all drawn already. */
function nextLayers(was: Layers, images: readonly MapImage[]): Layers {
  const wanted = new Set(images.map((image) => image.url));
  const kept = new Map<string, MapImage>();
  for (const image of [...was.kept, ...was.images].slice(-MAX_KEPT)) {
    if (!wanted.has(image.url) && was.settled.has(image.url)) kept.set(image.url, image);
  }
  const allIn = images.every((image) => was.settled.has(image.url));
  if (allIn) kept.clear();
  // only what stays mounted keeps its answer: an image mounted again must load again before it counts
  const settled = new Set<string>();
  for (const url of was.settled) if (wanted.has(url) || kept.has(url)) settled.add(url);
  return { images, kept: [...kept.values()], settled };
}

/** The layers once every wanted image is in: the kept ones go, and so do their answers. */
function withoutKept(layers: Layers): Layers {
  const wanted = new Set(layers.images.map((image) => image.url));
  return { ...layers, kept: [], settled: new Set([...layers.settled].filter((url) => wanted.has(url))) };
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
  // how many times each failed image has been asked for again: a new attempt is a new element, so a new request
  const [attempts, setAttempts] = useState<ReadonlyMap<string, number>>(() => new Map());
  const attemptsNow = useRef(attempts);
  attemptsNow.current = attempts;
  // the images whose last element failed and has not loaded since; a retry is for these only
  const failed = useRef(new Set<string>());
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const pending = timers.current;
    return () => pending.forEach(clearTimeout);
  }, []);

  const settle = (url: string) =>
    setLayers((was) => {
      if (was.settled.has(url)) return was;
      const settled = new Set(was.settled);
      settled.add(url);
      const next = { ...was, settled };
      return was.images.every((image) => settled.has(image.url)) ? withoutKept(next) : next;
    });

  const load = (url: string) => {
    failed.current.delete(url);
    settle(url);
  };

  const fail = (url: string) => {
    failed.current.add(url);
    settle(url);
    const attempt = attempts.get(url) ?? 0;
    const wait = RETRY_MS[attempt];
    if (wait === undefined) return;
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      // an element of this image that loaded since, or a later attempt, makes this retry stale
      if (!failed.current.has(url) || (attemptsNow.current.get(url) ?? 0) !== attempt) return;
      const next = new Map(attemptsNow.current).set(url, attempt + 1);
      attemptsNow.current = next;
      setAttempts(next);
      // waiting again: the new request counts once it answers
      setLayers((was) => {
        if (!was.settled.has(url)) return was;
        const settled = new Set(was.settled);
        settled.delete(url);
        return { ...was, settled };
      });
    }, wait);
    timers.current.add(timer);
  };

  const draw = (image: MapImage) => (
    <img
      key={`${image.url}#${attempts.get(image.url) ?? 0}`}
      className={styles.image}
      src={image.url}
      alt=""
      draggable={false}
      decoding="async"
      crossOrigin={crossOrigin}
      onLoad={() => load(image.url)}
      onError={() => fail(image.url)}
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
