import type { Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CHAIN } from "../../model/chain";
import { ReviewEndedError } from "../../model/review";
import { landNetwork } from "../../land/contracts";
import { NAME_PRICE_WEI } from "../../names/name";
import { manaToken } from "./contracts";
import { confirmIntent, intentProvider, IntentRefusedError, registerBoundSender, registerBoundSigner, type BoundSend } from "./intentProvider";
import { setIntentMismatchReporter, type IntentMismatchReport } from "./intentReports";
import { approveCallData, resetCallData, sendRequestParams, venueCallData, type EthereumPurchaseIntent, type SendRequest } from "./sendIntent";

type Request = (args: { method: string; params?: unknown }) => Promise<unknown>;

const ACCOUNT = `0x${"a1".repeat(20)}`;
const CONTROLLER = landNetwork(CHAIN.ETHEREUM).nameController.toLowerCase();
const MANA = manaToken(CHAIN.ETHEREUM).address.toLowerCase();
const HASH = `0x${"ab".repeat(32)}` as Hex;

const purchase = (): EthereumPurchaseIntent => ({
  kind: "ethereumPurchase",
  account: ACCOUNT,
  chainId: CHAIN.ETHEREUM,
  venue: { kind: "name", controller: CONTROLLER, name: "juanito" },
  approve: { token: MANA, spender: CONTROLLER, amount: NAME_PRICE_WEI, reset: false },
  fee: { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, gas: { approve: 60_000n, buy: 300_000n } },
  clock: null,
});

function step(intent: EthereumPurchaseIntent, which: "approve" | "buy"): { method: string; params: unknown[] } {
  const tx: SendRequest = {
    chainId: CHAIN.ETHEREUM,
    from: ACCOUNT,
    to: which === "approve" ? MANA : CONTROLLER,
    data: which === "approve" ? approveCallData(intent)! : venueCallData(intent),
    value: 0n,
    gas: which === "approve" ? 60_000n : 300_000n,
    maxFeePerGas: 40_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
  };
  return { method: "eth_sendTransaction", params: [sendRequestParams(tx)] };
}

describe("intentProvider with an Ethereum purchase", () => {
  let wallet: { request: ReturnType<typeof vi.fn<Request>> };
  let send: ReturnType<typeof vi.fn<BoundSend>>;
  let reports: IntentMismatchReport[];

  beforeEach(() => {
    wallet = { request: vi.fn<Request>(async () => "plain") };
    send = vi.fn<BoundSend>(async () => HASH);
    registerBoundSender(wallet, send, () => 1);
    reports = [];
    setIntentMismatchReporter((report) => reports.push(report));
  });

  afterEach(() => {
    setIntentMismatchReporter(null);
  });

  describe("when the steps come in order", () => {
    it("should send each through the bound sender, never the plain request, and answer its hash", async () => {
      const intent = confirmIntent(purchase());
      const live = () => true;
      const bound = intentProvider(wallet, intent, live);
      await expect(bound.request(step(intent, "approve"))).resolves.toBe(HASH);
      await expect(bound.request(step(intent, "buy"))).resolves.toBe(HASH);
      expect(send.mock.calls.map(([, , which]) => which)).toEqual(["approve", "buy"]);
      // The sender reads the confirmation again once the wallet has signed.
      expect(send.mock.calls.map((call) => call[3])).toEqual([live, live]);
      expect(wallet.request).not.toHaveBeenCalled();
    });
  });

  describe("when the allowance is reset first", () => {
    it("should send the reset, the approve and the purchase, each once and in order", async () => {
      const base = purchase();
      const intent = confirmIntent({ ...base, approve: { ...base.approve!, reset: true } });
      const bound = intentProvider(wallet, intent, () => true);
      const reset = step(intent, "approve");
      (reset.params[0] as Record<string, string>).data = resetCallData(intent)!;
      await bound.request(reset);
      await bound.request(step(intent, "approve"));
      await bound.request(step(intent, "buy"));
      expect(send.mock.calls.map(([, , which]) => which)).toEqual(["reset", "approve", "buy"]);
      await expect(bound.request(step(intent, "buy"))).rejects.toBeInstanceOf(IntentRefusedError);
    });
  });

  describe("when a step is asked again", () => {
    it("should refuse it and report the step", async () => {
      const intent = confirmIntent(purchase());
      const bound = intentProvider(wallet, intent, () => true);
      await bound.request(step(intent, "approve"));
      await expect(bound.request(step(intent, "approve"))).rejects.toBeInstanceOf(IntentRefusedError);
      expect(send).toHaveBeenCalledTimes(1);
      expect(reports).toEqual([{ intent: "ethereumPurchase", kind: "send", reason: "step" }]);
    });

    it("should refuse anything once every step went", async () => {
      const intent = confirmIntent(purchase());
      const bound = intentProvider(wallet, intent, () => true);
      await bound.request(step(intent, "approve"));
      await bound.request(step(intent, "buy"));
      await expect(bound.request(step(intent, "buy"))).rejects.toBeInstanceOf(IntentRefusedError);
      expect(reports.at(-1)?.reason).toBe("spent");
    });
  });

  describe("when the purchase comes before the approve", () => {
    it("should refuse it", async () => {
      const intent = confirmIntent(purchase());
      await expect(intentProvider(wallet, intent, () => true).request(step(intent, "buy"))).rejects.toBeInstanceOf(IntentRefusedError);
      expect(send).not.toHaveBeenCalled();
    });
  });

  describe("when the wallet sends on another chain than the intent's", () => {
    it("should refuse it and report the chain", async () => {
      const elsewhere = { request: vi.fn<Request>(async () => "plain") };
      registerBoundSender(elsewhere, send, () => 11155111);
      const intent = confirmIntent(purchase());
      await expect(intentProvider(elsewhere, intent, () => true).request(step(intent, "approve"))).rejects.toBeInstanceOf(IntentRefusedError);
      expect(send).not.toHaveBeenCalled();
      expect(reports.at(-1)?.reason).toBe("chain");
    });
  });

  describe("when the intent was not confirmed", () => {
    it("should refuse every step", async () => {
      const intent = purchase() as never;
      await expect(intentProvider(wallet, intent, () => true).request(step(purchase(), "approve"))).rejects.toBeInstanceOf(IntentRefusedError);
      expect(reports).toEqual([{ intent: "ethereumPurchase", kind: "send", reason: "unconfirmed" }]);
    });
  });

  describe("when the review has ended", () => {
    it("should send nothing and leave the step unspent", async () => {
      const intent = confirmIntent(purchase());
      let live = false;
      const bound = intentProvider(wallet, intent, () => live);
      await expect(bound.request(step(intent, "approve"))).rejects.toBeInstanceOf(ReviewEndedError);
      live = true;
      await expect(bound.request(step(intent, "approve"))).resolves.toBe(HASH);
    });
  });

  describe("when the wallet has no bound sender", () => {
    it("should refuse, never passing the send to the wallet", async () => {
      const browser = { request: vi.fn<Request>(async () => "sent by the browser") };
      const intent = confirmIntent(purchase());
      await expect(intentProvider(browser, intent, () => true).request(step(intent, "approve"))).rejects.toBeInstanceOf(IntentRefusedError);
      expect(browser.request).not.toHaveBeenCalled();
    });
  });

  describe("when typed data is asked under an Ethereum purchase", () => {
    it("should refuse it from the in-app wallet", async () => {
      const signer = { request: vi.fn<Request>() };
      const sign = vi.fn(async () => "0xsig");
      registerBoundSigner(signer, sign);
      const intent = confirmIntent(purchase());
      const typed = { domain: {}, types: {}, primaryType: "Trade", message: { checks: {}, sent: [], received: [] } };
      await expect(intentProvider(signer, intent, () => true).request({ method: "eth_signTypedData_v4", params: [ACCOUNT, typed] })).rejects.toBeInstanceOf(IntentRefusedError);
      expect(sign).not.toHaveBeenCalled();
    });
  });

  describe("when a browser wallet is asked typed data under an Ethereum purchase", () => {
    it("should report it as the wrong kind", async () => {
      const browser = { request: vi.fn<Request>(async () => "0xsig") };
      const intent = confirmIntent(purchase());
      const typed = { domain: { name: "x" }, types: { Trade: [] }, primaryType: "Trade", message: { checks: {}, sent: [], received: [] } };
      await intentProvider(browser, intent, () => true).request({ method: "eth_signTypedData_v4", params: [ACCOUNT, typed] }).catch(() => undefined);
      expect(reports.filter((r) => r.kind !== "send").map((r) => r.reason)).toEqual(["kind"]);
    });
  });

  describe("when a sender is registered twice", () => {
    it("should throw", () => {
      expect(() => registerBoundSender(wallet, send, () => 1)).toThrow();
    });
  });
});
