// Where a browser wallet's signing-intent mismatches are counted (`intentProvider.ts`), and the in-app wallet's refused
// Ethereum sends. Its own module, with no runtime imports, so a host can set the reporter at start-up without loading
// the checks.
import type { EthereumPurchaseIntent } from "./sendIntent";
import type { BoundKind, MismatchReason, SigningIntent } from "./signingIntent";

/**
 * A mismatch, as it is reported: which operation, which request (typed data, or `send` for an Ethereum purchase's
 * transaction), which part. Never a value, an address, a token or a transaction.
 */
export interface IntentMismatchReport {
  readonly intent: SigningIntent["kind"] | EthereumPurchaseIntent["kind"] | "unknown";
  readonly kind: BoundKind | "send";
  readonly reason: MismatchReason | "unconfirmed" | "spent" | "account";
}

let reporter: ((report: IntentMismatchReport) => void) | null = null;

/** Where the mismatches go: the host sets it once (Sites: its telemetry); null unsets it. */
export function setIntentMismatchReporter(report: ((report: IntentMismatchReport) => void) | null): void {
  reporter = report;
}

/** Hands one mismatch to the reporter, if one is set. A reporter that fails never stops the wallet being asked. */
export function reportIntentMismatch(report: IntentMismatchReport): void {
  try {
    reporter?.(report);
  } catch {
    // Counting is best effort; the request goes on either way.
  }
}
