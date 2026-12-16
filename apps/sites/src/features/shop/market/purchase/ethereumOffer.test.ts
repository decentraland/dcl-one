import { describe, expect, it, vi } from "vitest";
import { ShopApiError } from "@shop/api/client";
import { TurnTakenError, type Turn } from "../ethereum/lock";
import type { TradeCreation } from "../lib/trades";
import { OfferStoppedError, sendAgain, sendEthereumOffer, type EthereumOfferSteps, type HeldOffer } from "./ethereumOffer";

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

  it("should read no allowance once the dialog closed during the second check", async () => {
    let checks = 0;
    const { all, did, close } = steps();
    const check = async () => void (++checks === 2 && close());
    await expect(sendEthereumOffer({ ...all, check })).rejects.toThrow("closed");
    expect(did).not.toContain("covered");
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
    let found!: (held: HeldOffer) => void;
    const again = sendAgain({ ...all, trade: TRADE, held: () => new Promise<HeldOffer>((resolve) => (found = resolve)) });
    await vi.waitFor(() => expect(found).toBeDefined());
    close();
    found("none");
    await expect(again).rejects.toThrow("closed");
    expect(did).toEqual(["turn", "turn ends"]);
  });

  const again = (held: HeldOffer | HeldOffer[], post = vi.fn(async () => ({}))) => {
    const { all, did } = steps();
    return { post, did, end: sendAgain({ ...all, trade: TRADE, held: async () => (Array.isArray(held) ? held.shift()! : held), post }) };
  };

  it("should post the same signed offer once more when it isn't out", async () => {
    const { post, did, end } = again("none");
    expect(await end).toEqual({ kind: "sent" });
    expect(post).toHaveBeenCalledExactlyOnceWith(TRADE);
    expect(did).not.toContain("sign");
  });

  it("should post nothing when it is out", async () => {
    const { post, end } = again("this");
    expect(await end).toEqual({ kind: "sent" });
    expect(post).not.toHaveBeenCalled();
  });

  it("should send nothing when the account has another offer there, made elsewhere", async () => {
    const { post, end } = again("another");
    await expect(end).rejects.toThrow("You have another offer on this");
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    ["this one, which arrived first", "this", { kind: "sent" }],
    ["none open, as this one may have arrived and ended since", "none", { kind: "unsure", trade: TRADE }],
    ["another one", "another", null],
  ] as const)("should tell which offer a node that refuses a second one has: %s", async (_which, after, end) => {
    const tried = again(["none", after], vi.fn(async () => Promise.reject(refused(409))));
    if (end) expect(await tried.end).toEqual(end);
    else await expect(tried.end).rejects.toThrow(OfferStoppedError);
  });

  it("should say it was sent when the node already has that signature, though no offer is open", async () => {
    const held = vi.fn(async (): Promise<HeldOffer> => "none");
    const { all } = steps({ post: async () => Promise.reject(new ShopApiError("a trade with this signature already exists", 409, "/v1/trades")) });
    expect(await sendAgain({ ...all, trade: TRADE, held })).toEqual({ kind: "sent" });
    expect(held).toHaveBeenCalledOnce();
  });

  it("should read nothing more when the dialog closed while it was posted", async () => {
    const { all, close } = steps();
    const held = vi.fn(async (): Promise<HeldOffer> => "none");
    const post = vi.fn(async () => (close(), Promise.reject(refused(409))));
    await expect(sendAgain({ ...all, trade: TRADE, held, post })).rejects.toThrow("closed");
    expect(held).toHaveBeenCalledOnce();
  });

  it("should stay unsure when no answer comes again", async () => {
    const { end } = again("none", vi.fn(async () => Promise.reject(new Error("network"))));
    expect(await end).toEqual({ kind: "unsure", trade: TRADE });
  });
});
