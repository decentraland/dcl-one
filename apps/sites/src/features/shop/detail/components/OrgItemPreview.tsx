import { useState } from "react";
import type { OrgRow } from "@/data/lib/shop/org-catalog";
import { collectibleUrn, mannequin, previewBase } from "@/data/lib/shop/org-mannequin";
import WearablePreview from "@/features/wearable-preview/WearablePreview";
import type { AvatarStatus } from "@/features/wearable-preview/avatar";

export default function OrgItemPreview({ row }: { row: OrgRow }) {
  return <Mannequin key={previewBase(row)} row={row} />;
}

function Mannequin({ row }: { row: OrgRow }) {
  const [status, setStatus] = useState<AvatarStatus>("loading");
  const [broken, setBroken] = useState(false);
  const stock = mannequin(row.body, row.wearableCategory);
  const item = row.itemId && collectibleUrn(row.contractAddress, row.itemId);
  const show = status === "ready";
  const failed = status === "error" || status === "empty";
  return (
    <div style={{ width: "100%", height: "100%", position: "relative" }} data-org-preview={status}>
      {item && row.entityId && !failed && (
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
          style={{ visibility: show ? "visible" : "hidden" }}
        />
      )}
      {!show && row.image && !broken && (
        <img alt={row.name} src={row.image} referrerPolicy="no-referrer" onError={() => setBroken(true)}
          style={{ position: "absolute", inset: 0, objectFit: "contain", width: "100%", height: "100%" }} />
      )}
      {failed && <span role="status" style={{ position: "absolute", bottom: "5%", left: "5%" }}>3D preview unavailable</span>}
      {show && row.audio && (
        <audio controls preload="none" aria-label="Emote audio" src={row.audio}
          style={{ position: "absolute", bottom: "3%", left: "10%", width: "80%", height: 32 }} />
      )}
    </div>
  );
}
