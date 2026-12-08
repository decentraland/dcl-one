// from: shop@94584a5c:app/src/lib/wearable-rules.ts

export type WearableRule = { urn: string; category: string; hides: string[]; replaces: string[] };

const SKIN_COVERS = ["upper_body", "lower_body", "feet", "hands", "hands_wear", "head", "hair", "facial_hair", "eyebrows", "eyes", "mouth"];

export function hiddenBy(rule: WearableRule): Set<string> {
  const out = new Set<string>([...rule.hides, ...rule.replaces]);
  if (rule.category === "skin") for (const c of SKIN_COVERS) out.add(c);
  return out;
}

export function keepEquipped(equipped: WearableRule[], tryOnCategories: string[]): string[] {
  const wanted = new Set(tryOnCategories.filter(Boolean));
  if (wanted.size === 0) return equipped.map((r) => r.urn);
  return equipped
    .filter((rule) => {
      if (wanted.has(rule.category)) return false;
      const hidden = hiddenBy(rule);
      for (const category of wanted) if (hidden.has(category)) return false;
      return true;
    })
    .map((r) => r.urn);
}

const FACE_CATEGORIES = new Set(["eyes", "eyebrows", "mouth"]);

export function faceOnly(equipped: WearableRule[]): string[] {
  return equipped.filter((rule) => FACE_CATEGORIES.has(rule.category)).map((r) => r.urn);
}
