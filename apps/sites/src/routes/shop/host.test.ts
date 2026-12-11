import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { encodeFunctionData, erc20Abi, maxUint256 } from "viem";
import { describe, expect, it, vi } from "vitest";

import type { ShopWalletHost } from "@dcl/one-ui/apps/shop/session";

import { managedShopProvider } from "@/data/lib/auth/shop-wallet";

import { useSitesShopHost } from "./host";

const ACCOUNT = "0x0000000000000000000000000000000000000B0B";
const POLYGON_MARKETPLACE_V3 = "0xe38ef22abe871513555cba89adfe45ab4f548ada";
const ATTACKER = "0x000000000000000000000000000000000000dead";

const approve = (spender: string, amount: bigint) => encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender as `0x${string}`, amount] });

/** A MANA meta-transaction as the Shop builds it, its chain in the domain's salt: by default, a price approved to the marketplace. */
function manaMetaTx(verifyingContract: string, chainId: number, functionSignature: string = approve(POLYGON_MARKETPLACE_V3, 10n ** 18n)) {
  return {
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "verifyingContract", type: "address" },
        { name: "salt", type: "bytes32" },
      ],
      MetaTransaction: [
        { name: "nonce", type: "uint256" },
        { name: "from", type: "address" },
        { name: "functionSignature", type: "bytes" },
      ],
    },
    domain: { name: "(PoS) Decentraland MANA", version: "1", verifyingContract, salt: `0x${chainId.toString(16).padStart(64, "0")}` },
    primaryType: "MetaTransaction",
    message: { nonce: 1, from: ACCOUNT, functionSignature },
  };
}

describe("the managed wallet's signing seam for the Shop", () => {
  it("names its account and signs EIP-712 data through the in-app signer", async () => {
    const sign = vi.fn(async () => "0xsigned");
    const provider = managedShopProvider(ACCOUNT, sign);
    expect(await provider.request({ method: "eth_accounts" })).toEqual([ACCOUNT.toLowerCase()]);
    const typed = manaMetaTx("0xa1c57f48f0deb89f569dfbe6e2b7f46d33606fd4", 137);
    expect(await provider.request({ method: "eth_signTypedData_v4", params: [ACCOUNT, JSON.stringify(typed)] })).toBe("0xsigned");
    expect(sign).toHaveBeenCalledWith(typed, ACCOUNT.toLowerCase());
  });

  it("refuses typed data for anything but Decentraland's contracts on Polygon before the in-app signer sees it", async () => {
    const sign = vi.fn(async () => "0xsigned");
    const provider = managedShopProvider(ACCOUNT, sign);
    const request = (typed: unknown) => provider.request({ method: "eth_signTypedData_v4", params: [ACCOUNT, typeof typed === "string" ? typed : JSON.stringify(typed)] });
    // Ethereum's MANA, and a contract that isn't Decentraland's.
    await expect(request(manaMetaTx("0x0f5d2fb29fb7d3cfee444a200298f468908cc942", 1))).rejects.toMatchObject({ code: 4100 });
    await expect(request(manaMetaTx("0x000000000000000000000000000000000000dead", 137))).rejects.toMatchObject({ code: 4100 });
    await expect(request("{not json")).rejects.toMatchObject({ code: 4100 });
    expect(sign).not.toHaveBeenCalled();
  });

  it("refuses a MANA approval to anyone but Decentraland's contracts, or without limit, before the in-app signer sees it", async () => {
    const sign = vi.fn(async () => "0xsigned");
    const provider = managedShopProvider(ACCOUNT, sign);
    const POLYGON_MANA = "0xa1c57f48f0deb89f569dfbe6e2b7f46d33606fd4";
    const request = (typed: unknown) => provider.request({ method: "eth_signTypedData_v4", params: [ACCOUNT, JSON.stringify(typed)] });
    await expect(request(manaMetaTx(POLYGON_MANA, 137, approve(ATTACKER, maxUint256)))).rejects.toMatchObject({ code: 4100 });
    await expect(request(manaMetaTx(POLYGON_MANA, 137, approve(ATTACKER, 1n)))).rejects.toMatchObject({ code: 4100 });
    await expect(request(manaMetaTx(POLYGON_MANA, 137, approve(POLYGON_MARKETPLACE_V3, maxUint256)))).rejects.toMatchObject({ code: 4100 });
    expect(sign).not.toHaveBeenCalled();
  });

  it("never signs for another account and sends nothing itself", async () => {
    const sign = vi.fn(async () => "0xsigned");
    const provider = managedShopProvider(ACCOUNT, sign);
    await expect(provider.request({ method: "eth_signTypedData_v4", params: ["0x0000000000000000000000000000000000000001", "{}"] })).rejects.toMatchObject({ code: 4100 });
    await expect(provider.request({ method: "eth_sendTransaction", params: [{}] })).rejects.toMatchObject({ code: 4200 });
    expect(sign).not.toHaveBeenCalled();
  });
});

describe("the Shop's wallet host in sites", () => {
  it("is still resolving while the page renders on the server, so a null identity is not taken for signed out", () => {
    let host: ShopWalletHost | null = null;
    function Probe() {
      host = useSitesShopHost();
      return null;
    }
    renderToString(createElement(MemoryRouter, null, createElement(Probe)));
    expect(host).toMatchObject({ identity: null, resolving: true });
  });
});
