import { encodeFunctionData, parseAbi } from "viem";
import { afterEach, expect, it, vi } from "vitest";

import { AttemptEndedError, AttemptStaleError, type AttemptReads } from "@shop/checkout/chain/attempts";
import { reviewAttempt } from "@shop/model/review";
import { inTurn, keepData, seenForForm, seenNow } from "./chain/attempts";

const data = encodeFunctionData({ abi: parseAbi(["function setApprovalForAll(address,bool)"]), functionName: "setApprovalForAll", args: [`0x${"2".repeat(40)}`, true] });
const call = { chainId: 137, from: `0x${"1".repeat(40)}`, to: `0x${"3".repeat(40)}`, data };
let nonce = 0n;
const reads: AttemptReads = { nonce: async () => nonce, over: async () => false };
const sent = vi.fn();
const press = (seen: ReturnType<typeof seenNow>) =>
  inTurn(call, "relay", { review: reviewAttempt(seen), reads }, async (turn) => {
    turn.open(turn.nonce ?? nonce);
    sent();
  });
let release = () => {};
afterEach(() => {
  release();
  sent.mockClear();
  nonce = 0n;
});

it("goes on from a request that ended only once the page's data was read again", async () => {
  let current = true;
  const readAgain = vi.fn(() => void (current = false));
  release = keepData({ readAgain, current: () => current });
  let form = seenForForm(null);
  await press(form);
  nonce = 1n;
  await expect(press(form)).rejects.toBeInstanceOf(AttemptEndedError);
  expect(readAgain).toHaveBeenCalledTimes(1);
  // Its data hasn't arrived, or its read failed: another press sends nothing, and asks for it again.
  form = seenForForm(form);
  await expect(press(form)).rejects.toBeInstanceOf(AttemptStaleError);
  expect(sent).toHaveBeenCalledTimes(1);
  current = true;
  await press(seenForForm(form));
  expect(sent).toHaveBeenCalledTimes(2);
});

it("holds back a form opened while the page's data is being read again", async () => {
  release = keepData({ readAgain() {}, current: () => false });
  await expect(press(seenForForm(null))).rejects.toBeInstanceOf(AttemptStaleError);
  expect(sent).not.toHaveBeenCalled();
});

it("holds back a form that was open while another one's request ended", async () => {
  const [first, second] = [seenNow(), seenNow()];
  await press(first);
  nonce = 1n;
  await expect(press(first)).rejects.toBeInstanceOf(AttemptEndedError);
  await expect(press(second)).rejects.toBeInstanceOf(AttemptStaleError);
  expect(sent).toHaveBeenCalledTimes(1);
});
