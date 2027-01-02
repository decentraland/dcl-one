import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';

const DEFAULT_TILE_SIZE = 80;
const MIN_TILE_SIZE = 56;
const MAX_TILE_SIZE = 140;

const TileSizeContext = createContext({
  tileSize: DEFAULT_TILE_SIZE,
  setTileSize: (_: number) => {},
});

/** Keeps one thumbnail size for every asset browser, so it stays when the tab changes. */
export function TileSizeProvider({ children }: { children: ReactNode }) {
  const [tileSize, setTileSize] = useState(DEFAULT_TILE_SIZE);
  const value = useMemo(() => ({ tileSize, setTileSize }), [tileSize]);
  return <TileSizeContext.Provider value={value}>{children}</TileSizeContext.Provider>;
}

export const useTileSize = () => useContext(TileSizeContext).tileSize;

/** The slider at the end of a browser's search row (Figma Scale Slider). */
export function TileSizeSlider() {
  const { tileSize, setTileSize } = useContext(TileSizeContext);
  return (
    <input
      className="Assets-size"
      type="range"
      min={MIN_TILE_SIZE}
      max={MAX_TILE_SIZE}
      value={tileSize}
      onChange={event => setTileSize(Number(event.target.value))}
      aria-label="Thumbnail size"
      title="Thumbnail size"
      data-test-id="assets-tile-size"
    />
  );
}
