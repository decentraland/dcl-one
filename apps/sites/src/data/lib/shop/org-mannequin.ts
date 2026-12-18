import { BASE_MALE, BASE_FEMALE } from "@shop/detail/lib/bodyShape";
import type { OrgRow } from "./org-catalog";

export const ORG_MEDIA = "/api/shop-catalog-media/org";
export const collectibleUrn = (contract: string, item: string) => `urn:decentraland:matic:collections-v2:${contract}:${item}`;
export const previewBase = (row: OrgRow) => `${ORG_MEDIA}/${row.contractAddress}/${row.itemId}/${row.entityId}`;

// The fixed public outfit is independent of the visitor's session, owned items and saved appearance.
const clothes = {
  hair: ["casual_hair_01", "standard_hair"],
  upper_body: ["green_hoodie", "f_sweater"],
  lower_body: ["brown_pants", "f_jeans"],
  feet: ["sneakers", "bun_shoes"],
  eyebrows: ["eyebrows_00", "f_eyebrows_00"],
  mouth: ["mouth_00", "f_mouth_00"],
  eyes: ["eyes_00", "f_eyes_00"],
};

export function mannequin(body: OrgRow["body"], category?: string) {
  const female = body === "female";
  return {
    body: female ? BASE_FEMALE : BASE_MALE,
    wearables: Object.entries(clothes)
      .filter(([slot]) => slot !== category && category !== "skin")
      .map(([, names]) => "urn:decentraland:off-chain:base-avatars:" + names[female ? 1 : 0]),
  };
}
