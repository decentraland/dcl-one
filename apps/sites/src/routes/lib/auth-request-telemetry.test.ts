import { describe, expect, it } from "vitest";

import { describeRequest } from "./auth-request-telemetry";
import type { TransactionRoute } from "./auth-request-route";

const ACCOUNT = "0x1234567890abcdef1234567890abcdef12345678";
const TO = "0xfef5c99885c3036e591b6e6db52482891834a5f4";

const relayed = (kind: "mana" | "collection", functionName: string) =>
  ({
    kind: "relayed",
    contract: { kind, address: TO, name: "Decentraland Collection", version: "2", chainId: 137, abi: [] },
    call: { functionName, args: [], argNames: [], forwardsCall: false },
    to: TO,
    data: "0xa9059cbb",
  }) as unknown as TransactionRoute;

const plain = { transfer: null, credits: null } as const;

describe("describeRequest", () => {
  it("names a relayed Decentraland call by its contract and function, and its tip or gift screen", () => {
    expect(
      describeRequest({ method: "eth_sendTransaction", params: [], route: relayed("mana", "transfer"), transfer: "tip", credits: null }),
    ).toEqual({ kind: "dcl_transaction", contractName: "MANA", functionName: "transfer", relayed: true, branded: "tip" });
    expect(
      describeRequest({ method: "eth_sendTransaction", params: [], route: relayed("collection", "safeTransferFrom"), ...plain }),
    ).toEqual({ kind: "dcl_transaction", contractName: "Collection", functionName: "safeTransferFrom", relayed: true, branded: null });
  });

  it("tells a call to another contract from a plain transfer, both handed to the wallet", () => {
    const wallet = { kind: "wallet" } as const;
    expect(
      describeRequest({ method: "eth_sendTransaction", params: [{ from: ACCOUNT, to: TO, data: "0xa9059cbb" }], route: wallet, ...plain }),
    ).toEqual({ kind: "unknown_transaction", reason: "unknown_contract" });
    expect(
      describeRequest({ method: "eth_sendTransaction", params: [{ from: ACCOUNT, to: TO, value: "0x1", data: "0x" }], route: wallet, ...plain }),
    ).toEqual({ kind: "native_transfer" });
  });

  it("names a credits purchase by how the page could show it", () => {
    const purchase = (credits: "screen" | "generic" | "refused") =>
      describeRequest({ method: "eth_signTypedData_v4", params: [ACCOUNT, "{}"], route: null, transfer: null, credits });
    expect(purchase("screen")).toEqual({
      kind: "dcl_meta_transaction",
      contractName: "CreditsManager",
      functionName: "useCredits",
      credits: "recognized",
    });
    expect(purchase("generic")).toMatchObject({ credits: "unverified" });
    expect(purchase("refused")).toMatchObject({ credits: "refused" });
  });

  it("names any other signature by its kind, and nothing of what it signs", () => {
    expect(describeRequest({ method: "personal_sign", params: ["0x48656c6c6f", ACCOUNT], route: null, ...plain })).toEqual({
      kind: "personal_sign",
    });
    expect(describeRequest({ method: "eth_signTypedData_v4", params: [ACCOUNT, "{}"], route: null, ...plain })).toEqual({
      kind: "unknown_typed_data",
    });
  });
});
