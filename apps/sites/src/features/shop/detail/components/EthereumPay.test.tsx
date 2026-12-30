// @vitest-environment jsdom
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createCartStore, type CartStore } from "@shop/cart/store";
import { evmAddress } from "@shop/model/address";
import { tokenAsset } from "@shop/model/asset";
import type { ManaWei } from "@shop/model/money";
import { latestOffChainMarketplace, LEGACY_MARKETPLACE } from "@shop/market/lib/contracts";
import { landNetwork } from "@shop/land/contracts";
import { ShopServicesProvider } from "../../checkout/services";
import type { EthereumPurchaseView } from "../../market/ethereum/useEthereumPurchase";
import { purchaseKey, type EthereumPurchase } from "../../market/ethereum/venue";
import { confirmBought, resetConfirmedForTests, usePurchases } from "../../market/lib/confirmed-sales";
import { TRADE_ASSET, type Trade } from "../../market/lib/trades";

const ACCOUNT = `0x${"a1".repeat(20)}`;
const MANA = 10n ** 18n;
const hook = vi.hoisted(() => ({ account: "", capable: true, view: {} as Record<string, unknown>, seen: [] as unknown[], buySent: () => {}, record: null as Record<string, unknown> | null }));
const PRESSED = vi.hoisted(() => ({ wallet: "of the press" }));
vi.mock("../../market/ethereum/capability", () => ({ useEthereumByEmail: () => hook.capable, ethereumWalletNow: () => PRESSED }));
const boughtName = vi.hoisted(() => vi.fn());
vi.mock("./BoughtName", async (original) => {
  const { BoughtName: Real } = await original<typeof import("./BoughtName")>();
  // The real one only where a test plays its own send too (`hook.record`).
  return { BoughtName: (props: Parameters<typeof Real>[0]) => (boughtName(props), hook.record ? <Real {...props} /> : <div data-testid="bought-name" />) };
});
vi.mock("../lib/useNameRecord", () => ({ useNameRecord: () => ({ record: "open", checking: false, check: () => {}, took: () => {} }) }));
vi.mock("../../market/ethereum/useEthereumPurchase", () => ({
  useEthereumPurchase: (purchase: { kind: string } | null, _env: unknown, { onBuySent }: { onBuySent: () => void }) => {
    if (purchase?.kind === "action") return hook.record;
    hook.seen.push(purchase);
    hook.buySent = onBuySent;
    return hook.view;
  },
}));
vi.mock("@dcl/one-ui/apps/shop/wallet-account", async (original) => ({ ...(await original<object>()), useShopWallet: () => ({ account: hook.account || null, session: hook.account ? { kind: "web2", account: hook.account } : { kind: "signed-out" } }) }));
vi.mock("../../mana/useBuyManaByCard", () => ({ useBuyManaByCard: () => "on" }));
vi.mock("../../mana/BuyManaModal", () => ({ default: ({ network, onClose }: { network: string; onClose(): void }) => <button onClick={onClose}>close buy mana on {network}</button> }));
const readOpenOffers = vi.hoisted(() => vi.fn(async () => 0n));
vi.mock("../../market/purchase/offerAllowance", async (original) => ({ ...(await original<object>()), readOpenOffers }));
const invalidateAfterPurchase = vi.hoisted(() => vi.fn());
vi.mock("@shop/checkout/lib/after-purchase", async (original) => ({ ...(await original<object>()), invalidateAfterPurchase }));

const { default: EthereumPay } = await import("./EthereumPay");
type Props = Parameters<typeof EthereumPay>[0];

const net = landNetwork(1);
const FUNDS = { mana: { needed: 120n * MANA, balance: 150n * MANA }, eth: { likelyFee: 1n, maxFee: 2n, balance: 10n ** 18n } };
const REVIEW = { allowanceLeft: null, spender: "the Marketplace", price: 120n * MANA, approve: 120n * MANA, fee: { likely: 10n ** 15n, max: 2n * 10n ** 15n }, steps: ["approve", "buy"] as const };
const acts = () => ({ refresh: vi.fn(), confirm: vi.fn(), confirmFee: vi.fn() });
let did: ReturnType<typeof acts>;
const show = (over: Partial<EthereumPurchaseView> = {}) => {
  hook.view = { funds: FUNDS, review: REVIEW, usd: {}, send: null, tryAgain: null, lost: false, dismiss: null, waitsForAnother: null, historyBlocked: false, txUrl: null, mustStayOpen: false, busy: false, ...did, ...over };
};

const LISTING: NonNullable<Props["listing"]> = { tradeId: null, chainId: 1, contractAddress: net.land, tokenId: "42", price: (120n * MANA) as ManaWei, quoted: (120n * MANA) as ManaWei, orderId: "order-1", marketplaceAddress: LEGACY_MARKETPLACE[1]!.address };
const base: Props = {
  open: true,
  subject: "This LAND",
  item: { name: "Parcel 1,2", kind: "LAND" },
  token: { chainId: 1, contractAddress: net.land, tokenId: "42" },
  listing: LISTING,
  onClose: vi.fn(),
  onBought: vi.fn(),
  env: { chainId: 1 } as Props["env"],
};

function mount(over: Partial<Props> = {}, cart: CartStore = createCartStore({ storage: () => null })) {
  const props = { ...base, onClose: vi.fn(), onBought: vi.fn(), ...over };
  const client = new QueryClient();
  const tree = (next: Partial<Props> = {}) => (
    <QueryClientProvider client={client}>
      <ShopServicesProvider value={{ cart }}>
        <EthereumPay {...props} {...next} />
      </ShopServicesProvider>
    </QueryClientProvider>
  );
  const view = render(tree());
  return { ...props, update: (next: Partial<Props> = {}) => view.rerender(tree(next)) };
}
const toReview = () => fireEvent.click(screen.getByRole("button", { name: "Continue" }));
const lastPurchase = () => hook.seen.at(-1) as EthereumPurchase | null;

describe("the open offers a purchase leaves without their authorization", () => {
  beforeEach(() => {
    hook.account = ACCOUNT;
    hook.capable = true;
    hook.seen = [];
    did = acts();
    readOpenOffers.mockReset().mockResolvedValue(180n * MANA);
  });

  it.each([
    ["it leaves less than they take", 50n * MANA, true],
    ["it leaves enough for them", 180n * MANA, false],
    ["it uses another authorization", null, false],
  ])("should be told before buying only when %s", async (_when, allowanceLeft, told) => {
    show({ review: { ...REVIEW, allowanceLeft } as never });
    mount();
    await act(async () => {});
    toReview();
    await act(async () => {});
    expect(screen.queryAllByText(/the MANA you authorized for your open offers/).map((said) => said.textContent)).toEqual(told ? [expect.stringContaining("for your open offers (180 MANA)")] : []);
    expect(readOpenOffers).toHaveBeenCalledTimes(allowanceLeft === null ? 0 : 1);
  });

  it("should not hold the purchase when they can't be read", async () => {
    readOpenOffers.mockRejectedValue(new Error("down"));
    show({ review: { ...REVIEW, allowanceLeft: 0n } as never });
    mount();
    await act(async () => {});
    toReview();
    fireEvent.click(screen.getByRole("button", { name: "Authorize and buy" }));
    expect(did.confirm).toHaveBeenCalledOnce();
  });
});

describe("EthereumPay", () => {
  beforeEach(() => {
    hook.account = ACCOUNT;
    hook.capable = true;
    hook.seen = [];
    did = acts();
    invalidateAfterPurchase.mockClear();
    show();
  });

  describe("when what it buys goes through", () => {
    const txHash = `0x${"c".repeat(64)}`;
    const sending = () => show({ review: null, send: { kind: "sending", steps: [{ step: "buy", state: "sent" }] } as EthereumPurchaseView["send"], txHash });
    const complete = () => show({ review: null, send: { kind: "complete", item: base.item, steps: [{ step: "buy", state: "confirmed", fee: 1n }] } as EthereumPurchaseView["send"], txHash });
    const press = () => {
      toReview();
      fireEvent.click(screen.getByRole("button", { name: "Authorize and buy" }));
    };
    const settled = (ago: number) => ({ chainId: 1, records: { show: () => [{ hash: txHash, sentAt: Date.now() - ago - 1, settledAt: Date.now() - ago }] } }) as unknown as Props["env"];
    const kept = () => renderHook(() => usePurchases()).result.current;
    const said = () => screen.queryAllByText(/You can find it in My Items/).length;
    beforeEach(() => resetConfirmedForTests());

    it.each([
      ["with its dialog open", (update: (next?: Partial<Props>) => void) => update()],
      ["after it was closed and opened again", (update: (next?: Partial<Props>) => void) => (update({ open: false }), update())],
    ])("should tell My items %s", (_how, meanwhile) => {
      const { update } = mount({ env: settled(5_000), onMyItems: vi.fn() });
      press();
      sending();
      meanwhile(update);
      expect(said()).toBe(0);
      complete();
      update();
      expect(kept()).toEqual([expect.objectContaining({ hash: txHash, standing: "done" })]);
      expect(said()).toBe(1);
    });

    it.each([
      ["it was found on its way", 5_000, (update: () => void) => (sending(), update())],
      ["its outcome wasn't known since the press", 5_000, (update: () => void) => (press(), show({ review: null, send: { kind: "unconfirmed" } }), update())],
      ["this page learned it long after", 5 * 60_000, (update: () => void) => (press(), sending(), update())],
    ])("should tell My items nothing when %s", (_when, ago, before) => {
      const { update } = mount({ env: settled(ago), onMyItems: vi.fn() });
      before(update);
      complete();
      update();
      expect(kept()).toEqual([]);
      expect(said()).toBe(0);
      expect(invalidateAfterPurchase).toHaveBeenCalled();
      // The press is spent: nothing told later takes its place.
      expect(confirmBought({ kind: "token", contractAddress: net.land, tokenId: "42", hash: txHash, tradeId: null }, ACCOUNT, 1)).toBe(false);
    });
  });

  it.each([
    ["with what was confirmed for its ENS record, and the wallet it was confirmed with", true, 9n],
    ["with neither, found again after a reload", false, null],
  ])("should hand a used NAME that was bought over %s", (_how, pressed, recordMax) => {
    boughtName.mockClear();
    const token = { ...base.token, contractAddress: net.nameRegistrar };
    const { update } = mount({ token, listing: { ...LISTING, contractAddress: net.nameRegistrar } });
    if (pressed) {
      toReview();
      fireEvent.click(screen.getByRole("button", { name: "Authorize and buy" }));
    }
    const send = { kind: "complete", item: base.item, steps: [{ step: "buy", state: "confirmed" }] } as const;
    show({ send, recordMax });
    update();
    expect(screen.getByTestId("bought-name")).toBeInTheDocument();
    expect(boughtName.mock.lastCall![0]).toMatchObject({ bought: send, confirmed: recordMax, account: ACCOUNT, token });
    expect((boughtName.mock.lastCall![0] as { pressedWith: { current: unknown } }).pressedWith.current).toBe(pressed ? PRESSED : null);
  });

  it.each([
    ["the network refused it", { send: { kind: "failed", reason: "reverted", steps: [{ step: "take-record", state: "failed", fee: 4n }] } }],
    ["it was taken over, and somebody else has it since", { done: { kind: "record-taken", steps: [] } }],
  ])("should send the record of a used NAME once per purchase confirmed, though the switch goes off and on after %s", (_how, ended) => {
    const token = { ...base.token, contractAddress: net.nameRegistrar };
    const ready = { fee: { likely: 1n, max: 2n }, steps: ["take-record"] };
    const confirmWith = vi.fn(async () => true);
    const confirm = vi.fn(async () => true);
    const record = (over: object) => {
      hook.record = { funds: { mana: { needed: 0n, balance: 0n }, eth: { likelyFee: 1n, maxFee: 2n, balance: 10n ** 18n } }, review: null, usd: {}, send: null, done: null, tryAgain: null, txUrl: null, mustStayOpen: false, busy: false, historyBlocked: false, waitsForAnother: null, confirmWith, confirm, refresh: vi.fn(async () => (record({ review: ready }), false)), ...over };
    };
    record({ review: ready });
    const complete = () => show({ send: { kind: "complete", item: base.item, steps: [{ step: "buy", state: "confirmed" }] }, recordMax: 9n });
    const { update } = mount({ token, listing: { ...LISTING, contractAddress: net.nameRegistrar } });
    toReview();
    fireEvent.click(screen.getByRole("button", { name: "Authorize and buy" }));
    complete();
    update();
    expect(confirmWith.mock.calls).toEqual([[PRESSED, ready]]);
    record(ended);
    update();
    hook.capable = false;
    update();
    expect(screen.queryByRole("button", { name: /Try again|Take over/ })).toBeNull();
    hook.capable = true;
    update();
    update();
    expect(screen.getByRole("dialog", { name: /Purchase complete!/ })).toBeInTheDocument();
    expect(confirmWith).toHaveBeenCalledOnce();
    // Asked for again, it is reviewed first, and sent only once that is confirmed.
    fireEvent.click(screen.getByRole("button", { name: /Try again|Take over ENS record/ }));
    update();
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(confirm).toHaveBeenCalledOnce();
    expect(confirmWith).toHaveBeenCalledOnce();
    expect(did.confirm).toHaveBeenCalledOnce();
    hook.record = null;
  });

  it("should check the balances, then review, and only then confirm", () => {
    mount();
    expect(screen.getByTestId("ethereum-checks")).toHaveTextContent("This LAND is sold on Ethereum.");
    toReview();
    expect(screen.getByTestId("ethereum-review")).toHaveTextContent("Parcel 1,2");
    expect(did.confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Authorize and buy" }));
    expect(did.confirm).toHaveBeenCalledOnce();
  });

  it("should show the network fee in USD too on its checks once ETH/USD is known", () => {
    show({ usd: { mana: null, eth: { rate: 340_012_345_678n, decimals: 8 } } });
    mount();
    expect(screen.getByText("ETH for the network fee").closest("li")).toHaveTextContent(/About [\d.]+ ETH \(≈ \$[\d,.]+\) Up to [\d.]+ ETH · you have/);
  });

  it("should read the balances again after buying MANA", () => {
    show({ funds: { ...FUNDS, mana: { needed: 120n * MANA, balance: 0n } }, review: null });
    mount();
    did.refresh.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Buy MANA" }));
    fireEvent.click(screen.getByRole("button", { name: "close buy mana on ethereum" }));
    expect(did.refresh).toHaveBeenCalledOnce();
  });

  describe("when it opens on what was read before", () => {
    it("should read it again before showing a review that can be confirmed", () => {
      mount();
      expect(did.refresh).toHaveBeenCalledOnce();
    });

    it("should leave a purchase on its way alone", () => {
      show({ funds: "checking", review: null, send: { kind: "sending", steps: [{ step: "buy", state: "sent" }] } });
      mount();
      expect(did.refresh).not.toHaveBeenCalled();
      expect(screen.getByTestId("ethereum-send")).toBeInTheDocument();
    });

    it("should read it once for each opening, and buy the listing the page holds then", () => {
      const { update } = mount();
      const listing = { ...LISTING, price: (200n * MANA) as ManaWei, quoted: (200n * MANA) as ManaWei };
      update({ open: false });
      update({ open: false, listing });
      update({ open: true, listing });
      expect(did.refresh).toHaveBeenCalledTimes(2);
      expect(lastPurchase()).toMatchObject({ kind: "legacy", order: { id: LISTING.orderId, price: (200n * MANA).toString() } });
    });
  });

  it("should read again only on opening, and give the hook one purchase, however often the page renders", () => {
    const { update } = mount();
    show();
    update();
    show();
    update();
    expect(did.refresh).toHaveBeenCalledOnce();
    const purchases = hook.seen.filter((purchase) => purchase !== null);
    expect(purchases.length).toBeGreaterThan(2);
    expect(new Set(purchases).size).toBe(1);
  });

  it("should tell a purchase that failed while it was closed, and read again only once it was seen", () => {
    show({ review: null, send: { kind: "sending", steps: [{ step: "buy", state: "sent" }] } });
    const { update } = mount({ open: false });
    show({ review: null, send: { kind: "failed", reason: "reverted", steps: [{ step: "buy", state: "failed", fee: 1n }] } });
    update({ open: true });
    expect(screen.getByTestId("ethereum-send")).toHaveAttribute("data-state", "failed");
    expect(did.refresh).not.toHaveBeenCalled();
    update({ open: false });
    update({ open: true });
    expect(did.refresh).toHaveBeenCalledOnce();
  });

  it("should say what a step cost rather than why nothing more can be sent, once one went through", () => {
    show({ historyBlocked: true, review: null, send: { kind: "failed", reason: "rejected", steps: [{ step: "approve", state: "confirmed", fee: 1n }, { step: "buy", state: "waiting" }] } });
    mount();
    expect(screen.getByTestId("ethereum-send")).toHaveTextContent("MANA authorized");
  });

  describe("when the listing changes while it is open", () => {
    const changed = { listing: { ...LISTING, price: (200n * MANA) as ManaWei } };

    it("should not confirm the review, nor change the purchase under the hook", () => {
      const { update } = mount();
      toReview();
      update(changed);
      expect(screen.getByRole("alert")).toHaveTextContent("This listing changed");
      expect(screen.queryByRole("button", { name: "Authorize and buy" })).not.toBeInTheDocument();
      expect(lastPurchase()).toMatchObject({ order: { price: (120n * MANA).toString() } });
    });

    it("should not confirm the review when the page has no listing any more", () => {
      const { update } = mount();
      toReview();
      update({ gone: true });
      expect(screen.getByRole("alert")).toHaveTextContent("This listing changed");
    });

    it("should say a token reported meanwhile was, not that its listing changed", () => {
      const { update } = mount();
      toReview();
      update({ gone: true, reported: true });
      expect(screen.getByRole("alert")).toHaveTextContent("This item was reported as stolenIt can't be bought, sold or rented here.");
      expect(screen.queryByRole("button", { name: "Authorize and buy" })).not.toBeInTheDocument();
    });

    it("should offer no way on nor to get more of what is short once its token is reported", () => {
      show({ funds: { mana: { needed: 120n * MANA, balance: 0n }, eth: { likelyFee: 1n, maxFee: 2n, balance: 0n } }, review: null });
      const { update } = mount();
      expect(screen.getByRole("button", { name: "Buy ETH" })).toBeInTheDocument();
      update({ reported: true });
      expect(screen.getByRole("alert")).toHaveTextContent("This item was reported as stolenIt can't be bought, sold or rented here.");
      for (const name of ["Buy ETH", "Buy MANA", "Continue", "Copy address"]) expect(screen.queryByRole("button", { name })).toBeNull();
      expect(screen.getByRole("button", { name: "Done" })).toBeInTheDocument();
    });

    it("should go on with a trade whose price in MANA moved with the rate", async () => {
      const listing = { ...LISTING, tradeId: "trade-1", price: 1n as ManaWei, quoted: (120n * MANA) as ManaWei };
      const checks = { uses: 1, expiration: 2_000_000_000_000, effective: 0, salt: "0x01", contractSignatureIndex: 0, signerSignatureIndex: 0, allowedRoot: "0x", externalChecks: [] };
      const trade = { id: "trade-1", chainId: 1, contract: latestOffChainMarketplace(1).address, signer: ACCOUNT, signature: `0x${"11".repeat(65)}`, type: "public_nft_order", network: "ETHEREUM", checks };
      const loadTrade = async () => ({ ...trade, sent: [{ assetType: TRADE_ASSET.ERC721, contractAddress: net.land, tokenId: "42", extra: "" }], received: [{ assetType: TRADE_ASSET.ERC20, contractAddress: ACCOUNT, amount: "1", extra: "", beneficiary: ACCOUNT }] }) as unknown as Trade;
      const { update } = mount({ listing, loadTrade });
      await waitFor(() => expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled());
      toReview();
      expect(screen.getByTestId("ethereum-review")).toBeInTheDocument();
      update({ listing: { ...listing, price: 2n as ManaWei, quoted: (121n * MANA) as ManaWei } });
      expect(screen.queryByText("This listing changed")).not.toBeInTheDocument();
    });

    it("should not confirm a fee that rose", () => {
      show({ review: null, send: { kind: "fee-moved", steps: [{ step: "buy", state: "waiting" }], confirmedMax: 1n, fee: { likely: 2n, max: 3n }, ethBalance: 10n ** 18n } });
      const { update } = mount();
      update(changed);
      fireEvent.click(screen.getByRole("button", { name: "Confirm the new fee" }));
      expect(did.confirmFee).not.toHaveBeenCalled();
    });
  });

  it("should confirm a fee that rose on the same listing", () => {
    show({ review: null, send: { kind: "fee-moved", steps: [{ step: "buy", state: "waiting" }], confirmedMax: 1n, fee: { likely: 2n, max: 3n }, ethBalance: 10n ** 18n } });
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Confirm the new fee" }));
    expect(did.confirmFee).toHaveBeenCalledOnce();
  });

  it("should ask to accept a price in the review that isn't the one the page showed, the order's own included", () => {
    mount({ listing: { ...LISTING, quoted: (2n * MANA) as ManaWei } });
    toReview();
    expect(screen.getByRole("button", { name: "Authorize and buy" })).toHaveAttribute("aria-disabled", "true");
  });

  it("should say what to do when the browser can't keep the history, with and without a refused send", () => {
    show({ historyBlocked: true });
    const { update } = mount();
    toReview();
    expect(screen.getByRole("alert")).toHaveTextContent("Allow site data");
    expect(screen.queryByRole("button", { name: "Authorize and buy" })).not.toBeInTheDocument();
    show({ historyBlocked: true, review: null, send: { kind: "failed", reason: "rejected", steps: [] } });
    update();
    expect(screen.getByTestId("ethereum-notice")).toHaveAttribute("data-reason", "history");
  });

  it.each(["confirm", "confirmFee"] as const)("should stop the steps left after %s once the page learns that the token is reported", (which) => {
    show(which === "confirm" ? {} : { review: null, send: { kind: "fee-moved", steps: [{ step: "buy", state: "waiting" }], confirmedMax: 1n, fee: { likely: 2n, max: 3n }, ethBalance: 10n ** 18n } });
    const { update } = mount();
    if (which === "confirm") toReview();
    fireEvent.click(screen.getByRole("button", { name: which === "confirm" ? "Authorize and buy" : "Confirm the new fee" }));
    const holds = did[which].mock.calls[0]![0] as () => boolean;
    expect(holds()).toBe(true);
    update({ reported: true });
    expect(holds()).toBe(false);
  });

  it("should look again for a purchase not confirmed yet, and try again only when the hook allows it", () => {
    show({ review: null, send: { kind: "unconfirmed" } });
    const { update } = mount();
    did.refresh.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(did.refresh).toHaveBeenCalledOnce();
    const tryAgain = vi.fn();
    show({ review: null, send: { kind: "unconfirmed" }, tryAgain });
    update();
    expect(screen.queryByRole("button", { name: "Check again" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(tryAgain).toHaveBeenCalledOnce();
    expect(did.confirm).not.toHaveBeenCalled();
  });

  it("should tell the page once when it went through, also with the dialog closed", () => {
    show({ review: null, send: { kind: "sending", steps: [{ step: "buy", state: "sent" }] } });
    const { update, onBought } = mount();
    update({ open: false });
    expect(screen.queryByTestId("ethereum-send")).not.toBeInTheDocument();
    show({ review: null, send: { kind: "complete", item: base.item, price: 120n * MANA, steps: [{ step: "buy", state: "confirmed" }] } });
    update({ open: false });
    const onBoughtLater = vi.fn();
    update({ open: false, onBought: onBoughtLater });
    expect(onBought).toHaveBeenCalledOnce();
    expect(onBoughtLater).not.toHaveBeenCalled();
    expect(invalidateAfterPurchase).toHaveBeenCalledExactlyOnceWith(expect.anything(), { contractAddress: net.land.toLowerCase(), tokenId: "42" });
  });

  it.each([
    ["take the token off the cart it was saved in", ACCOUNT, 0],
    ["leave another account's cart alone", `0x${"b2".repeat(20)}`, 1],
  ])("should %s, once the purchase is sent, also with the page left", (_what, inCart, left) => {
    const cart = createCartStore({ storage: () => null });
    cart.scopeTo(inCart);
    cart.add({ asset: tokenAsset(1, evmAddress(net.land), "42"), listing: { tradeId: "trade-1" }, display: { name: "Parcel 1,2" } });
    show();
    mount({}, cart);
    expect(cart.getSnapshot().lines).toHaveLength(1);
    cleanup();
    hook.buySent();
    expect(cart.getSnapshot().lines).toHaveLength(left);
  });

  it("should stay open while a step has to be sent", () => {
    show({ review: null, mustStayOpen: true, send: { kind: "sending", steps: [{ step: "buy", state: "waiting" }] } });
    const { onClose } = mount();
    fireEvent.click(screen.getByRole("button", { name: /close/i }));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("should keep what was sent on screen when the switch goes off, and say so when nothing was", () => {
    show({ review: null, send: { kind: "sending", steps: [{ step: "buy", state: "sent" }] } });
    const { update } = mount();
    hook.capable = false;
    show({ funds: "checking", review: null });
    update();
    expect(screen.getByTestId("ethereum-send")).toHaveAttribute("data-state", "sending");
  });

  it.each([
    ["another account", `0x${"b2".repeat(20)}`, false],
    ["another account that can send here too", `0x${"b2".repeat(20)}`, true],
  ])("should close, and never show what one account sent, for %s", (_who, next, capable) => {
    const send = { kind: "sending", steps: [{ step: "buy", state: "sent" }] } as EthereumPurchaseView["send"];
    show({ review: null, txUrl: "https://etherscan.io/tx/0xa", send });
    const { update, onClose } = mount();
    hook.account = next;
    hook.capable = capable;
    update();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(onClose).toHaveBeenCalledOnce();
    expect(lastPurchase()).toBeNull();
    // Closed by the page and opened again, it starts from what the page has for that account.
    update({ open: false });
    show(capable ? {} : { funds: "checking", review: null });
    update({ open: true });
    expect(screen.queryByTestId("ethereum-send")).not.toBeInTheDocument();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("should never show what an account sent once nobody is signed in", () => {
    const next = "";
    show({ review: null, txUrl: "https://etherscan.io/tx/0xa", send: { kind: "sending", steps: [{ step: "buy", state: "sent" }] } });
    const { update } = mount();
    expect(screen.getByRole("link", { name: /etherscan/i })).toBeInTheDocument();
    hook.account = next;
    hook.capable = false;
    show({ funds: "checking", review: null });
    update();
    expect(screen.queryByTestId("ethereum-send")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /etherscan/i })).not.toBeInTheDocument();
    expect(screen.getByTestId("ethereum-notice")).toHaveAttribute("data-reason", "off");
  });

  it("should count an order made again at the same price as another listing", () => {
    const { update } = mount();
    toReview();
    update({ listing: { ...LISTING, orderId: "order-2" } });
    expect(screen.getByRole("alert")).toHaveTextContent("This listing changed");
    expect(screen.queryByRole("button", { name: "Authorize and buy" })).not.toBeInTheDocument();
  });

  it("should say it isn't available when the switch is off and nothing was sent", () => {
    hook.capable = false;
    mount();
    expect(screen.getByTestId("ethereum-notice")).toHaveAttribute("data-reason", "off");
  });

  it("should say it can't be bought here when the order is another marketplace's", () => {
    mount({ listing: { ...LISTING, marketplaceAddress: `0x${"99".repeat(20)}` } });
    expect(screen.getByTestId("ethereum-notice")).toHaveAttribute("data-reason", "unsupported");
  });

  describe("when the listing is a trade", () => {
    const listing = { ...LISTING, tradeId: "trade-1", marketplaceAddress: null };
    const trade = { id: "trade-1", chainId: 1, sent: [{ assetType: TRADE_ASSET.ERC721, contractAddress: net.land, tokenId: "42", extra: "" }], received: [{ assetType: TRADE_ASSET.ERC20, contractAddress: ACCOUNT, amount: "1", extra: "", beneficiary: ACCOUNT }] } as unknown as Trade;

    it("should never hand the hook a trade of another token", async () => {
      const other = { ...trade, sent: [{ ...trade.sent[0]!, tokenId: "43" }] } as Trade;
      mount({ listing, loadTrade: async () => other });
      await waitFor(() => expect(screen.getByTestId("ethereum-notice")).toHaveAttribute("data-reason", "unsupported"));
      expect(hook.seen.every((purchase) => purchase === null)).toBe(true);
    });

    it("should offer to read it again when it can't be read", async () => {
      const loadTrade = vi.fn().mockRejectedValue(new Error("down"));
      mount({ listing, loadTrade });
      await waitFor(() => expect(screen.getByTestId("ethereum-notice")).toHaveAttribute("data-reason", "listing-unread"));
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(loadTrade).toHaveBeenCalledTimes(2));
    });
  });

  describe("when another purchase of the account is on its way", () => {
    it.each([
      ["before its review", null],
      ["as it is sent", { kind: "failed", reason: "rejected", steps: [{ step: "buy", state: "waiting" }] }],
    ])("should say so %s, with nothing to confirm, and look again when asked", (_when, send) => {
      show({ funds: "checking", review: null, send: send as EthereumPurchaseView["send"], waitsForAnother: { txUrl: "https://etherscan.io/tx/0xb", earlierTransfer: false } });
      const page = mount();
      expect(screen.getByRole("link", { name: /etherscan/i })).toHaveAttribute("href", "https://etherscan.io/tx/0xb");
      expect(screen.getByTestId("ethereum-notice")).toHaveAttribute("data-reason", "waits");
      expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
      did.refresh.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      expect(did.refresh).toHaveBeenCalledOnce();
      // That read under way: its Check again shows so.
      show({ funds: "checking", review: null, send: send as EthereumPurchaseView["send"], waitsForAnother: { txUrl: "https://etherscan.io/tx/0xb", earlierTransfer: false }, busy: true });
      page.update();
      expect(screen.getByRole("button", { name: "Check again" })).toHaveAttribute("aria-busy", "true");
    });

    it("should still say what a step of this one cost", () => {
      show({ review: null, waitsForAnother: { txUrl: null, earlierTransfer: false }, send: { kind: "failed", reason: "rejected", steps: [{ step: "approve", state: "confirmed", fee: 1n }, { step: "buy", state: "waiting" }] } });
      mount();
      expect(screen.getByTestId("ethereum-send")).toHaveTextContent("MANA authorized");
    });

    it("should say so over a failure whose turned-down step was kept, link that send and look again when asked", () => {
      show({ review: null, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xb", earlierTransfer: false }, txUrl: "https://etherscan.io/tx/0xf", send: { kind: "failed", reason: "reverted", steps: [{ step: "buy", state: "failed", fee: 1n }] } });
      mount();
      expect(screen.getByText("Another transaction from your account is on its way, so a new try can't be sent yet. Check again once it ends.")).toBeInTheDocument();
      expect(screen.getByRole("link", { name: /etherscan/i })).toHaveAttribute("href", "https://etherscan.io/tx/0xb");
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      did.refresh.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      expect(did.refresh).toHaveBeenCalledOnce();
    });

    it("should say so over a new fee a read finds behind it, with no fee to confirm, link that send and look again when asked", () => {
      show({ review: null, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xb", earlierTransfer: false }, txUrl: null, send: { kind: "fee-moved", steps: [{ step: "buy", state: "waiting" }], confirmedMax: 2n, fee: { likely: 1n, max: 3n }, ethBalance: 10n ** 18n } });
      mount();
      expect(screen.getByText(/^Another transaction from your account is on its way, so .+ can't be sent yet\. Check again once it ends\.$/)).toBeInTheDocument();
      expect(screen.getByRole("link", { name: /etherscan/i })).toHaveAttribute("href", "https://etherscan.io/tx/0xb");
      expect(screen.queryByRole("button", { name: "Confirm the new fee" })).toBeNull();
      did.refresh.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      expect(did.refresh).toHaveBeenCalledOnce();
    });
  });

  it("should read neither the listing nor the Estate while it is closed and only follows a purchase", async () => {
    const loadTrade = vi.fn(async () => Promise.reject(new Error("not asked")));
    const loadEstate = vi.fn(async () => Promise.reject(new Error("not asked")));
    const kept = { kind: "kept" as const, key: "what was sent", item: base.item };
    const { update } = mount({ open: false, kept, listing: { ...LISTING, contractAddress: net.estate, tradeId: "trade-1", orderId: null }, loadTrade, loadEstate });
    await act(async () => {});
    expect(lastPurchase()).toBe(kept);
    expect(loadTrade).not.toHaveBeenCalled();
    expect(loadEstate).not.toHaveBeenCalled();
    update({ open: true });
    await waitFor(() => expect(loadEstate).toHaveBeenCalledOnce());
    expect(loadTrade).toHaveBeenCalledOnce();
  });

  describe("when it is an Estate sold by a trade", () => {
    const listing = { ...LISTING, contractAddress: net.estate, tradeId: "trade-1", orderId: null, parcels: [{ x: 12, y: -4 }] };
    const sold = () =>
      ({
        id: "trade-1",
        chainId: 1,
        sent: [{ assetType: TRADE_ASSET.ERC721, contractAddress: net.estate, tokenId: "42", extra: `0x${"ab".repeat(32)}` }],
        received: [{ assetType: TRADE_ASSET.ERC20, contractAddress: ACCOUNT, amount: "1", extra: "", beneficiary: ACCOUNT }],
      }) as unknown as Trade;

    it("should buy it once its parcels are the page's", async () => {
      const loadEstate = vi.fn(async () => ({ fingerprint: `0x${"ab".repeat(32)}` as const, asShown: true }));
      mount({ listing, loadTrade: async () => sold(), loadEstate });
      await waitFor(() => expect(lastPurchase()).toMatchObject({ kind: "trade", trade: { id: "trade-1" } }));
      expect(loadEstate).toHaveBeenCalledExactlyOnceWith(listing, expect.anything());
    });

    it.each([
      ["holds other parcels than the page shows", async () => ({ fingerprint: `0x${"ab".repeat(32)}` as const, asShown: false }), "estate-changed"],
      ["can't be read", async () => Promise.reject(new Error("down")), "estate-unread"],
    ])("should not sell it when it %s", async (_when, loadEstate, reason) => {
      mount({ listing, loadTrade: async () => sold(), loadEstate });
      expect(await screen.findByTestId("ethereum-notice")).toHaveAttribute("data-reason", reason);
      expect(lastPurchase()).toBeNull();
    });
  });

  describe("when it is an Estate", () => {
    const listing = { ...LISTING, contractAddress: net.estate };
    const FINGERPRINT = `0x${"ab".repeat(32)}` as const;
    const AS_SHOWN = { fingerprint: FINGERPRINT, asShown: true };

    it("should buy the composition read when it opened", async () => {
      mount({ listing, loadEstate: async () => AS_SHOWN });
      await waitFor(() => expect(lastPurchase()).toMatchObject({ kind: "legacy", fingerprint: FINGERPRINT }));
    });

    it("should sell nothing when it doesn't hold the parcels the page shows", async () => {
      mount({ listing, loadEstate: async () => ({ fingerprint: FINGERPRINT, asShown: false }) });
      await waitFor(() => expect(screen.getByTestId("ethereum-notice")).toHaveAttribute("data-reason", "estate-changed"));
      expect(hook.seen.every((purchase) => purchase === null)).toBe(true);
      expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    });

    it("should stop before the review when it can't be read", async () => {
      mount({ listing, loadEstate: async () => Promise.reject(new Error("down")) });
      await waitFor(() => expect(screen.getByTestId("ethereum-notice")).toHaveAttribute("data-reason", "estate-unread"));
      expect(hook.seen.every((purchase) => purchase === null)).toBe(true);
    });

    describe("and this browser already sent a purchase of it", () => {
      const kept = { kind: "kept" as const, key: purchaseKey({ kind: "legacy", order: { contractAddress: net.estate, tokenId: "42", price: "1", chainId: 1 }, item: base.item }, 1), item: base.item };

      it("should show that one before the Estate is read, and the listing's purchase once it was, which can be tried again", async () => {
        const tryAgain = vi.fn();
        show({ review: null, send: { kind: "unconfirmed" } });
        let answer: (value: typeof AS_SHOWN) => void = () => {};
        mount({ listing, kept, loadEstate: () => new Promise((resolve) => (answer = resolve)) });
        expect(screen.getByTestId("ethereum-send")).toBeInTheDocument();
        expect(lastPurchase()).toBe(kept);
        expect(did.refresh).toHaveBeenCalledOnce();
        show({ review: null, send: { kind: "unconfirmed" }, tryAgain });
        await act(async () => answer(AS_SHOWN));
        await waitFor(() => expect(lastPurchase()).toMatchObject({ kind: "legacy", fingerprint: FINGERPRINT }));
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        expect(tryAgain).toHaveBeenCalledOnce();
        expect(did.refresh).toHaveBeenCalledOnce();
      });

      it.each([
        ["can't be read", async () => Promise.reject(new Error("down"))],
        ["isn't the one on the page", async () => ({ fingerprint: FINGERPRINT, asShown: false }) as const],
      ])("should stay on it when the Estate %s", async (_why, loadEstate) => {
        show({ review: null, send: { kind: "unconfirmed" } });
        mount({ listing, kept, loadEstate });
        await act(async () => {});
        expect(screen.getByTestId("ethereum-send")).toHaveAttribute("data-state", "unconfirmed");
        expect(lastPurchase()).toBe(kept);
      });

      it("should read the Estate again too when the buyer checks again", async () => {
        show({ review: null, send: { kind: "unconfirmed" }, lost: true, dismiss: vi.fn(async () => {}) });
        const loadEstate = vi.fn().mockRejectedValue(new Error("down"));
        mount({ listing, kept, loadEstate });
        // Dismiss shows once the read that failed is on screen: only then does "Check again" read the Estate too.
        await screen.findByRole("button", { name: "Dismiss" });
        expect(loadEstate).toHaveBeenCalledOnce();
        did.refresh.mockClear();
        fireEvent.click(screen.getByRole("button", { name: "Check again" }));
        await waitFor(() => expect(loadEstate).toHaveBeenCalledTimes(2));
        expect(did.refresh).toHaveBeenCalledOnce();
      });
    });
  });

  describe("when this browser sent a purchase of the token and its listing is gone", () => {
    const kept = { kind: "kept" as const, key: "what was sent", item: base.item };

    it.each([
      ["on its way", { kind: "sending", steps: [{ step: "buy", state: "sent" }] }, "sending"],
      ["that went through", { kind: "complete", item: base.item, steps: [{ step: "buy", state: "confirmed", fee: 1n }] }, "complete"],
      ["that was turned down", { kind: "failed", reason: "reverted", steps: [{ step: "buy", state: "failed", fee: 1n }] }, "failed"],
    ])("should tell the one %s, with nothing to buy", (_how, send, state) => {
      show({ review: null, send: send as EthereumPurchaseView["send"] });
      mount({ listing: null, gone: true, kept });
      expect(screen.getByTestId("ethereum-send")).toHaveAttribute("data-state", state);
      expect(lastPurchase()).toBe(kept);
      expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    });

    it("should never say it can't be bought here while its records are read", () => {
      show({ funds: "checking", review: null });
      mount({ listing: null, gone: true, kept });
      expect(screen.queryByTestId("ethereum-notice")).not.toBeInTheDocument();
    });

    it("should read the page's token again when it went through", () => {
      show({ review: null, send: { kind: "complete", item: base.item, steps: [{ step: "buy", state: "confirmed", fee: 1n }] } as EthereumPurchaseView["send"] });
      const { onBought } = mount({ listing: null, gone: true, kept });
      expect(onBought).toHaveBeenCalledOnce();
      expect(invalidateAfterPurchase).toHaveBeenCalledWith(expect.anything(), { contractAddress: net.land.toLowerCase(), tokenId: "42" });
    });

    it("should let the buyer put away one the network lost, and close once it is", async () => {
      const dismiss = vi.fn(async () => {});
      show({ review: null, send: { kind: "unconfirmed" }, lost: true, dismiss });
      const { onClose } = mount({ listing: null, gone: true, kept });
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      expect(dismiss).toHaveBeenCalledOnce();
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    });

    describe("when the Dismiss ends late, once it had waited for another tab", () => {
      /** A Dismiss that waits until `release`, as one does while another tab holds the account's lock. */
      function waiting() {
        let release!: () => void;
        const dismiss = vi.fn(() => new Promise<void>((resolve) => (release = resolve)));
        return { dismiss, release: () => act(async () => release()) };
      }

      it("should leave the dialog another account opened since alone", async () => {
        const { dismiss, release } = waiting();
        show({ review: null, send: { kind: "unconfirmed" }, lost: true, dismiss });
        const { update, onClose } = mount({ listing: null, gone: true, kept });
        fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
        hook.account = `0x${"b2".repeat(20)}`;
        update();
        expect(onClose).toHaveBeenCalledOnce();
        // The page closes it, and the other account opens its own.
        update({ open: false });
        show({ review: null, send: { kind: "sending", steps: [{ step: "buy", state: "sent" }] } });
        update({ open: true });
        expect(screen.getByTestId("ethereum-send")).toHaveAttribute("data-state", "sending");
        await release();
        expect(onClose).toHaveBeenCalledOnce();
      });

      it("should leave alone the dialog the same account opened again since", async () => {
        const { dismiss, release } = waiting();
        show({ review: null, send: { kind: "unconfirmed" }, lost: true, dismiss });
        const { update, onClose } = mount({ listing: null, gone: true, kept });
        fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
        fireEvent.click(screen.getByRole("button", { name: /close/i }));
        expect(onClose).toHaveBeenCalledOnce();
        update({ open: false });
        update({ open: true });
        await release();
        expect(onClose).toHaveBeenCalledOnce();
        expect(screen.getByRole("dialog")).toBeInTheDocument();
      });
    });

    it("should stay open when it can't be put away", async () => {
      show({ review: null, send: { kind: "unconfirmed" }, lost: true, dismiss: vi.fn(async () => Promise.reject(new Error("storage"))) });
      const { onClose } = mount({ listing: null, gone: true, kept });
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      expect(await screen.findByText(/This browser couldn't save that/)).toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();
    });

    it.each([
      ["can't be bought here", async () => ({ id: "trade-1", chainId: 1, sent: [], received: [] }) as unknown as Trade, false],
      ["couldn't be read, beside another look", async () => Promise.reject(new Error("down")), true],
    ])("should offer to put it away when the token's listing %s", async (_why, loadTrade, again) => {
      show({ review: null, send: { kind: "unconfirmed" }, lost: true, dismiss: vi.fn(async () => {}) });
      mount({ listing: { ...LISTING, tradeId: "trade-1", orderId: null }, loadTrade, kept });
      expect(await screen.findByRole("button", { name: "Dismiss" })).toBeInTheDocument();
      expect(screen.queryAllByRole("button", { name: "Check again" })).toHaveLength(again ? 1 : 0);
    });

    it("should not offer to put it away while the page still has a listing to read", () => {
      show({ review: null, send: { kind: "unconfirmed" }, lost: true, dismiss: vi.fn(async () => {}) });
      mount({ listing: { ...LISTING, tradeId: "trade-1", orderId: null }, loadTrade: () => new Promise<Trade>(() => {}), kept });
      expect(screen.queryByRole("button", { name: "Dismiss" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Check again" })).toBeInTheDocument();
    });

    it("should move to the token's new listing once the network lost the one sent", () => {
      show({ review: null, send: { kind: "unconfirmed" }, lost: true });
      mount({ listing: LISTING, kept });
      expect(lastPurchase()).toMatchObject({ kind: "legacy", order: { tokenId: "42" } });
    });

    it("should stay on it when the token is on sale again under another listing, and not buy that one", () => {
      show({ review: REVIEW, send: { kind: "unconfirmed" } });
      mount({ listing: LISTING, kept });
      expect(lastPurchase()).toBe(kept);
      expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
    });
  });
});
