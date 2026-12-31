export type ListingCase = {
  id: string;
  resale: boolean;
  allowed: boolean;
  end: "cancelled" | "used" | "expired" | "repriced";
};

const combinations = [
  ["g", true, true, "cancelled"], ["h", false, true, "cancelled"],
  ["i", true, true, "used"], ["j", true, false, "used"],
  ["k", true, true, "expired"], ["l", true, false, "expired"],
  ["m", false, true, "used"], ["n", false, false, "used"],
  ["o", false, true, "expired"], ["p", false, false, "expired"],
  ["q", true, false, "cancelled"], ["r", false, false, "cancelled"],
  ["s", true, true, "repriced"], ["t", true, false, "repriced"],
  ["u", false, true, "repriced"], ["v", false, false, "repriced"],
] as const satisfies readonly (readonly [string, boolean, boolean, ListingCase["end"]])[];

export const matrix: ListingCase[] = combinations.map(([letter, resale, allowed, end]) =>
  ({ id: "UC-12" + letter, resale, allowed, end }));
export const moments: ListingCase[] = ["UC-12w", "UC-12x"].map(id =>
  ({ id, resale: true, end: "cancelled", allowed: id === "UC-12x" }));
export const creditListings: ListingCase[] = ["UC-12y", "UC-12z"].map(id =>
  ({ id, resale: false, allowed: false, end: "cancelled" }));
export const listingCase = (id: string) => [...matrix, ...moments, ...creditListings].find(row => row.id === id);
export const cancelledLocal = (id: string) => !!listingCase(id);
export const signsPurchase = (id: string) => id === "UC-12g" || id === "UC-12h";
export const duplicatePurchase = "The Shop sent the purchase to the relay twice";
