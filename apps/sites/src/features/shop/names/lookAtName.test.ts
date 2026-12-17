// @vitest-environment node
import { encodeFunctionResult, toFunctionSelector } from "viem";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { landNetwork } from "@shop/land/contracts";
import { ERC20_ABI, ERC721_ABI } from "@shop/market/lib/contracts";
import { CHAIN } from "@shop/model/chain";
import { setRpcTransport } from "../market/lib/rpc";
import { lookAtName, type NameWait } from "./lookAtName";
import { NAME_PRICE_WEI } from "./names";

const HASH = `0x${"a".repeat(64)}`;
const BUYER = "0x0000000000000000000000000000000000000b0b";
const OTHER = "0x0000000000000000000000000000000000000c0c";
const NET = landNetwork(CHAIN.ETHEREUM);

describe("lookAtName", () => {
  /** The receipt's status by chain, the NAME's owner and what the controller may take; null answers as an error. */
  let receipts: Partial<Record<number, "0x0" | "0x1">>;
  let owner: string | null;
  let allowed: bigint | null;
  let asked: string[];
  let restore: () => void;

  beforeEach(() => {
    receipts = {};
    owner = null;
    allowed = null;
    asked = [];
    restore = setRpcTransport(async (chainId, method, params) => {
      if (method === "eth_getTransactionReceipt") {
        asked.push(`${chainId}:receipt:${String(params[0])}`);
        return receipts[chainId] ? { status: receipts[chainId] } : null;
      }
      const { to, data } = params[0] as { to: string; data: string };
      asked.push(`${chainId}:${to.toLowerCase()}`);
      if (data.startsWith(toFunctionSelector("ownerOf(uint256)"))) {
        if (owner === null) throw new Error("execution reverted");
        return encodeFunctionResult({ abi: ERC721_ABI, functionName: "ownerOf", result: owner as `0x${string}` });
      }
      if (allowed === null) throw new Error("the node is down");
      return encodeFunctionResult({ abi: ERC20_ABI, functionName: "allowance", result: allowed } as never);
    });
  });
  afterEach(() => restore());

  const look = (waits: NameWait, across: unknown = { status: "pending" }) =>
    lookAtName({ waits, hash: HASH, name: "Nacho", buyer: BUYER, ethChain: CHAIN.ETHEREUM, creditsChain: CHAIN.POLYGON, acrossPoll: { fetchImpl: async () => new Response(JSON.stringify(across)) } });

  it.each([
    ["clearing", CHAIN.ETHEREUM],
    ["approval", CHAIN.ETHEREUM],
    ["registration", CHAIN.ETHEREUM],
    ["payment-approval", CHAIN.POLYGON],
    ["payment", CHAIN.POLYGON],
  ] as const)("tells how the %s ended by its receipt on chain %s, and waits without one", async (waits, chain) => {
    expect(await look(waits)).toBe("waiting");
    receipts = { [chain]: "0x1" };
    expect(await look(waits)).toBe("confirmed");
    receipts = { [chain]: "0x0" };
    expect(await look(waits)).toBe("reverted");
    receipts = { [chain === CHAIN.POLYGON ? CHAIN.ETHEREUM : CHAIN.POLYGON]: "0x1" };
    expect(await look(waits)).toBe("waiting");
  });

  it.each(["registration", "payment", "crossing"] as const)("takes a NAME that is the buyer's as the end of the %s, whatever its hash says", async (waits) => {
    owner = OTHER;
    expect(await look(waits)).toBe("waiting");
    owner = BUYER;
    expect(await look(waits)).toBe("confirmed");
    expect(asked).toContain(`${CHAIN.ETHEREUM}:${NET.nameRegistrar}`);
  });

  it("takes an allowance that covers the price as the end of an approval, and no allowance as the end of a clearing", async () => {
    allowed = NAME_PRICE_WEI - 1n;
    expect([await look("approval"), await look("clearing")]).toEqual(["waiting", "waiting"]);
    allowed = NAME_PRICE_WEI;
    expect([await look("approval"), await look("clearing")]).toEqual(["confirmed", "waiting"]);
    allowed = 0n;
    expect([await look("approval"), await look("clearing")]).toEqual(["waiting", "confirmed"]);
  });

  it.each([
    [{ status: "pending" }, "waiting"],
    [{ status: "filled" }, "waiting"],
    [{ status: "filled", actionsSucceeded: true }, "confirmed"],
    [{ status: "filled", actionsSucceeded: false }, "reverted"],
    [{ status: "refunded" }, "reverted"],
    [{ status: "expired" }, "reverted"],
  ])("reads the crossing's %j as %s", async (across, found) => {
    expect(await look("crossing", across)).toBe(found);
  });
});
