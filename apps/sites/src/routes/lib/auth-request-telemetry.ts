// from: auth@e081cc6:src/components/Pages/RequestPage/classifyRequest.ts (describeClassification, the kinds and reasons).
// decentraland/auth is Apache-2.0.
// What `Request classified` says of a request, in upstream's kinds, from what this page decided once it loaded it: where
// its transaction goes (auth-request-route.ts), the tip or gift screen (auth-transfer.ts) and the credits purchase
// (auth-credits-review.ts). Kinds, contract and function names and reasons only, never a payload or an address.
import type { RequestSummary } from "@/features/auth/telemetry";

import type { TransactionRoute } from "./auth-request-route";

/** What the credits review made of a typed-data request: its screen, the generic card, a refusal, or not a purchase. */
export type CreditsVerdict = "screen" | "generic" | "refused" | null;

const CONTRACT_NAMES = { mana: "MANA", collection: "Collection" } as const;

/** Upstream's `credits` value: a purchase the page shows as one is `recognized`, any other its reason. */
const CREDITS_STATUS: Record<Exclude<CreditsVerdict, null>, string> = {
  screen: "recognized",
  generic: "unverified",
  refused: "refused",
};

function hasCallData(params: unknown[]): boolean {
  const tx = params[0];
  if (!tx || typeof tx !== "object") return false;
  const data = (tx as { data?: unknown; input?: unknown }).data ?? (tx as { input?: unknown }).input;
  return typeof data === "string" && data !== "" && data !== "0x";
}

export function describeRequest(request: {
  method: string;
  params: unknown[];
  route: TransactionRoute | null;
  transfer: "tip" | "gift" | null;
  credits: CreditsVerdict;
}): RequestSummary {
  const { method, params, route, transfer, credits } = request;
  if (route?.kind === "relayed") {
    return {
      kind: "dcl_transaction",
      contractName: CONTRACT_NAMES[route.contract.kind],
      functionName: route.call.functionName,
      relayed: true,
      branded: transfer,
    };
  }
  if (method === "eth_sendTransaction") {
    // Every other transaction goes to the wallet as it is: to a contract this page doesn't relay, or a plain transfer.
    return hasCallData(params) ? { kind: "unknown_transaction", reason: "unknown_contract" } : { kind: "native_transfer" };
  }
  if (credits) {
    return {
      kind: "dcl_meta_transaction",
      contractName: "CreditsManager",
      functionName: "useCredits",
      credits: CREDITS_STATUS[credits],
    };
  }
  if (method === "personal_sign") return { kind: "personal_sign" };
  if (method.startsWith("eth_signTypedData")) return { kind: "unknown_typed_data" };
  return { kind: method };
}
