import { describe, expect, it, vi } from "vitest";
import { ShopApiError } from "@shop/api/client";
import { TurnTakenError, type Turn } from "../ethereum/lock";
import type { TradeCreation } from "../lib/trades";
import { OfferStoppedError, sendAgain, sendEthereumOffer, type EthereumOfferSteps } from "./ethereumOffer";

const TRADE = { signature: "0xsigned" } as unknown as TradeCreation;
const refused = (status: number) => new ShopApiError("no", status, "/v1/trades");

/** Every step recorded as it runs, each ending well unless told otherwise. */
function steps(over: Partial<EthereumOfferSteps> = {}) {
  const did: string[] = [];
  const step = <T,>(name: string, value: T) => vi.fn(async () => (did.push(name), value));
  const closed = new AbortController();
  const turn: Turn = async (_account, _chain, run) => {
    did.push("turn");
    try {
      return await run();
    } finally {
      did.push("turn ends");
    }
  };
  const all: EthereumOfferSteps = { account: "0xa", chainId: 1, turn, closed: closed.signal, check: step("check", undefined), approve: step("approve", true), covered: step("covered", true), sign: step("sign", TRADE), post: step("post", {}), ...over };
  return { all, did, close: () => closed.abort(new Error("closed")) };
}

describe("sendEthereumOffer", () => {
  it("should check, approve, check again, see the allowance, sign and post, all in one turn", async () => {
    const { all, did } = steps();
    expect(await sendEthereumOffer(all)).toEqual({ kind: "sent" });
    expect(did).toEqual(["turn", "check", "approve", "check", "covered", "sign", "post", "turn ends"]);
  });

  it("should send no approval when the allowance already covers it", async () => {
    const { all, did } = steps({ approve: null });
    await sendEthereumOffer(all);
    expect(did).toEqual(["turn", "check", "check", "covered", "sign", "post", "turn ends"]);
  });

  it("should sign nothing when the approval didn't end in place", async () => {
    const { all, did } = steps({ approve: async () => false });
    expect(await sendEthereumOffer(all)).toEqual({ kind: "stopped" });
    expect(did).toEqual(["turn", "check", "turn ends"]);
  });

  it("should pay for no approval when what it rests on changed before it", async () => {
    const { all, did } = steps({ check: async () => Promise.reject(new OfferStoppedError("changed")) });
    await expect(sendEthereumOffer(all)).rejects.toThrow("changed");
    expect(did).toEqual(["turn", "turn ends"]);
  });

  it("should sign nothing when it changed while the approval was on its way", async () => {
    const check = vi.fn<() => Promise<void>>().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new OfferStoppedError("changed"));
    const { all, did } = steps({ check });
    await expect(sendEthereumOffer(all)).rejects.toThrow("changed");
    expect(did).not.toContain("sign");
  });

  it("should sign nothing when the allowance no longer covers it", async () => {
    const { all, did } = steps({ covered: async () => false });
    await expect(sendEthereumOffer(all)).rejects.toThrow(OfferStoppedError);
    expect(did).not.toContain("sign");
  });

  it.each([
    ["while its first check is read", "check", ["approve", "sign", "post"]],
    ["while the approval is on its way", "approve", ["sign", "post"]],
    ["while the allowance is read", "covered", ["sign", "post"]],
    ["while it is signed", "sign", ["post"]],
  ] as const)("should go no further once the dialog closed %s", async (_when, during, never) => {
    const { all, did, close } = steps();
    const value = during === "sign" ? TRADE : true;
    await expect(sendEthereumOffer({ ...all, [during]: async () => (close(), value) })).rejects.toThrow("closed");
    for (const step of never) expect(did).not.toContain(step);
  });

  it("should leave it unsure when no answer came, and say what the node refused", async () => {
    const lost = steps({ post: async () => Promise.reject(new Error("network")) });
    expect(await sendEthereumOffer(lost.all)).toEqual({ kind: "unsure", trade: TRADE });
    const down = steps({ post: async () => Promise.reject(refused(503)) });
    expect(await sendEthereumOffer(down.all)).toEqual({ kind: "unsure", trade: TRADE });
    const no = steps({ post: async () => Promise.reject(refused(409)) });
    await expect(sendEthereumOffer(no.all)).rejects.toMatchObject({ status: 409 });
  });

  it("should do nothing while another purchase or offer has the turn", async () => {
    const { all, did } = steps({ turn: async () => Promise.reject(new TurnTakenError()) });
    await expect(sendEthereumOffer(all)).rejects.toThrow(TurnTakenError);
    expect(did).toEqual([]);
  });
});

describe("sendAgain", () => {
  it("should post nothing when the dialog closed while it was looked for, as another tab may have the turn by then", async () => {
    const { all, did, close } = steps();
    let found!: (out: boolean) => void;
    const again = sendAgain({ ...all, trade: TRADE, isOut: () => new Promise<boolean>((resolve) => (found = resolve)) });
    await vi.waitFor(() => expect(found).toBeDefined());
    close();
    found(false);
    await expect(again).rejects.toThrow("closed");
    expect(did).toEqual(["turn", "turn ends"]);
  });

  const again = (isOut: boolean, post = vi.fn(async () => ({}))) => {
    const { all, did } = steps();
    return { post, did, end: sendAgain({ ...all, trade: TRADE, isOut: async () => isOut, post }) };
  };

  it("should post the same signed offer once more when it isn't out", async () => {
    const { post, did, end } = again(false);
    expect(await end).toEqual({ kind: "sent" });
    expect(post).toHaveBeenCalledExactlyOnceWith(TRADE);
    expect(did).not.toContain("sign");
  });

  it("should post nothing when it is out", async () => {
    const { post, end } = again(true);
    expect(await end).toEqual({ kind: "sent" });
    expect(post).not.toHaveBeenCalled();
  });

  it("should stay unsure when no answer comes again", async () => {
    const { end } = again(false, vi.fn(async () => Promise.reject(new Error("network"))));
    expect(await end).toEqual({ kind: "unsure", trade: TRADE });
  });
});
