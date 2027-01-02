import { CODE_COUNT_LOCKED } from "./login-codes.mts";
import type { Mainnets } from "./email-funds.mts";

const inbox = ["E2E_INBOX_ADDRESS", "E2E_INBOX_HOST", "E2E_INBOX_USER", "E2E_INBOX_PASSWORD"];
const missing = (names: string[]) => (names.length === 1 ? "Missing setting " : "Missing settings ") + names.join(" and ");

/** Why the claim of UC-30c doesn't start. */
const RENTS: Record<string, string | undefined> = {
  "email-rent-record": "There is no complete record of the rent, which the claim needs.",
  "email-rent-login": "The inbox isn't the one of the recorded rent.",
  "email-rent-land": "E2E_EMAIL_RENTED_LAND isn't the LAND of the recorded rent.",
  "email-rent-other": "The Rentals contract doesn't hold that LAND under the recorded rental to B.",
  "email-rent-running": "The rental hasn't ended yet.",
  "email-rent-unlisted": "The Shop doesn't show the recorded rental as rented by B.",
};
/** The message may contain the entire reply from the page. Return only labels we control. */
export function emailFailure(error: unknown, nodes?: Mainnets, fallback: "email-run-failed" | "email-setup-failed" = "email-run-failed"): string {
  if (!(error instanceof Error) || typeof error.message !== "string") return fallback;
  const message = error.message;
  if (message === CODE_COUNT_LOCKED) return CODE_COUNT_LOCKED;
  if (message === "email-account-locked")
    return "The email account is locked by an active or interrupted run. Check the run and its transactions before clearing a leftover lock.";
  if (message === "email-lock-unavailable") return "Could not lock the email account for this run";
  if (message === "email-quote-near-limit")
    return "The Shop's fee quote is too close to this run's limits. The case was not claimed, so it can run later.";
  if (message === "email-sale-date") return "The listing's last day is about to change. The case was not claimed, so it can run after midnight.";
  const rent = RENTS[message];
  if (rent) return rent + " The case was not claimed.";
  if (message === "email-quote-unread") return "Could not read the Shop's fee quote. The case was not claimed, so it can run later.";
  if (nodes && message === "set E2E_RPC_MAINNET and E2E_RPC_POLYGON to HTTPS endpoints for the two mainnets") {
    const settings = [["E2E_RPC_MAINNET", nodes.ethereum], ["E2E_RPC_POLYGON", nodes.polygon]] as const;
    const absent = settings.filter(([, value]) => !value?.trim()).map(([name]) => name);
    if (absent.length) return missing(absent);
    for (const [name, value] of settings)
      if (value && URL.parse(value)?.protocol !== "https:") return "Check HTTPS setting " + name;
  }
  if (message.startsWith("the inbox also needs ")) {
    const absent = inbox.filter(name => message.includes(name));
    if (absent.length && message === "the inbox also needs " + absent.join(" and ")) return missing(absent);
  }
  for (const name of ["E2E_TREASURY_KEY", "E2E_SELLER_KEY", "E2E_BUYER_KEY"])
    if (message === name + " is not set: export it, or put it in the file E2E_ENV_FILE names (see README)") return missing([name]);
  if (/^the email account's mainnet check failed on chain (1|137)$/.test(message)) return "Mainnet check failed";
  if (/^the email account needs confirmed zero balances on chain (1|137)$/.test(message)) return "Mainnet check could not confirm a zero balance";
  if (/^no code came to the inbox in \d+ s$/.test(message)) return "The sign-in code did not arrive";
  if (message.startsWith("the page refuses the address:"))
    return /failed to fetch|network error|networkerror|load failed/i.test(message)
      ? "Could not reach the sign-in service" : "The sign-in service refused the request";
  return fallback;
}
