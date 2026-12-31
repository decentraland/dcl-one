/** What the web Shop says of a purchase that stopped because only its discount ended. */
export const DISCOUNT_ENDED = "This discount has ended, so nothing was bought. Refresh the page to see the current price.";

/** What the buyer reads of a purchase that stopped: `message`, unless the check before it proved that only its discount ended. */
export const stoppedText = ({ message, discountEnded, maybeSent }: { message: string; discountEnded?: boolean; maybeSent?: true }): string => (discountEnded && !maybeSent ? DISCOUNT_ENDED : message);
