// Figma `land-preview` (view=map) on the LAND page: the LAND on the map, the map controls (full screen, zoom, back to
// the LAND), its coordinates with a copy button, and Jump In. The Map View / Scene View switch comes with Scene View.
import { useEffect, useRef, useState } from "react";

import { GeneralCopy, GeneralExpand, GeneralMapPin, GeneralNavigation, GeneralZoomIn, GeneralZoomOut, JumpInCTA } from "@dcl/one-ui";
import type { Tiles } from "@shop/land/tiles";
import LandAtlas from "./LandAtlas";

const ZOOMS = [1, 1.5, 2.25, 3.4] as const;

type Coord = { x: number; y: number };

export type LandPreviewProps = {
  tiles: Tiles | null;
  parcels: readonly Coord[];
  /** The estate's token, so the map highlights every parcel it puts in that estate; null for a parcel. */
  estateId: string | null;
  chainId: number;
  name: string;
  /** "x, y" of the LAND (an estate's first parcel); none hides the tag. */
  coordinates: Coord | null;
  /** Where Jump In leads; none hides it (a dissolved estate). */
  jumpInHref: string | null;
  dissolved?: boolean;
};

export default function LandPreview({ tiles, parcels, estateId, chainId, name, coordinates, jumpInHref, dissolved = false }: LandPreviewProps) {
  const frame = useRef<HTMLDivElement | null>(null);
  const [zoom, setZoom] = useState(0);
  // A new key draws the map again on the LAND: "back to the LAND" after a drag.
  const [home, setHome] = useState(0);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);

  const coordsText = coordinates ? `${coordinates.x}, ${coordinates.y}` : null;
  const copy = () => {
    if (!coordinates) return;
    void navigator.clipboard?.writeText(`${coordinates.x},${coordinates.y}`).then(() => setCopied(true), () => undefined);
  };
  const fullScreen = () => {
    const el = frame.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen?.();
    else void el.requestFullscreen?.();
  };

  return (
    <div ref={frame} className="shop-landpdp__preview" data-testid="land-preview">
      {tiles ? (
        <LandAtlas key={home} className="shop-landpdp__map" tiles={tiles} selection={parcels} estateId={estateId} chainId={chainId} label={`Map of ${name}`} zoom={ZOOMS[zoom]} />
      ) : (
        <div className="shop-landpdp__map" aria-busy="true" aria-label={`Map of ${name}`} />
      )}
      {dissolved ? (
        <div className="shop-landpdp__dissolved">
          <div>This Estate has been dissolved</div>
        </div>
      ) : null}
      <div className="shop-landpdp__controls" role="group" aria-label="Map controls">
        <button type="button" className="shop-landpdp__control" aria-label="Full screen" title="Full screen" onClick={fullScreen}>
          <GeneralExpand size={20} aria-hidden="true" />
        </button>
        <button type="button" className="shop-landpdp__control" aria-label="Zoom in" title="Zoom in" disabled={zoom >= ZOOMS.length - 1} onClick={() => setZoom((z) => Math.min(ZOOMS.length - 1, z + 1))}>
          <GeneralZoomIn size={20} aria-hidden="true" />
        </button>
        <button type="button" className="shop-landpdp__control" aria-label="Zoom out" title="Zoom out" disabled={zoom === 0} onClick={() => setZoom((z) => Math.max(0, z - 1))}>
          <GeneralZoomOut size={20} aria-hidden="true" />
        </button>
        <button type="button" className="shop-landpdp__control" aria-label="Back to this LAND" title="Back to this LAND" onClick={() => setHome((h) => h + 1)}>
          <GeneralNavigation size={20} aria-hidden="true" />
        </button>
      </div>
      {coordsText ? (
        <div className="shop-landpdp__coords">
          <span className="shop-landpdp__coords-tag" data-testid="land-coordinates">
            <GeneralMapPin size={18} aria-hidden="true" />
            {coordsText}
          </span>
          <button type="button" className="shop-landpdp__control" aria-label="Copy coordinates" title="Copy coordinates" onClick={copy}>
            <GeneralCopy size={20} aria-hidden="true" />
          </button>
          {copied ? (
            <span className="shop-landpdp__copied" role="status">
              Copied
            </span>
          ) : null}
        </div>
      ) : null}
      {jumpInHref ? <JumpInCTA className="shop-landpdp__jump" size="lg" label="Jump In" href={jumpInHref} target="_blank" rel="noopener noreferrer" data-testid="land-jump-in" /> : null}
    </div>
  );
}
