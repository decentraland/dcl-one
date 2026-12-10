// from: shop@71433483:app/src/lib/suggestionReasons.spec.ts
import { describe, expect, it } from "vitest";

import { EN_MESSAGES } from "@shop/discovery/intl";
import type { SuggestionReasonKind } from "@catalyst-api/market/SuggestionReasonKind";
import { explainedRows, reasonCategory, reasonCopyKey, type ReasonCategory } from "./suggestionReasons";

const CATEGORIES: ReasonCategory[] = ["owned", "favorites", "creator", "activity"];

describe("reasonCategory", () => {
  it.each<[SuggestionReasonKind, ReasonCategory]>([
    ["co_owned", "owned"],
    ["equipped_similar", "owned"],
    ["favorite_similar", "favorites"],
    ["creator_affinity", "creator"],
    ["seed_similar", "activity"],
  ])("explains %s as %s", (kind, category) => {
    expect(reasonCategory(kind)).toBe(category);
  });

  it("gives trending no category, so it never reaches a personal rail", () => {
    expect(reasonCategory("trending")).toBeUndefined();
  });

  it("gives a kind the server adds later no category rather than a broken line", () => {
    expect(reasonCategory("worn_with" as SuggestionReasonKind)).toBeUndefined();
  });
});

describe("reasonCopyKey", () => {
  it.each(CATEGORIES)("has English copy for %s", (category) => {
    expect(typeof EN_MESSAGES[reasonCopyKey(category)]).toBe("string");
  });

  it("gives every category its own copy", () => {
    const copy = CATEGORIES.map((category) => EN_MESSAGES[reasonCopyKey(category)]);
    expect(new Set(copy).size).toBe(CATEGORIES.length);
  });
});

describe("explainedRows", () => {
  const row = (kind: SuggestionReasonKind) => ({ reason: { kind } });

  it("keeps the rows the rail can explain, in order, and drops the trending ones", () => {
    const rows = [row("co_owned"), row("trending"), row("seed_similar"), row("trending"), row("creator_affinity")];
    expect(explainedRows(rows).map((r) => r.reason.kind)).toEqual(["co_owned", "seed_similar", "creator_affinity"]);
  });
});
