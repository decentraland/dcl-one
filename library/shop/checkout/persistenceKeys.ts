/** Keys shared by existing Shop tabs and persisted carts. */
export const CART_KEY_PREFIX = "dcl-shop-cart:v1:";
export const CHECKOUT_KEY_PREFIX = "dcl-shop-checkout:v1:";
/** Before the account: the ids its Credits were asked for under, until they come back. */
export const CREDIT_REQUESTS_KEY_PREFIX = "dcl-shop-credit-requests:v1:";
/** Before the account: the credits whose purchase this browser saw go through (credits/spentCredits). */
export const SPENT_CREDITS_KEY_PREFIX = "dcl-shop-spent-credits:v1:";
/** The credits whose purchase this browser ended without buying (credits/endedCredits), whoever's they are. */
export const ENDED_CREDITS_KEY = "dcl-shop-ended-credits:v1";
export const ANONYMOUS = "anonymous";
/** Before the cart's own keys, in the tab's session storage: the cart and checkout of `lineId`'s Buy now. */
export const buyNowNamespace = (lineId: string) => `dcl-shop-buynow:v1:${lineId}:`;
export const RESUME_CART_KEY = "dcl_shop_resume_cart";

export type GrantTarget = { chainId: number; contractAddress: string; spenderAddress: string };

function grantScope(auth: GrantTarget, account: string): string {
  return `${account.toLowerCase()}:${auth.chainId}:${auth.contractAddress.toLowerCase()}:${auth.spenderAddress.toLowerCase()}`;
}

export function pendingGrantKey(auth: GrantTarget, account: string): string {
  return `dcl-shop-exact-grant:v2:${grantScope(auth, account)}`;
}

/** A direct approval (off the relay's chain, from the buyer's wallet) handed to the wallet and not answered yet. */
export function directGrantKey(auth: GrantTarget, account: string): string {
  return `dcl-shop-direct-grant:v1:${grantScope(auth, account)}`;
}

export function exactGrantLock(auth: GrantTarget, account: string): string {
  return `dcl-shop-exact-grant:${grantScope(auth, account)}`;
}

/** Held by the one page of this browser that signs or sends a MANA payment of `account`. */
export function manaPaymentLock(account: string): string {
  return `dcl-shop-mana-payment:${account.toLowerCase()}`;
}

export function splitHoldKey(account: string | null, lineId: string): string {
  return `dcl-shop-buynow-split:v1:${account?.toLowerCase() ?? ANONYMOUS}:${lineId}`;
}

export function splitHoldLockName(account: string, lineId: string): string {
  return `dcl-shop-buynow-split:${account.toLowerCase()}:${lineId}`;
}
