// @vitest-environment node
import { encodeFunctionResult, toFunctionSelector } from "viem";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { landNetwork } from "@shop/land/contracts";
import { ERC20_ABI } from "@shop/market/lib/contracts";
import { noteSent, resetSentForTests } from "@shop/market/lib/sent";
import { CHAIN } from "@shop/model/chain";
import { setRpcTransport } from "../market/lib/rpc";
import { READ_TIMEOUT_MS } from "../market/lib/tx";
import { lookAtName, type NameWait } from "./lookAtName";
import { NAME_PRICE_WEI, pollAcrossNameStatus, registrarAbi } from "./names";

const HASH = `0x${"a".repeat(64)}`;
const BUYER = "0x0000000000000000000000000000000000000b0b";
const OTHER = "0x0000000000000000000000000000000000000c0c";
const NET = landNetwork(CHAIN.ETHEREUM);

describe("lookAtName", () => {
  /** The receipt's status by chain, and the accounts' mined count once another transaction took this one's nonce (7). */
  let receipts: Partial<Record<number, "0x0" | "0x1">>;
  let mined: bigint;
  /** The NAME's owner, null while nobody has it, and what the controller may take; "down" answers as an error. */
  let owner: string | null | "down";
  let allowed: bigint | "down";
  let asked: string[];
  /** The block each registrar read asked for, and what the node answers for the latest one when it is behind. */
  let blocks: unknown[];
  let behind: boolean;
  let restore: () => void;

  beforeEach(() => {
    resetSentForTests();
    noteSent(HASH, BUYER);
    receipts = {};
    mined = 7n;
    owner = null;
    allowed = "down";
    asked = [];
    blocks = [];
    behind = false;
    restore = setRpcTransport(async (chainId, method, params) => {
      if (method === "eth_getTransactionReceipt") return receipts[chainId] ? { status: receipts[chainId] } : null;
      if (method === "eth_getTransactionByHash") return { hash: HASH, from: BUYER, nonce: "0x7" };
      if (method === "eth_blockNumber") return "0x10";
      if (method === "eth_getTransactionCount") return `0x${mined.toString(16)}`;
      const { to, data } = params[0] as { to: string; data: string };
      asked.push(`${chainId}:${to.toLowerCase()}`);
      if (data.startsWith(toFunctionSelector("available(string)"))) {
        blocks.push(params[1]);
        if (owner === "down") throw new Error("the node is down");
        return encodeFunctionResult({ abi: registrarAbi, functionName: "available", result: owner === null || (behind && params[1] === "latest") });
      }
      if (data.startsWith(toFunctionSelector("ownerOf(uint256)"))) {
        blocks.push(params[1]);
        if (owner === null || owner === "down") throw new Error("execution reverted");
        return encodeFunctionResult({ abi: registrarAbi, functionName: "ownerOf", result: owner as `0x${string}` });
      }
      if (allowed === "down") throw new Error("the node is down");
      return encodeFunctionResult({ abi: ERC20_ABI, functionName: "allowance", result: allowed } as never);
    });
  });
  afterEach(() => restore());

  const look = (waits: NameWait, across: unknown = { status: "pending" }) =>
    lookAtName({
      waits,
      hash: HASH,
      name: "Nacho",
      buyer: BUYER,
      ethChain: CHAIN.ETHEREUM,
      creditsChain: CHAIN.POLYGON,
      across: () => pollAcrossNameStatus(HASH, { maxAttempts: 1, fetchImpl: async () => new Response(JSON.stringify(across)) }),
    });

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
    mined = 8n;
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
    ["registration, with the NAME still free", "registration", null, "down"],
    ["registration, with the NAME somebody else's", "registration", OTHER, "down"],
    ["approval", "approval", null, 0n],
    ["clearing", "clearing", null, 1n],
    ["payment from the buyer's wallet", "payment", null, "down"],
  ] as const)("says that a %s is dropped once another transaction took its nonce and it did nothing", async (_, waits, has, allows) => {
    owner = has;
    allowed = allows;
    expect(await look(waits)).toBe("waiting");
    mined = 8n;
    expect(await look(waits)).toBe("dropped");
    receipts = { [CHAIN.ETHEREUM]: "0x1", [CHAIN.POLYGON]: "0x1" };
    expect(await look(waits)).toBe("confirmed");
  });

  it("reads the registrar at the block the registration's nonce was counted at, so a node far behind can't make it look cancelled", async () => {
    owner = BUYER;
    behind = true;
    expect(await look("registration")).toBe("waiting");
    expect(blocks).toEqual(["latest"]);
    blocks = [];
    mined = 8n;
    expect(await look("registration")).toBe("confirmed");
    expect(blocks).toEqual(["0xf", "0xf"]);
  });

  it("reads the registrar as it is now for a payment, whose block is another chain's", async () => {
    owner = BUYER;
    mined = 8n;
    expect(await look("payment")).toBe("confirmed");
    expect(blocks).toEqual(["latest", "latest"]);
  });

  it("never says dropped while it can't read what it did, nor for a payment relayed for the buyer", async () => {
    mined = 8n;
    owner = "down";
    expect([await look("registration"), await look("payment"), await look("approval"), await look("clearing")]).toEqual(["waiting", "waiting", "waiting", "waiting"]);
    owner = null;
    expect(await look("crossing")).toBe("waiting");
    expect(await look("payment")).toBe("dropped");
    // The wallet only signed it: nothing notes it as sent.
    resetSentForTests();
    expect(await look("payment")).toBe("waiting");
  });

  it.each([
    ["never answers", () => new Promise<never>(() => {})],
    ["fails", () => Promise.reject(new Error("down"))],
  ])("goes by the registrar alone when the bridge %s, and waits no longer than a read may take", async (_, across) => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const crossing = async () => {
      const found = lookAtName({ waits: "crossing", hash: HASH, name: "Nacho", buyer: BUYER, ethChain: CHAIN.ETHEREUM, creditsChain: CHAIN.POLYGON, across });
      await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
      return found;
    };
    expect(await crossing()).toBe("waiting");
    owner = BUYER;
    expect(await crossing()).toBe("confirmed");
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
    owner = "down";
    expect(await look("crossing", across)).toBe(found);
  });
});
