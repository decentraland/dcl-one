// Splits a cart between Credits and MANA: K lines Credits pay whole, at most one line S paid by both, and M lines MANA pays. Deterministic, in cart order.
// The host works out S's MANA amount from the sale's exact price; this module only places lines.

import {
  addCents,
  addMana,
  splitLeg,
  subCents,
  ZERO_CENTS,
  ZERO_MANA,
  type ManaWei,
  type UsdCents,
} from "../model/money";
import { offerQuote } from "../model/purchase";
import { hasWallet, type PaymentMethod, type Session } from "../model/settlement";
import { lineUnits, partitionCart, type CartGroup, type LineRefusal, type PricedLine } from "./partition";

export type CartSplitLine = {
  lineId: string;
  /** What Credits pay for it: whole credits only, more than nothing and less than `priceCents`. */
  legCents: UsdCents;
  /** The line's Credits quote for its one unit, not rounded up: the price the credit is authorized against. */
  priceCents: UsdCents;
};

export type CartSplitPlan = {
  credits: string[];
  split: CartSplitLine | null;
  mana: string[];
  creditsCents: UsdCents;
};

export type CartSplitRefusal =
  | { reason: "empty" }
  | { reason: "noWallet" }
  | { reason: "duplicateLine"; lineId: string }
  | { reason: "noMethod"; lineId: string }
  | { reason: "creditsShort"; required: UsdCents; balance: UsdCents }
  | { reason: "refused"; refusals: LineRefusal[] }
  | { reason: "overflow" }
  | { reason: "noCreditsPart" }
  | { reason: "noManaPart" }
  | { reason: "manaShort"; required: ManaWei; balance: ManaWei };

export type CartSplitResult = { ok: true; plan: CartSplitPlan } | { ok: false; refusal: CartSplitRefusal };

export type CartSplitBalances = {
  creditsBalance: UsdCents;
  manaBalance?: ManaWei | null;
};

const quiet = { report: () => {} };

function as(entry: PricedLine, method: PaymentMethod): PricedLine {
  return { line: { ...entry.line, method }, offer: entry.offer };
}

type Alone = {
  pays: boolean;
  charged: UsdCents | null;
  overflow: boolean;
};

  /**
   * The line partitioned alone with `method`, as checkout would. A line over a Credits group's unit cap still goes where the walk puts it; the partition refuses it there.
   */
function alone(entry: PricedLine, method: PaymentMethod, session: Session): Alone {
  const { groups, refused } = partitionCart([as(entry, method)], session, quiet);
  const pays = refused.every((r) => r.code === "groupTooLarge");
  const total = groups[0]?.total;
  return {
    pays,
    charged: pays && total?.method === "credits" ? total.charged : null,
    overflow: refused.some((r) => r.code === "amountOverflow"),
  };
}

function manaTotal(groups: CartGroup[]): ManaWei | null {
  let sum: ManaWei | null = ZERO_MANA;
  for (const { total } of groups) if (total.method === "mana" && sum !== null) sum = addMana(sum, total.amount);
  return sum;
}

export function planCartSplit(priced: PricedLine[], session: Session, balances: CartSplitBalances): CartSplitResult {
  const no = (refusal: CartSplitRefusal): CartSplitResult => ({ ok: false, refusal });
  if (priced.length === 0) return no({ reason: "empty" });
  if (!hasWallet(session)) return no({ reason: "noWallet" });
  const ids = new Set<string>();
  for (const { line } of priced) {
    if (ids.has(line.id)) return no({ reason: "duplicateLine", lineId: line.id });
    ids.add(line.id);
  }

  const lanes = priced.map((entry) => {
    const byCredits = alone(entry, "credits", session);
    const byMana = alone(entry, "mana", session);
    return { entry, cost: byCredits.charged, manaPays: byMana.pays, overflow: byCredits.overflow || byMana.overflow };
  });
  const none = lanes.find((l) => l.cost === null && !l.manaPays);
  if (none) return no(none.overflow ? { reason: "overflow" } : { reason: "noMethod", lineId: none.entry.line.id });

  const given = balances.creditsBalance;
  const balance = Number.isSafeInteger(given) && given > 0 ? given : ZERO_CENTS;
  let required: UsdCents | null = ZERO_CENTS;
  for (const { cost, manaPays } of lanes) {
    if (cost !== null && !manaPays && required !== null) required = addCents(required, cost);
  }
  if (required === null) return no({ reason: "overflow" });
  if (required > balance) return no({ reason: "creditsShort", required, balance });
  let left = subCents(balance, required)!;

  const credits: PricedLine[] = [];
  const mana: PricedLine[] = [];
  let split: CartSplitLine | null = null;
  // Walk in cart order: a line that fits the Credits left goes to Credits. The first that does not fit and can be split takes the rest of the Credits and
  // MANA pays every later line. A line that cannot be split goes to MANA. The walk does not count a Credits group's units on purpose, so the result is not
  // monotonic in the balance; the in-world cart holds at most MAX_PURCHASE_UNITS units (`cart/lines.ts`), so it never meets this.
  for (const { entry, cost, manaPays } of lanes) {
    if (cost !== null && !manaPays) {
      credits.push(entry);
      continue;
    }
    if (cost === null || split) {
      mana.push(entry);
      continue;
    }
    if (cost <= left) {
      credits.push(entry);
      left = subCents(left, cost)!;
      continue;
    }
    const quote = entry.offer ? offerQuote(entry.offer, "credits") : null;
    if (lineUnits(entry.line) === 1 && entry.offer?.splittable === true && quote?.method === "credits") {
      const leg = splitLeg(left, quote.quoted);
      if (leg !== null) {
        split = { lineId: entry.line.id, legCents: leg, priceCents: quote.quoted };
        left = subCents(left, leg)!;
        continue;
      }
    }
    mana.push(entry);
  }

  if (credits.length === 0 && !split) return no({ reason: "noCreditsPart" });
  if (mana.length === 0 && !split) return no({ reason: "noManaPart" });

  const cartIndex = new Map(priced.map((p, i) => [p.line.id, i]));
  const inCart = (r: LineRefusal): LineRefusal => ({ ...r, index: cartIndex.get(r.lineId) ?? r.index });
  const byCredits = partitionCart(credits.map((e) => as(e, "credits")), session, quiet);
  const byMana = partitionCart(mana.map((e) => as(e, "mana")), session, quiet);
  const refusals = [...byCredits.refused, ...byMana.refused].map(inCart).sort((a, b) => a.index - b.index);
  if (refusals.length > 0) return no({ reason: "refused", refusals });

  const manaRequired = manaTotal(byMana.groups);
  if (manaRequired === null) return no({ reason: "overflow" });
  const manaBalance = balances.manaBalance;
  if (manaBalance != null && manaRequired > manaBalance) {
    return no({ reason: "manaShort", required: manaRequired, balance: manaBalance });
  }

  const creditsCents = subCents(balance, left)!;
  const lineIds = (lines: PricedLine[]) => lines.map((e) => e.line.id);
  return { ok: true, plan: { credits: lineIds(credits), split, mana: lineIds(mana), creditsCents } };
}
