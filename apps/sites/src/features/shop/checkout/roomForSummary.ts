import { heightInChrome } from "@dcl/one-ui";

/**
 * A ref for the cart's summary. On a phone it is fixed over the end of the page, which leaves as much room under it as it
 * is tall (cartpage.css): a notice, a reason the cart can't be paid or a second way to pay each make it taller.
 */
export const roomForSummary = (summary: HTMLElement | null) => heightInChrome(summary, "--shop-cart-summary-h");
