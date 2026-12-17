import { afterEach, describe, expect, it } from "vitest";

import { CHAIN } from "@shop/model/chain";
import { ERC20_ABI, ERC721_ABI, manaToken } from "@shop/market/lib/contracts";
import { resetSentForTests } from "@shop/market/lib/sent";
import { BOOK } from "@shop/payment/fixtures";
import { fakeChain } from "../testing";
import { lookAtApproval, lookAtClearing, lookAtSale } from "./lookAtPurchase";

const HASH = `0x${"a".repeat(64)}`;
const TOKEN = { contractAddress: BOOK.land, tokenId: "42" };
const SPENDER = `0x${"5".repeat(40)}`;
let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

/** Ethereum, with the transaction's receipt and what it would have changed. `down`: that second read fails. `over`: its nonce is used. */
const chain = (receipt: "mined" | "reverted" | "none", state: { owner?: string; allowed?: bigint; down?: boolean; over?: boolean }) => {
  resetSentForTests();
  const answer = (value: unknown) => () => {
    if (state.down) throw new Error("the node is down");
    return value;
  };
  restore = fakeChain({
    contracts: {
      [TOKEN.contractAddress]: { abi: ERC721_ABI, answer: answer(state.owner) },
      [manaToken(CHAIN.ETHEREUM).address]: { abi: ERC20_ABI, answer: answer(state.allowed) },
    },
    nonces: new Map([[HASH, 7]]),
    mined: () => (state.over ? 8 : 7),
    ...(receipt === "none" ? { pending: new Set([HASH]) } : receipt === "reverted" ? { reverted: new Set([HASH]) } : {}),
  });
};

describe("lookAtSale", () => {
  it.each([
    ["confirmed when it mined", "mined", { owner: BOOK.buyer }, "confirmed"],
    ["confirmed when the token is the buyer's, though that hash never mined", "none", { owner: BOOK.buyer }, "confirmed"],
    ["reverted when it reverted and the token isn't the buyer's", "reverted", { owner: BOOK.reseller }, "reverted"],
    ["waiting with no receipt and the token still the seller's", "none", { owner: BOOK.reseller }, "waiting"],
    ["as its receipt says when the owner can't be read", "mined", { down: true }, "confirmed"],
    ["dropped when its nonce was used and the token is still the seller's", "none", { owner: BOOK.reseller, over: true }, "dropped"],
    ["confirmed when the one that used its nonce bought the token", "none", { owner: BOOK.buyer, over: true }, "confirmed"],
    ["waiting when its nonce was used and the owner can't be read", "none", { down: true, over: true }, "waiting"],
    ["reverted, and not dropped, when it used its own nonce", "reverted", { owner: BOOK.reseller, over: true }, "reverted"],
  ] as const)("is %s", async (_what, receipt, state, look) => {
    chain(receipt, state);
    expect(await lookAtSale(CHAIN.ETHEREUM, HASH, TOKEN, BOOK.buyer)).toBe(look);
  });
});

describe("lookAtClearing", () => {
  it.each([
    ["confirmed when it mined", "mined", { allowed: 3n }, "confirmed"],
    ["confirmed when nothing is allowed, though that hash never mined", "none", { allowed: 0n }, "confirmed"],
    ["waiting with no receipt and something still allowed", "none", { allowed: 3n }, "waiting"],
    ["dropped when its nonce was used and something is still allowed", "none", { allowed: 3n, over: true }, "dropped"],
    ["reverted when it reverted", "reverted", { allowed: 3n }, "reverted"],
    ["as its receipt says when the allowance can't be read", "none", { down: true }, "waiting"],
  ] as const)("is %s", async (_what, receipt, state, look) => {
    chain(receipt, state);
    expect(await lookAtClearing(CHAIN.ETHEREUM, HASH, BOOK.buyer, SPENDER)).toBe(look);
  });
});

describe("lookAtApproval", () => {
  it.each([
    ["confirmed when it mined", "mined", { allowed: 10n }, "confirmed"],
    ["confirmed when the amount is allowed, though that hash never mined", "none", { allowed: 10n }, "confirmed"],
    ["waiting with no receipt and less allowed", "none", { allowed: 9n }, "waiting"],
    ["dropped when its nonce was used and less is allowed", "none", { allowed: 9n, over: true }, "dropped"],
    ["reverted when it reverted", "reverted", { allowed: 0n }, "reverted"],
    ["as its receipt says when the allowance can't be read", "none", { down: true }, "waiting"],
  ] as const)("is %s", async (_what, receipt, state, look) => {
    chain(receipt, state);
    expect(await lookAtApproval(CHAIN.ETHEREUM, HASH, BOOK.buyer, SPENDER, 10n)).toBe(look);
  });
});
