
import { MAX_CREDIT_LINES_PER_GROUP } from "../model/settlement";

export interface ShopLine {
  contract: string;
  itemId: string;
  quantity: number;
}

/** The most a purchase buys at once: the web Shop's cap on a Credits group (one credit pays them all). */
export const MAX_PURCHASE_UNITS = MAX_CREDIT_LINES_PER_GROUP;

export const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** A uint256 in decimal: at most 78 digits, no leading zeros. */
export const UINT = /^(0|[1-9][0-9]{0,77})$/;

/** A cart record's stamp, as the cart writes it and a purchase request names it (`cartStamp`): one rule for both. */
export const CART_STAMP = /^[0-9A-Za-z-]{8,64}$/;

export const sameItem = (a: { contract: string; itemId: string }, b: { contract: string; itemId: string }): boolean =>
  a.contract === b.contract && a.itemId === b.itemId;
export const unitsOf = (lines: readonly { quantity: number }[]): number => lines.reduce((n, l) => n + l.quantity, 0);
