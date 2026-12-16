// from: catalyrst-v2 ui3/src/marketplace/frames/AssetActionLayout.tsx (the layout of the Shop's token action pages)
// The way back, the token's picture, and beside it the action's title, its line and its content.
import type { ReactNode } from "react";

import { Button, GeneralLeftArrow } from "@dcl/one-ui";
import "./assetactionlayout.css";

export default function AssetActionLayout({ media, title, subtitle, onBack, children }: { media?: ReactNode; title: ReactNode; subtitle?: ReactNode; onBack: () => void; children: ReactNode }) {
  return (
    <div className="assetaction">
      <div className="assetaction__page">
        <Button className="assetaction__back" variant="text" size="sm" leadingIcon={<GeneralLeftArrow size={16} />} onClick={onBack}>
          Back
        </Button>
        <div className="assetaction__row">
          <div className="assetaction__left">{media}</div>
          <div className="assetaction__right">
            <h1 className="assetaction__title">{title}</h1>
            {subtitle ? <div className="assetaction__subtitle">{subtitle}</div> : null}
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}
