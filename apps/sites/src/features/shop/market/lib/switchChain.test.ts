import { describe, expect, it, vi } from "vitest";

import { switchChain } from "./switchChain";

const yes = () => true;

describe("when the wallet is asked to switch networks", () => {
  const walletOn = (from: number, onSwitch: () => number | Promise<never>) => {
    let chain = from;
    const request = vi.fn(async ({ method }: { method: string }) => {
      if (method === "eth_chainId") return `0x${chain.toString(16)}`;
      chain = await onSwitch();
      return null;
    });
    return { request };
  };
  const asked = (wallet: { request: ReturnType<typeof vi.fn> }) => wallet.request.mock.calls.filter(([call]) => call.method !== "eth_chainId").length;

  it("should say it is done once the wallet is there", async () => {
    expect(await switchChain(walletOn(1, () => 137), 137, yes)).toBe("done");
  });

  it("should ask nothing of a wallet that is there already", async () => {
    const wallet = walletOn(137, () => 137);
    expect(await switchChain(wallet, 137, yes)).toBe("done");
    expect(asked(wallet)).toBe(0);
  });

  it("should tell a user who declined from a wallet that cannot switch", async () => {
    const throwing = (code: number) => () => Promise.reject(Object.assign(new Error("no"), { code }));
    expect(await switchChain(walletOn(1, throwing(4001)), 137, yes)).toBe("refused");
    expect(await switchChain(walletOn(1, throwing(4200)), 137, yes)).toBe("unavailable");
  });

  it("should ask nothing of a wallet that never says which network it is on", async () => {
    const request = vi.fn(() => new Promise<never>(() => {}));
    expect(await switchChain({ request }, 137, yes, 5)).toBe("unavailable");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("should not take the answer of a wallet that stayed where it was", async () => {
    expect(await switchChain(walletOn(1, () => 1), 137, yes)).toBe("unavailable");
  });

  it("should ask nothing more once the sign-in changed, not even to add the network", async () => {
    let same = true;
    const request = vi.fn(async ({ method }: { method: string }) => {
      if (method === "eth_chainId") return "0x1";
      same = false;
      throw Object.assign(new Error("unknown"), { code: 4902 });
    });
    expect(await switchChain({ request }, 80002, () => same)).toBe("unavailable");
    expect(asked({ request })).toBe(1);
    expect(await switchChain({ request }, 80002, () => same)).toBe("unavailable");
    expect(asked({ request })).toBe(1);
  });
});
