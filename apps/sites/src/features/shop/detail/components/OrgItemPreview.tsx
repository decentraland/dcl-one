import { useState } from "react";
import { ItemThumb } from "@dcl/one-ui";

import type { OrgRow } from "@/data/lib/shop/org-catalog";
import { collectibleUrn, mannequin, previewBase } from "@/data/lib/shop/org-mannequin";
import WearablePreview from "../../../wearable-preview/WearablePreview";
import type { AvatarStatus } from "../../../wearable-preview/avatar";
import { FixedOutfitPreview } from "./ItemPreview";
import styles from "./OrgItemPreview.module.css";

export default function OrgItemPreview({ row }: { row: OrgRow }) {
  if (!row.preview || !row.entityId || row.itemId === undefined) {
    return <ItemThumb className={styles.still} image={row.image} alt={row.name} />;
  }
  return <Mannequin key={previewBase(row)} row={row} item={collectibleUrn(row.contractAddress, row.itemId)} />;
}

function Mannequin({ row, item }: { row: OrgRow; item: string }) {
  const [status, setStatus] = useState<AvatarStatus>("loading");
  const [broken, setBroken] = useState(false);
  const stock = mannequin(row.body, row.wearableCategory);
  return (
    <div
      className={styles.preview}
      data-org-preview={status}
      onErrorCapture={(event) => {
        if (event.target instanceof HTMLImageElement) setBroken(true);
      }}
    >
      <FixedOutfitPreview name={row.name} status={status} thumbnail={broken ? undefined : row.image}>
        <WearablePreview
          base={previewBase(row)}
          urns={[item, ...stock.wearables]}
          requiredItem={item}
          emote={row.category === "emote" ? item : undefined}
          body={stock.body}
          outfit={{
            bodyShape: stock.body,
            skin: { color: { r: 0.81, g: 0.56, b: 0.40 } },
            hair: { color: { r: 0.25, g: 0.15, b: 0.10 } },
            eyes: { color: { r: 0.2, g: 0.13, b: 0.1 } },
          }}
          spin={row.category !== "emote"}
          controls
          onStatus={setStatus}
        />
        {status === "ready" && row.audio && (
          <audio className={styles.audio} controls preload="none" aria-label="Emote audio" src={row.audio} />
        )}
      </FixedOutfitPreview>
    </div>
  );
}
