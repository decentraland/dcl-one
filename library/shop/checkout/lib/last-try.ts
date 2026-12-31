// What somebody reads before they choose to try once more beside an earlier try that may still go through (`Exit`), in the web
// Shop and the in-world one.
import type { Exit } from "../chain/attempts";

/** `mana`: what is allowed now, an amount that an earlier try could put back once it is spent, or any, which it could allow again once turned off. `byEmail`: an email account's, which has no wallet to look in. */
export type LastTry = { mana?: "exact" | "any"; byEmail: boolean };

export function lastTryText({ other, pays }: Pick<Exit, "other" | "pays">, { mana, byEmail }: LastTry): string {
  const wait = `ait a few minutes before you try again.${byEmail ? "" : " If it's pending in your wallet, cancel it there first."}`;
  const said =
    other || mana === "exact"
      ? `We couldn't confirm an earlier try to allow ${other ? "a different amount of" : "this"} MANA. It may still go through and replace the amount you allow now, even after you buy. W${wait}`
      : mana === "any"
        ? `We couldn't confirm your last try. It may still go through and allow all your MANA again, even if you turn that off later. W${wait}`
        : `We couldn't confirm your last try. It may still go through, so w${wait}`;
  return pays && !byEmail ? `${said} ${PAYS_TWICE}` : said;
}

/** Only where trying again is paid for. */
export const PAYS_TWICE = "If your last try also goes through, you may pay the network fee twice.";

/** How long the choice to try again waits before it answers: the press that brought the warning isn't a choice. */
const CHOICE_MS = 500;

/** Whether a press now answers a warning shown at `since`. */
export const answersWarning = (since: number, now = Date.now()): boolean => now - since >= CHOICE_MS;
