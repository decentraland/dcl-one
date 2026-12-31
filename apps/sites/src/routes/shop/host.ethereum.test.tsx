// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.assign(window, { __vite_plugin_react_preamble_installed__: true, $RefreshSig$: () => (type: unknown) => type, $RefreshReg$: () => {} });
});

const ACCOUNT = "0x0000000000000000000000000000000000000b0b";
const sent = vi.hoisted(() => ({ calls: [] as unknown[][], offers: [] as unknown[][] }));

vi.mock("@/data/lib/auth/index", () => ({
  useAuth: () => ({ identity: { signer: ACCOUNT, expiration: new Date(Date.now() + 3_600_000), authChain: [] }, disconnect: vi.fn() }),
}));
vi.mock("@/features/components/auth/signin-store", () => ({ openSignIn: vi.fn() }));
vi.mock("@/features/shop/market/ethereum/defaultSender", () => ({
  defaultEthereumSend: async (...args: unknown[]) => {
    sent.calls.push(args);
    return `0x${"ab".repeat(32)}`;
  },
  defaultEthereumOffer: async (...args: unknown[]) => {
    sent.offers.push(args);
    return `0x${"cd".repeat(65)}`;
  },
}));

import { landNetwork } from "@shop/land/contracts";
import { manaToken } from "@shop/market/lib/contracts";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import { approveCallData, sendRequestParams, type EthereumPurchaseIntent } from "@shop/market/lib/sendIntent";
import { NAME_PRICE_WEI } from "@shop/names/name";
import { forgetSignIn, recordSignIn } from "@/data/lib/auth/signin-kind";
import { setThirdwebSession } from "@/data/lib/auth/thirdweb/session";
import { createBidTrade } from "@/features/shop/market/lib/trades";
import { useSitesShopHost } from "./host";

const wrapper = ({ children }: { children: ReactNode }) => <MemoryRouter initialEntries={["/shop/names"]}>{children}</MemoryRouter>;

afterEach(() => {
  forgetSignIn();
  setThirdwebSession(null);
  localStorage.clear();
  sent.calls = [];
  sent.offers = [];
});

describe("the web Shop's wallet host for an email account", () => {
  it("should hand the in-app wallet the sender for a confirmed Ethereum purchase", async () => {
    recordSignIn(ACCOUNT, "managed");
    setThirdwebSession({ token: "test-token", address: ACCOUNT });
    const { result } = renderHook(() => useSitesShopHost(), { wrapper });
    const provider = result.current.provider?.();
    expect(provider).toBeTruthy();
    const controller = landNetwork(1).nameController.toLowerCase();
    const mana = manaToken(1).address.toLowerCase();
    const intent: EthereumPurchaseIntent = {
      kind: "ethereumPurchase",
      account: ACCOUNT,
      chainId: 1,
      venue: { kind: "name", controller, name: "juanito" },
      approve: { token: mana, spender: controller, amount: NAME_PRICE_WEI, reset: false },
      fee: { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, gas: { approve: 60_000n, buy: 300_000n } },
      clock: null,
    };
    const params = [sendRequestParams({ chainId: 1, from: ACCOUNT, to: mana, data: approveCallData(intent)!, value: 0n, gas: 60_000n, maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n })];
    const live = () => true;
    await expect(intentProvider(provider!, confirmIntent(intent), live).request({ method: "eth_sendTransaction", params })).resolves.toBe(`0x${"ab".repeat(32)}`);
    expect(sent.calls).toEqual([[ACCOUNT, expect.objectContaining({ to: mana }), expect.objectContaining({ kind: "ethereumPurchase" }), "approve", live]]);
  });

  it("should hand it the signer of a confirmed offer on Ethereum", async () => {
    recordSignIn(ACCOUNT, "managed");
    setThirdwebSession({ token: "test-token", address: ACCOUNT });
    const { result } = renderHook(() => useSitesShopHost(), { wrapper });
    const { land } = landNetwork(1);
    const priceWei = 5n * 10n ** 18n;
    const expiresAtMs = Math.floor(Date.now() / 1000) * 1000 + 86_400_000;
    const intent = confirmIntent({ kind: "bid" as const, account: ACCOUNT, chainId: 1 as const, asset: { kind: "token" as const, contract: land, tokenId: 7n }, priceWei, expiresAtMs });
    const trade = await createBidTrade(
      { provider: intentProvider(result.current.provider!()!, intent, () => true), review: { live: () => true, seen: undefined }, asset: { contractAddress: land, chainId: 1, tokenId: "7" }, priceWei, expiresAtMs },
      { readIndexes: async () => ({ contractSignatureIndex: 0, signerSignatureIndex: 0 }) },
    );
    expect(trade.signature).toBe(`0x${"cd".repeat(65)}`);
    expect(sent.offers).toEqual([[ACCOUNT, expect.objectContaining({ primaryType: "Trade" }), expect.objectContaining({ kind: "bid" }), expect.any(Function)]]);
  });
});
