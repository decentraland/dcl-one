// @vitest-environment jsdom
import "../../test-setup";
import { resetConfirmedForTests } from "../lib/confirmed-sales";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import type { ShopWalletHost } from "@dcl/one-ui/apps/shop/session";
import { setShopClient } from "@shop/api/document-client";
import { landNetwork } from "@shop/land/contracts";
import { myLandKey } from "@shop/land/my-land";
import type { MyAsset } from "@shop/market/lib/api";
import { BOOK } from "@shop/payment/fixtures";
import type { EthereumPurchaseEnv, EthereumPurchaseView } from "../ethereum/useEthereumPurchase";
import type { EthereumPurchase } from "../ethereum/venue";
import { memoryRecords, TEST_CHAIN } from "../ethereum/testing";
import { purchaseKey } from "../ethereum/venue";
import { nftRow } from "../fixtures";
import { parcelResult } from "../../land/fixtures";
import { fakeShop, fakeWallet } from "../testing";
import type { TokenRecord } from "./TokenAction";

const hook = vi.hoisted(() => ({ capable: true, view: {} as Record<string, unknown>, seen: [] as unknown[], options: undefined as unknown }));
vi.mock("../ethereum/capability", () => ({ useEthereumByEmail: () => hook.capable }));
vi.mock("../ethereum/useEthereumPurchase", () => ({
  useEthereumPurchase: (purchase: unknown, _env: unknown, options?: unknown) => {
    hook.seen.push(purchase);
    hook.options = options;
    return hook.view;
  },
}));
vi.mock("../../mana/useBuyManaByCard", () => ({ useBuyManaByCard: () => "on" }));
// What the dialog asks of the ETH and MANA funding, which otherwise runs as it is.
const funding = vi.hoisted(() => ({ free: undefined as boolean | undefined }));
vi.mock("../../mana/useEthereumFunding", async (original) => {
  const real = await original<typeof import("../../mana/useEthereumFunding")>();
  return { ...real, useEthereumFunding: (args: Parameters<typeof real.useEthereumFunding>[0]) => ((funding.free = args.free), real.useEthereumFunding(args)) };
});
// An Estate as its page shows it: its parcels read, then its fingerprint with them.
const marked = vi.hoisted(() => ({ gone: 0 }));
vi.mock("../../seller/lib/manage-cache", async (original) => {
  const real = await original<typeof import("../../seller/lib/manage-cache")>();
  return { ...real, patchManageCaches: (...args: Parameters<typeof real.patchManageCaches>) => ((marked.gone += args[2].kind === "gone" ? 1 : 0), real.patchManageCaches(...args)) };
});
const estateHook = vi.hoisted(() => ({ ready: true, empty: null as string | null, retry: null as (() => void) | null, fingerprint: async (): Promise<`0x${string}` | undefined> => undefined }));
vi.mock("./useOfferedEstate", async (original) => ({ ...(await original<object>()), useOfferedEstate: () => estateHook }));

const { TransferDialog } = await import("./TransferDialog");

const TO = `0x${"c3".repeat(20)}`;
const OTHER = `0x${"d4".repeat(20)}`;
const FUNDS = { mana: { needed: 0n, balance: 0n }, eth: { likelyFee: 1n, maxFee: 2n, balance: 10n ** 18n } };
const REVIEW = { spender: "", price: 0n, approve: null, fee: { likely: 10n ** 15n, max: 3n * 10n ** 15n }, steps: ["record", "transfer"], allowanceLeft: null, transfer: { to: TO, contract: false, onPolygon: false, earlier: [] as string[], acceptances: 0 } };
const acts = () => ({ refresh: vi.fn(async () => false), confirm: vi.fn(async () => true), confirmFee: vi.fn(async () => true) });
let did: ReturnType<typeof acts>;
const show = (over: Partial<EthereumPurchaseView> = {}) => {
  hook.view = {
    funds: FUNDS,
    review: REVIEW,
    usd: {},
    send: null,
    done: null,
    tryAgain: null,
    lost: false,
    dismiss: null,
    waitsForAnother: null,
    historyBlocked: false,
    wentTo: null,
    stillOut: [],
    stillHeld: null,
    stillGiven: null,
    halfway: false,
    txUrl: null,
    mustStayOpen: false,
    busy: false,
    ...did,
    ...over,
  };
};
const lastPurchase = () => hook.seen.at(-1) as Extract<EthereumPurchase, { kind: "transfer" }> | null;

/** A NAME on Ethereum, `category` else, of an email account, with the transfer dialog open over it. */
function open({ category = "ens", records = memoryRecords(), before, onSale = false, chainId }: { category?: "ens" | "parcel" | "estate" | "wearable"; records?: ReturnType<typeof memoryRecords>; before?: (account: string) => void; onSale?: boolean; chainId?: number } = {}) {
  // A token of its own when it is on sale or on another chain: the shop's reads of the other one are kept between tests.
  const tokenId = onSale ? "67" : chainId ? "68" : "66";
  const wallet = fakeWallet({ chainId: chainId ?? (category === "wearable" ? 137 : 1) });
  before?.(wallet.address);
  // LAND's own registry: the Shop sends only what the signing guard knows (`isSendable`).
  const shopOf = (owner: string) => {
    const token = nftRow({ tokenId, name: category === "ens" ? "pepin" : "Thing", category, owner, onSale: onSale ? { price: "1000000000000000000" } : null, ...(category === "parcel" ? { contract: landNetwork(1).land } : category === "estate" ? { contract: landNetwork(1).estate } : {}), ...(chainId ? { chainId } : {}) });
    setShopClient(fakeShop([{ method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [token], total: 1 } }) }], { signer: owner }).client);
  };
  shopOf(wallet.address);
  onTestFinished(() => setShopClient(null));
  const hostOf = (signer: ReturnType<typeof fakeWallet>): ShopWalletHost => ({
    identity: { signer: signer.address, ephemeral: { address: "0x0000000000000000000000000000000000000001", privateKey: `0x${"11".repeat(32)}` }, expiration: new Date(Date.now() + 3_600_000).toISOString(), authChain: [] },
    walletKind: "managed",
    provider: () => signer,
  });
  let host = hostOf(wallet);
  const onClose = vi.fn();
  const env = { chainId: TEST_CHAIN, records } as unknown as EthereumPurchaseEnv;
  const contract = category === "ens" ? BOOK.registrar.contract : category === "parcel" ? landNetwork(1).land : category === "estate" ? landNetwork(1).estate : BOOK.collection;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const dialog = () => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ShopWalletProvider host={host}>
          <TransferDialog contractAddress={contract} tokenId={tokenId} onClose={onClose} env={env} />
        </ShopWalletProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  const { unmount, rerender } = render(dialog());
  // Renders it again, as a change of the hook's state would; `switchTo`, with another account signed in.
  return {
    wallet,
    onClose,
    contract,
    client,
    tokenId,
    unmount,
    rerender: () => rerender(dialog()),
    // The page's token read again with `other` as its owner, as the person who switched accounts would have it.
    switchTo: (other: ReturnType<typeof fakeWallet>) => {
      shopOf(other.address);
      void client.invalidateQueries({ queryKey: ["token"] });
      host = hostOf(other);
      rerender(dialog());
    },
  };
}
/** Enters `to` and goes on from the address step. */
async function toAddress(to = TO) {
  fireEvent.change(await screen.findByPlaceholderText("0x..."), { target: { value: to } });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
}
async function toReview(to = TO) {
  await toAddress(to);
  return screen.findByTestId("shop-transfer-confirm");
}

describe("an email account's transfer on Ethereum", () => {
  beforeEach(() => {
    hook.capable = true;
    hook.seen = [];
    did = acts();
    show();
  });

  describe("at the address", () => {
    it("should ask for no wallet, and review the transfer to that address from the account's own", async () => {
      const { contract } = open();
      const review = await toReview(TO.toUpperCase().replace("0X", "0x"));
      expect(screen.queryByText(/isn't available from this account/)).toBeNull();
      expect(lastPurchase()).toMatchObject({ kind: "transfer", contractAddress: contract, tokenId: "66", to: TO, item: { name: "pepin.dcl.eth", kind: "NAME" } });
      expect(within(review).getByTestId("shop-transfer-address").textContent!.toLowerCase()).toBe(TO);
    });

    it("should say that an address is one of Decentraland's contracts, and go no further", async () => {
      open();
      fireEvent.change(await screen.findByPlaceholderText("0x..."), { target: { value: landNetwork(1).land } });
      expect(screen.getByText("That address is one of Decentraland's contracts. What you send to it can be lost.")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
      expect(lastPurchase() ?? null).toBeNull();
    });

    it("should say that it isn't available for a collection on Ethereum that the signing guard doesn't send", async () => {
      open({ category: "wearable", chainId: 1 });
      expect(await screen.findByText(/isn't available from this account/)).toBeInTheDocument();
      expect(screen.queryByPlaceholderText("0x...")).toBeNull();
    });

    it("should say that it isn't available when the capability is off", async () => {
      hook.capable = false;
      open();
      expect(await screen.findByText(/isn't available from this account/)).toBeInTheDocument();
    });

    it("should hold a try whose fee moved before anything went once the token is on sale, as it holds the review", async () => {
      const { EthereumTransfer } = await import("./EthereumTransfer");
      show({ review: null, send: { kind: "fee-moved", steps: [{ step: "transfer", state: "waiting" }], confirmedMax: 1n, fee: { likely: 2n, max: 3n }, ethBalance: 10n ** 18n } });
      const wallet = fakeWallet({ chainId: 1 });
      const host: ShopWalletHost = {
        identity: { signer: wallet.address, ephemeral: { address: "0x0000000000000000000000000000000000000001", privateKey: `0x${"11".repeat(32)}` }, expiration: new Date(Date.now() + 3_600_000).toISOString(), authChain: [] },
        walletKind: "managed",
        provider: () => wallet,
      };
      const token = { id: `${BOOK.registrar.contract}-66`, contractAddress: BOOK.registrar.contract, tokenId: "66", itemId: null, name: "pepin", category: "ens", image: "", network: "ETHEREUM", chainId: 1, isOnSale: true, openRentalId: null, owner: wallet.address } as unknown as TokenRecord;
      render(
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>
            <ShopWalletProvider host={host}>
              <EthereumTransfer token={token} to={TO} onBack={() => {}} onClose={() => {}} block={{ text: "pepin.dcl.eth is on sale. Remove the listing to transfer it." }} env={{ chainId: TEST_CHAIN, records: memoryRecords() } as unknown as EthereumPurchaseEnv} />
            </ShopWalletProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      expect(await screen.findByTestId("shop-transfer-blocked")).toHaveTextContent("is on sale");
      expect(screen.queryByRole("button", { name: "Confirm the new fee" })).toBeNull();
    });

    it("should hold a resumed transfer of a token now on sale, as the wallet's review does, and send nothing", async () => {
      // A NAME's record went to OTHER before the reload; the NAME was listed since.
      const kept = { kind: "transfer", chainId: TEST_CHAIN, contractAddress: BOOK.registrar.contract.toLowerCase(), tokenId: "67", to: OTHER, item: { name: "pepin.dcl.eth", kind: "NAME" } } as const;
      const records = memoryRecords();
      show({ review: { ...REVIEW, steps: ["transfer"] } as never, stillHeld: true, stillGiven: true });
      open({
        records,
        onSale: true,
        before: (account) =>
          records.write(account, [{ purchase: purchaseKey(kept, TEST_CHAIN), step: "approve", attempt: "a", hash: `0x${"e4".repeat(32)}`, nonce: 3, maxFee: "1", sentAt: Date.now() - 60_000, outcome: "success", block: "99", settledAt: Date.now() - 50_000 } as never]),
      });
      const blocked = await screen.findByTestId("shop-transfer-blocked");
      expect(blocked).toHaveTextContent("pepin.dcl.eth is on sale. Remove the listing to transfer it.");
      expect(screen.queryByRole("button", { name: "Transfer" })).toBeNull();
      expect(did.confirm).not.toHaveBeenCalled();
    });

    it("should still say what went when a try whose record went meets a listing", async () => {
      const kept = { kind: "transfer", chainId: TEST_CHAIN, contractAddress: BOOK.registrar.contract.toLowerCase(), tokenId: "67", to: OTHER, item: { name: "pepin.dcl.eth", kind: "NAME" } } as const;
      const records = memoryRecords();
      show({ review: null, send: { kind: "failed", reason: "rejected", steps: [{ step: "record", state: "confirmed", fee: 10n ** 14n }, { step: "transfer", state: "waiting" }] }, stillHeld: true, stillGiven: true });
      open({
        records,
        onSale: true,
        before: (account) =>
          records.write(account, [{ purchase: purchaseKey(kept, TEST_CHAIN), step: "approve", attempt: "a", hash: `0x${"e4".repeat(32)}`, nonce: 3, maxFee: "1", sentAt: Date.now() - 60_000, outcome: "success", block: "99", settledAt: Date.now() - 50_000 } as never]),
      });
      expect(await screen.findByText(/The NAME is still yours, but the other account already decides where it points\./)).toBeInTheDocument();
      expect(screen.queryByTestId("shop-transfer-blocked")).toBeNull();
    });

    it("should open on the transfer this browser sent and hasn't seen end, after a reload", async () => {
      const kept = { kind: "transfer", chainId: TEST_CHAIN, contractAddress: BOOK.registrar.contract.toLowerCase(), tokenId: "66", to: OTHER, item: { name: "pepin.dcl.eth", kind: "NAME" } } as const;
      const records = memoryRecords();
      show({ send: { kind: "sending", steps: [{ step: "transfer", state: "sent" }] }, review: null, mustStayOpen: true });
      open({
        records,
        before: (account) => records.write(account, [{ purchase: purchaseKey(kept, TEST_CHAIN), step: "buy", attempt: "a", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: Date.now() }]),
      });
      await waitFor(() => expect(lastPurchase()).toMatchObject({ kind: "transfer", to: OTHER }));
      expect(screen.queryByPlaceholderText("0x...")).toBeNull();
    });
  });

  describe("at its review", () => {
    it("should show the fee and a NAME's two steps, then send both from the account", async () => {
      open();
      const review = await toReview();
      expect(within(review).getByTestId("shop-transfer-fee")).toHaveTextContent("Network fee for bothabout 0.001 ETH · up to 0.003 ETH");
      expect(within(review).getByTestId("shop-transfer-steps")).toHaveTextContent("A NAME takes two transactions: first the other account gets control of it, then the NAME itself.");
      expect(review).toHaveTextContent("Confirming here sends both from your email account.");
      fireEvent.click(within(review).getByRole("button", { name: "Transfer" }));
      expect(did.confirm).toHaveBeenCalledOnce();
    });

    it("should name no second step for a NAME whose control went before, nor for LAND", async () => {
      show({ review: { ...REVIEW, steps: ["transfer"] } as never });
      open({ category: "parcel" });
      const review = await toReview();
      expect(within(review).queryByTestId("shop-transfer-steps")).toBeNull();
      expect(within(review).getByTestId("shop-transfer-fee")).toHaveTextContent(/^Network feeabout/);
      expect(review).toHaveTextContent("Confirming here sends it from your email account.");
    });

    it.each([
      ["a contract", { contract: true, onPolygon: false }, "shop-transfer-contract", "This address is a smart contract. Only send it if you know who controls it."],
      ["a contract on Polygon only", { contract: false, onPolygon: true }, "shop-transfer-other-chain", "This address is a contract on Polygon, but not on Ethereum. What you send to it on Ethereum can be lost."],
      ["unread on Polygon", { contract: false, onPolygon: null }, "shop-transfer-other-chain-unread", "We couldn't check whether this address is a contract on Polygon. If it is, what you send to it on Ethereum can be lost."],
    ])("should say what the store read of the address when it is %s", async (_, read, testId, text) => {
      show({ review: { ...REVIEW, transfer: { ...REVIEW.transfer, ...read } } as never });
      open();
      const review = await toReview();
      expect(within(review).getByTestId(testId)).toHaveTextContent(text);
      expect(within(review).getByRole("button", { name: "Transfer" })).toBeEnabled();
    });

    it.each([
      [[OTHER], /^Your earlier transfer to 0xd4d4…d4d4 can still go through\. If it does, this one won't\.$/i],
      [[OTHER, `0x${"e6".repeat(20)}`], /^One of your earlier transfers, to 0xd4d4…d4d4 or 0xe6e6…e6e6, can still go through\. If it does, this one won't\.$/i],
      [[OTHER, `0x${"e6".repeat(20)}`, `0x${"f7".repeat(20)}`], /^One of your earlier transfers, to 0xd4d4…d4d4, 0xe6e6…e6e6 or 0xf7f7…f7f7, can still go through\./i],
    ])("should name who earlier transfers that can still go through are for (%j)", async (earlier, text) => {
      show({ review: { ...REVIEW, transfer: { ...REVIEW.transfer, earlier } } as never });
      open();
      const review = await toReview();
      expect(within(review).getByTestId("shop-transfer-earlier")).toHaveTextContent(text);
    });

    it.each([
      ["one offer it accepted", [], 1, ["An offer you accepted earlier for this NAME can still go through. If it does, the buyer gets the NAME and this transfer won't happen."]],
      ["several offers it accepted", [], 2, ["One of the offers you accepted earlier for this NAME can still go through. If it does, the buyer gets the NAME and this transfer won't happen."]],
      ["an offer it accepted and a transfer", [OTHER], 1, ["An offer you accepted earlier for this NAME can still go through. If it does, the buyer gets the NAME and this transfer won't happen."]],
      ["nothing it accepted", [], 0, []],
    ] as const)("should say when %s the network lost can still go through instead", async (_, earlier, acceptances, texts) => {
      show({ review: { ...REVIEW, transfer: { ...REVIEW.transfer, earlier: [...earlier], acceptances } } as never });
      open();
      const review = await toReview();
      const notes = within(review).queryAllByTestId("shop-transfer-earlier-acceptance");
      expect(notes.map((note) => note.textContent?.replace(/\s+/g, " ").trim())).toEqual(texts);
      // A lost transfer keeps its own note, on its own line.
      if (earlier.length) expect(within(review).getByTestId("shop-transfer-earlier")).toHaveTextContent(/^Your earlier transfer to 0xd4d4…d4d4 can still go through\./);
    });

    it("should hold the transfer while the ETH for its fee is short, with a way to get some", async () => {
      show({ funds: { ...FUNDS, eth: { likelyFee: 1n, maxFee: 2n, balance: 1n } } });
      open();
      const review = await toReview();
      expect(within(review).getByRole("button", { name: "Transfer" })).toBeDisabled();
      expect(within(review).getByRole("button", { name: "Buy ETH" })).toBeInTheDocument();
      expect(within(review).queryByText("MANA on Ethereum")).toBeNull();
      // Its row says the fee: no second one.
      expect(within(review).queryByTestId("shop-transfer-fee")).toBeNull();
    });

    it("should offer to read the balance again, until it is known, when a read after Buy ETH couldn't tell it over a new fee", async () => {
      const feeMoved = { kind: "fee-moved", steps: [{ step: "transfer", state: "waiting" }], confirmedMax: 1n, fee: { likely: 2n, max: 3n }, ethBalance: 1n } as const;
      show({ review: null, send: feeMoved });
      const dialog = open({ category: "parcel" });
      await toAddress();
      expect(await screen.findByRole("button", { name: "Confirm the new fee" })).toHaveAttribute("aria-disabled", "true");
      expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
      // Back from Buy ETH, the read couldn't tell the balance: the store keeps the new fee and the balance it last read.
      show({ review: null, send: feeMoved, funds: { mana: { needed: 0n, balance: null }, eth: null } });
      dialog.rerender();
      expect(await screen.findByText(/We couldn't read your balance again, so if you just got some, check again\./)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Confirm the new fee" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      expect(did.refresh).toHaveBeenCalled();
      // While it is read again, Check again stays, never a Confirm the new fee turned off in between.
      show({ review: null, send: feeMoved, funds: "checking", busy: true });
      dialog.rerender();
      expect(await screen.findByRole("button", { name: "Check again" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Confirm the new fee" })).toBeNull();
      // Read again, the balance is known and enough: the store drops the refused send for a new review, at the fee now, as
      // its read does (`transfer.test.ts`), and the transfer can be sent from it.
      show({ review: { ...REVIEW, steps: ["transfer"] }, send: null });
      dialog.rerender();
      const review = await screen.findByTestId("shop-transfer-confirm");
      expect(within(review).getByRole("button", { name: "Transfer" })).toBeEnabled();
      expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
    });

    describe("of an Estate", () => {
      const FINGERPRINT = `0x${"f0".repeat(32)}` as const;
      beforeEach(() => {
        estateHook.ready = true;
        estateHook.empty = null;
        estateHook.retry = null;
        estateHook.fingerprint = async () => FINGERPRINT;
      });

      it("should review it with the parcels its page shows, once they are read with its fingerprint", async () => {
        // Read with no fingerprint, the store has funds and no review: it isn't still reading what was sent.
        show({ review: null, funds: { mana: { needed: 0n, balance: null }, eth: null } });
        open({ category: "estate" });
        await toAddress();
        await waitFor(() => expect(lastPurchase()).toMatchObject({ kind: "transfer", fingerprint: FINGERPRINT }));
        // The store read it first with no fingerprint to review it with: it reviews it again now.
        await waitFor(() => expect(did.refresh).toHaveBeenCalledOnce());
      });

      it("should keep the failed screen of a resumed transfer when its fingerprint arrives, reviewing nothing over it", async () => {
        const kept = { kind: "transfer", chainId: TEST_CHAIN, contractAddress: landNetwork(1).estate.toLowerCase(), tokenId: "66", to: OTHER, item: { name: "Thing", kind: "Estate" } } as const;
        const records = memoryRecords();
        show({ review: null, send: { kind: "failed", reason: "reverted", steps: [{ step: "transfer", state: "failed", fee: 10n ** 14n }] } });
        open({
          category: "estate",
          records,
          before: (account) => records.write(account, [{ purchase: purchaseKey(kept, TEST_CHAIN), step: "buy", attempt: "a", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: Date.now() }]),
        });
        await waitFor(() => expect(lastPurchase()).toMatchObject({ kind: "transfer", fingerprint: FINGERPRINT }));
        expect(await screen.findByRole("dialog", { name: "The transfer didn't go through" })).toBeInTheDocument();
        expect(did.refresh).not.toHaveBeenCalled();
      });

      it("should read the Estate again, then its transfer, on Try again after its fingerprint couldn't be read", async () => {
        const { EstateCheckError } = await vi.importActual<typeof import("./useOfferedEstate")>("./useOfferedEstate");
        show({ review: null, send: { kind: "failed", reason: "reverted", steps: [{ step: "transfer", state: "failed", fee: 10n ** 14n }] }, txUrl: "https://etherscan.io/tx/0x9" });
        estateHook.fingerprint = async () => {
          throw new EstateCheckError("We couldn't read this Estate's parcels.", true);
        };
        open({ category: "estate" });
        await toAddress();
        // Said on the failed screen in the warning box, the only box there, above the link; reading again may work, so it says
        // to try again. The note about the fee stays a line.
        const unread = await screen.findByText("We couldn't read this Estate's parcels. Try again.");
        expect(unread.closest('[data-tone="warning"]')).not.toBeNull();
        expect(document.querySelectorAll('[data-tone="warning"]')).toHaveLength(1);
        expect(unread.compareDocumentPosition(screen.getByRole("link", { name: /Etherscan/ })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(screen.getByText("On Ethereum the fee is paid even when a step fails.").closest("[data-tone]")).toBeNull();
        // The node answers again.
        let release!: () => void;
        estateHook.fingerprint = () => new Promise((resolve) => (release = () => resolve(FINGERPRINT)));
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        await new Promise((r) => setTimeout(r, 20));
        expect(did.refresh).not.toHaveBeenCalled();
        release();
        await waitFor(() => expect(did.refresh).toHaveBeenCalledOnce());
        expect(lastPurchase()).toMatchObject({ fingerprint: FINGERPRINT });
      });

      it("should say why a failed transfer can't be tried again yet without saying to try again, when its Estate's parcels changed", async () => {
        const { EstateCheckError } = await vi.importActual<typeof import("./useOfferedEstate")>("./useOfferedEstate");
        const changed = "This Estate's parcels changed, so it isn't the one this page shows. Reload the page to see it as it is now.";
        show({ review: null, send: { kind: "failed", reason: "reverted", steps: [{ step: "transfer", state: "failed", fee: 10n ** 14n }] } });
        estateHook.fingerprint = async () => {
          throw new EstateCheckError(changed);
        };
        open({ category: "estate" });
        await toAddress();
        const why = await screen.findByText(changed);
        expect(why.closest('[data-tone="warning"]')).not.toBeNull();
        expect(screen.queryByText(/Try again\./)).toBeNull();
      });

      it("should read the Estate again, then its transfer, on Try again of a lost transfer after its fingerprint couldn't be read", async () => {
        const { EstateCheckError } = await vi.importActual<typeof import("./useOfferedEstate")>("./useOfferedEstate");
        const tryAgain = vi.fn();
        show({ review: null, send: { kind: "unconfirmed" }, tryAgain, lost: true });
        estateHook.fingerprint = async () => {
          throw new EstateCheckError("We couldn't read this Estate's parcels.", true);
        };
        open({ category: "estate" });
        await toAddress();
        // The node answers again.
        let release!: () => void;
        estateHook.fingerprint = () => new Promise((resolve) => (release = () => resolve(FINGERPRINT)));
        fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
        await new Promise((r) => setTimeout(r, 20));
        expect(did.refresh).not.toHaveBeenCalled();
        expect(tryAgain).not.toHaveBeenCalled();
        release();
        await waitFor(() => expect(did.refresh).toHaveBeenCalledOnce(), { timeout: 2000 });
        expect(lastPurchase()).toMatchObject({ fingerprint: FINGERPRINT });
      });

      it("should say why a lost transfer's Try again can't go yet, wait while the Estate is read again, and say it again when that read fails too", async () => {
        const { EstateCheckError } = await vi.importActual<typeof import("./useOfferedEstate")>("./useOfferedEstate");
        const tryAgain = vi.fn();
        show({ review: null, send: { kind: "unconfirmed" }, tryAgain, lost: true });
        estateHook.fingerprint = async () => {
          throw new EstateCheckError("We couldn't read this Estate's parcels.", true);
        };
        open({ category: "estate" });
        await toAddress();
        // Reading again may work: it says to try again, in the warning box.
        const unread = await screen.findByText("We couldn't read this Estate's parcels. Try again.");
        expect(unread.closest('[data-tone="warning"]')).not.toBeNull();
        const button = screen.getByRole("button", { name: "Try again" });
        expect(button).not.toHaveAttribute("aria-busy", "true");
        // Read again, and its parcels changed: reading again won't help, so it doesn't say to try again.
        let fail!: () => void;
        const changed = "This Estate's parcels changed, so it isn't the one this page shows. Reload the page to see it as it is now.";
        estateHook.fingerprint = () => new Promise((_, reject) => (fail = () => reject(new EstateCheckError(changed))));
        fireEvent.click(button);
        await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toHaveAttribute("aria-busy", "true"));
        expect(screen.queryByText(/We couldn't read this Estate's parcels/)).toBeNull();
        fail();
        expect(await screen.findByText(changed)).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Try again" })).not.toHaveAttribute("aria-busy", "true");
        expect(did.refresh).not.toHaveBeenCalled();
        expect(tryAgain).not.toHaveBeenCalled();
      });

      it("should say an Estate with no parcels can't be transferred and offer only Done, on a lost transfer and a failed one", async () => {
        const empty = "This Estate has no parcels, so there is no land to transfer.";
        // Its parcels were read: none. There is nothing to read again.
        Object.assign(estateHook, { ready: false, empty, retry: null });
        const tryAgain = vi.fn();
        show({ review: null, send: { kind: "unconfirmed" }, tryAgain, lost: true, txUrl: "https://etherscan.io/tx/0x9" });
        const dialog = open({ category: "estate" });
        await toAddress();
        const why = await screen.findByText(empty);
        expect(why.closest('[data-tone="warning"]')).not.toBeNull();
        expect(screen.getByTestId("ethereum-send")).toHaveTextContent("Ethereum doesn't have your transfer anymore, so it probably won't go through.");
        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
        expect(screen.getByRole("button", { name: "Done" })).toBeInTheDocument();
        show({ review: null, send: { kind: "failed", reason: "reverted", steps: [{ step: "transfer", state: "failed", fee: 10n ** 14n }] }, txUrl: "https://etherscan.io/tx/0x9" });
        dialog.rerender();
        expect((await screen.findByText(empty)).closest('[data-tone="warning"]')).not.toBeNull();
        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
        expect(screen.getByRole("button", { name: "Done" })).toBeInTheDocument();
        expect(did.refresh).not.toHaveBeenCalled();
        expect(tryAgain).not.toHaveBeenCalled();
      });

      it.each([
        ["refused for too many tries", { kind: "failed", reason: "rejected", cause: "too-many-tries", steps: [{ step: "transfer", state: "waiting" }] }],
        ["refused by a Decentraland contract", { kind: "failed", reason: "rejected", cause: "decentraland-contract", steps: [] }],
      ] as const)("should not say an Estate with no parcels stops a new try when none could go anyway (%s)", async (_, send) => {
        const empty = "This Estate has no parcels, so there is no land to transfer.";
        Object.assign(estateHook, { ready: false, empty, retry: null });
        show({ review: null, send });
        open({ category: "estate" });
        await toAddress();
        expect(await screen.findByRole("dialog", { name: "The transfer didn't go through" })).toBeInTheDocument();
        expect(screen.queryByText(empty)).toBeNull();
        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      });

      it("should keep a lost transfer's Try again, reading the parcels again, when they couldn't be read", async () => {
        let retried = 0;
        Object.assign(estateHook, { ready: false, empty: null, retry: () => void retried++ });
        show({ review: null, send: { kind: "unconfirmed" }, tryAgain: vi.fn(), lost: true });
        open({ category: "estate" });
        await toAddress();
        expect((await screen.findByText("We couldn't read this Estate's parcels. Try again.")).closest('[data-tone="warning"]')).not.toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        expect(retried).toBe(1);
      });

      it("should offer a lost transfer's Try again at once when its Estate was read, and read the transfer on it", async () => {
        const tryAgain = vi.fn();
        show({ review: null, send: { kind: "unconfirmed" }, tryAgain, lost: true });
        open({ category: "estate" });
        await toAddress();
        await waitFor(() => expect(lastPurchase()).toMatchObject({ fingerprint: FINGERPRINT }));
        const button = await screen.findByRole("button", { name: "Try again" });
        expect(button).not.toHaveAttribute("aria-busy", "true");
        did.refresh.mockClear();
        fireEvent.click(button);
        expect(did.refresh).toHaveBeenCalledOnce();
      });

      it("should wait on a failed transfer's Try again while its Estate is read again", async () => {
        const { EstateCheckError } = await vi.importActual<typeof import("./useOfferedEstate")>("./useOfferedEstate");
        show({ review: null, send: { kind: "failed", reason: "reverted", steps: [{ step: "transfer", state: "failed", fee: 10n ** 14n }] } });
        estateHook.fingerprint = async () => {
          throw new EstateCheckError("We couldn't read this Estate's parcels.", true);
        };
        open({ category: "estate" });
        await toAddress();
        const button = await screen.findByRole("button", { name: "Try again" });
        await screen.findByText("We couldn't read this Estate's parcels. Try again.");
        expect(button).not.toHaveAttribute("aria-busy", "true");
        let release!: () => void;
        estateHook.fingerprint = () => new Promise((resolve) => (release = () => resolve(FINGERPRINT)));
        fireEvent.click(button);
        await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toHaveAttribute("aria-busy", "true"));
        release();
        await waitFor(() => expect(did.refresh).toHaveBeenCalledOnce());
      });

      it("should read the transfer again once its fingerprint arrives, after Check again could no longer tie its refusal to another send", async () => {
        const behind = { kind: "failed", reason: "rejected", cause: "another-pending", steps: [{ step: "transfer", state: "waiting" }] } as const;
        show({ review: null, send: behind });
        const first = open({ category: "estate" });
        await toAddress();
        expect(await screen.findByRole("status")).toBeInTheDocument();
        first.unmount();
        // Opened again, the Estate is read only when the test lets it.
        let release!: () => void;
        estateHook.fingerprint = () => new Promise((resolve) => (release = () => resolve(FINGERPRINT)));
        const dialog = open({ category: "estate" });
        await toAddress();
        // The other send settled, and Check again ended before the Estate was read: with no fingerprint the read couldn't
        // tell, so the refusal stays, without that cause.
        show({ review: null, send: { kind: "failed", reason: "rejected", steps: [{ step: "transfer", state: "waiting" }] } });
        dialog.rerender();
        expect(await screen.findByText(/It was stopped before anything was sent/)).toBeInTheDocument();
        expect(did.refresh).not.toHaveBeenCalled();
        release();
        await waitFor(() => expect(did.refresh).toHaveBeenCalledOnce());
        expect(lastPurchase()).toMatchObject({ fingerprint: FINGERPRINT });
      });

      it("should not read over another tab's newer failure once its fingerprint arrives, opened again over a refusal for another send", async () => {
        show({ review: null, send: { kind: "failed", reason: "rejected", cause: "another-pending", steps: [{ step: "transfer", state: "waiting" }] } });
        const first = open({ category: "estate" });
        await toAddress();
        expect(await screen.findByRole("status")).toBeInTheDocument();
        first.unmount();
        let release!: () => void;
        estateHook.fingerprint = () => new Promise((resolve) => (release = () => resolve(FINGERPRINT)));
        const dialog = open({ category: "estate" });
        await toAddress();
        // Another tab tried again and its transfer was turned down: a newer failure, which stays.
        show({ review: null, send: { kind: "failed", reason: "reverted", steps: [{ step: "transfer", state: "failed", fee: 10n ** 14n }] } });
        dialog.rerender();
        release();
        await new Promise((r) => setTimeout(r, 30));
        expect(did.refresh).not.toHaveBeenCalled();
        expect(screen.getByRole("dialog", { name: "The transfer didn't go through" })).toBeInTheDocument();
      });

      it.each([
        ["with a cause of its own", { kind: "failed", reason: "rejected", cause: "moved", steps: [{ step: "transfer", state: "waiting" }] }],
        ["with other steps", { kind: "failed", reason: "rejected", steps: [{ step: "record", state: "confirmed", fee: 10n ** 14n }, { step: "transfer", state: "waiting" }] }],
      ] as const)("should not read over a refusal %s once its fingerprint arrives, opened again over a refusal for another send", async (_, newer) => {
        show({ review: null, send: { kind: "failed", reason: "rejected", cause: "another-pending", steps: [{ step: "transfer", state: "waiting" }] } });
        const first = open({ category: "estate" });
        await toAddress();
        expect(await screen.findByRole("status")).toBeInTheDocument();
        first.unmount();
        let release!: () => void;
        estateHook.fingerprint = () => new Promise((resolve) => (release = () => resolve(FINGERPRINT)));
        const dialog = open({ category: "estate" });
        await toAddress();
        // Read again meanwhile: not the same refusal with its cause gone, so it is newer, and stays.
        show({ review: null, send: newer });
        dialog.rerender();
        release();
        await new Promise((r) => setTimeout(r, 30));
        expect(did.refresh).not.toHaveBeenCalled();
        expect(screen.getByRole("dialog", { name: "The transfer didn't go through" })).toBeInTheDocument();
      });

      it("should show why a later transfer stopped, once a review took the place of the refusal it was opened over", async () => {
        const behind = { kind: "failed", reason: "rejected", cause: "another-pending", steps: [{ step: "transfer", state: "waiting" }] } as const;
        show({ review: null, send: behind, waitsForAnother: { txUrl: null, earlierTransfer: false } });
        const first = open({ category: "estate" });
        await toAddress();
        expect(await screen.findAllByRole("status")).not.toHaveLength(0);
        first.unmount();
        let release!: () => void;
        estateHook.fingerprint = () => new Promise((resolve) => (release = () => resolve(FINGERPRINT)));
        const dialog = open({ category: "estate" });
        await toAddress();
        fireEvent.click(await screen.findByRole("button", { name: "Check again" }));
        // The fingerprint arrives while that read is busy; the read lands on a review.
        show({ review: null, send: behind, waitsForAnother: { txUrl: null, earlierTransfer: false }, funds: "checking", busy: true });
        dialog.rerender();
        release();
        await new Promise((r) => setTimeout(r, 30));
        show({ review: { ...REVIEW, steps: ["transfer"] }, send: null });
        dialog.rerender();
        const reads = did.refresh.mock.calls.length;
        // Transfer, refused with no cause and the same steps: this opening's failure, which stays on screen.
        show({ review: null, send: { kind: "failed", reason: "rejected", steps: [{ step: "transfer", state: "waiting" }] } });
        dialog.rerender();
        await new Promise((r) => setTimeout(r, 30));
        expect(did.refresh).toHaveBeenCalledTimes(reads);
        expect(screen.getByRole("dialog", { name: "The transfer didn't go through" })).toBeInTheDocument();
      });

      it("should not read a transfer that went through over its done screen once its fingerprint arrives", async () => {
        show({ review: null, send: { kind: "failed", reason: "reverted", steps: [{ step: "transfer", state: "failed", fee: 10n ** 14n }] } });
        let release!: () => void;
        estateHook.fingerprint = () => new Promise((resolve) => (release = () => resolve(FINGERPRINT)));
        const dialog = open({ category: "estate" });
        await toAddress();
        expect(await screen.findByRole("dialog", { name: "The transfer didn't go through" })).toBeInTheDocument();
        // Tried again, confirmed, and it went through.
        show({ review: null, send: null, done: { kind: "transferred", steps: [{ step: "transfer", state: "confirmed", fee: 10n ** 14n }] } });
        dialog.rerender();
        release();
        await new Promise((r) => setTimeout(r, 30));
        expect(did.refresh).not.toHaveBeenCalled();
        expect(screen.getByTestId("shop-transfer-done")).toBeInTheDocument();
      });

      it("should not read over a failure of this opening once its fingerprint arrives, after a new fee was confirmed", async () => {
        show({ review: null, send: { kind: "fee-moved", steps: [{ step: "transfer", state: "waiting" }], confirmedMax: 1n, fee: { likely: 2n, max: 3n }, ethBalance: 10n ** 18n } });
        let release!: () => void;
        estateHook.fingerprint = () => new Promise((resolve) => (release = () => resolve(FINGERPRINT)));
        const dialog = open({ category: "estate" });
        await toAddress();
        // The new fee was confirmed before the Estate was read, and the transfer was turned down.
        show({ review: null, send: { kind: "failed", reason: "reverted", steps: [{ step: "transfer", state: "failed", fee: 10n ** 14n }] } });
        dialog.rerender();
        release();
        await new Promise((r) => setTimeout(r, 30));
        expect(did.refresh).not.toHaveBeenCalled();
        expect(screen.getByRole("dialog", { name: "The transfer didn't go through" })).toBeInTheDocument();
      });

      it("should review it again only once its fingerprint is read, when the dialog opens again over a failure that was seen", async () => {
        show({ review: null, send: { kind: "failed", reason: "reverted", steps: [{ step: "transfer", state: "failed", fee: 10n ** 14n }] } });
        const first = open({ category: "estate" });
        await toAddress();
        expect(await screen.findByRole("status")).toBeInTheDocument();
        first.unmount();
        // This time the Estate is read only when the test lets it.
        let release!: () => void;
        estateHook.fingerprint = () => new Promise((resolve) => (release = () => resolve(FINGERPRINT)));
        open({ category: "estate" });
        await toAddress();
        await new Promise((r) => setTimeout(r, 20));
        expect(did.refresh).not.toHaveBeenCalled();
        release();
        await waitFor(() => expect(did.refresh).toHaveBeenCalledOnce());
        expect(lastPurchase()).toMatchObject({ fingerprint: FINGERPRINT });
      });

      it("should say once that the Estate couldn't be read, whichever read failed", async () => {
        const { EstateCheckError } = await vi.importActual<typeof import("./useOfferedEstate")>("./useOfferedEstate");
        estateHook.retry = () => {};
        estateHook.fingerprint = async () => {
          throw new EstateCheckError("We couldn't read this Estate's parcels.", true);
        };
        open({ category: "estate" });
        const review = await toReview();
        await waitFor(() => expect(within(review).getAllByText("We couldn't read this Estate's parcels.")).toHaveLength(1));
        await new Promise((r) => setTimeout(r, 20));
        expect(within(review).getAllByText("We couldn't read this Estate's parcels.")).toHaveLength(1);
      });

      it("should say so, with Try again, when its parcels couldn't be read before its fingerprint", async () => {
        let retried = 0;
        estateHook.ready = false;
        estateHook.retry = () => void retried++;
        open({ category: "estate" });
        const review = await toReview();
        expect(within(review).getByTestId("shop-transfer-estate")).toHaveTextContent("We couldn't read this Estate's parcels.");
        fireEvent.click(within(review).getByRole("button", { name: "Try again" }));
        expect(retried).toBe(1);
      });

      it("should hold it, with why, when the Estate isn't the one its page shows, and read it again on Try again", async () => {
        const { EstateCheckError } = await vi.importActual<typeof import("./useOfferedEstate")>("./useOfferedEstate");
        let reads = 0;
        estateHook.fingerprint = async () => {
          reads++;
          throw new EstateCheckError("This Estate's parcels changed, so it isn't the one this page shows. Reload the page to see it as it is now.");
        };
        open({ category: "estate" });
        const review = await toReview();
        expect(await within(review).findByTestId("shop-transfer-estate")).toHaveTextContent("This Estate's parcels changed, so it isn't the one this page shows.");
        expect(within(review).getByRole("button", { name: "Transfer" })).toBeDisabled();
        expect(lastPurchase()).toMatchObject({ fingerprint: null });
        fireEvent.click(within(review).getByRole("button", { name: "Try again" }));
        await waitFor(() => expect(reads).toBe(2));
      });

      describe("when the dialog opens again over a new fee", () => {
        const FEE_MOVED = { kind: "fee-moved", steps: [{ step: "transfer", state: "waiting" }], confirmedMax: 1n, fee: { likely: 2n, max: 3n }, ethBalance: 10n ** 18n } as const;

        it("should not offer the new fee while its parcels are read again, and review it again once they are", async () => {
          show({ review: null, send: FEE_MOVED });
          let release!: () => void;
          estateHook.fingerprint = () => new Promise((resolve) => (release = () => resolve(FINGERPRINT)));
          open({ category: "estate" });
          const review = await toReview();
          expect(screen.queryByRole("button", { name: "Confirm the new fee" })).toBeNull();
          expect(within(review).getByRole("button", { name: "Transfer" })).toBeDisabled();
          release();
          await waitFor(() => expect(did.refresh).toHaveBeenCalledOnce());
          expect(lastPurchase()).toMatchObject({ fingerprint: FINGERPRINT });
          expect(did.confirmFee).not.toHaveBeenCalled();
        });

        it.each([
          ["isn't the one its page shows", "This Estate's parcels changed, so it isn't the one this page shows. Reload the page to see it as it is now.", true],
          ["couldn't be read", "We couldn't read this Estate's parcels.", false],
        ])("should say why, and hold the new fee, when the Estate %s", async (_, why, mismatch) => {
          const { EstateCheckError } = await vi.importActual<typeof import("./useOfferedEstate")>("./useOfferedEstate");
          show({ review: null, send: FEE_MOVED });
          let reads = 0;
          estateHook.fingerprint = async () => {
            reads++;
            if (mismatch) throw new EstateCheckError(why);
            return undefined;
          };
          open({ category: "estate" });
          const review = await toReview();
          expect(await within(review).findByTestId("shop-transfer-estate")).toHaveTextContent(why);
          expect(screen.queryByRole("button", { name: "Confirm the new fee" })).toBeNull();
          expect(within(review).getByRole("button", { name: "Transfer" })).toBeDisabled();
          fireEvent.click(within(review).getByRole("button", { name: "Try again" }));
          await waitFor(() => expect(reads).toBe(2));
          expect(did.confirmFee).not.toHaveBeenCalled();
          expect(did.refresh).not.toHaveBeenCalled();
        });

        it("should say that it waits for another send, with its link, once it is read again behind one", async () => {
          show({ review: null, send: FEE_MOVED });
          let release!: () => void;
          estateHook.fingerprint = () => new Promise((resolve) => (release = () => resolve(FINGERPRINT)));
          const dialog = open({ category: "estate" });
          await toReview();
          release();
          await waitFor(() => expect(did.refresh).toHaveBeenCalledOnce());
          // Read again behind another token's transfer: the store keeps the held fee as its send.
          show({ review: null, send: FEE_MOVED, funds: { mana: { needed: 0n, balance: null }, eth: null }, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xb", earlierTransfer: false } });
          dialog.rerender();
          expect(await screen.findByRole("dialog", { name: "Another transaction is on its way" })).toBeInTheDocument();
          expect(screen.getByRole("link", { name: "View on Etherscan" })).toHaveAttribute("href", "https://etherscan.io/tx/0xb");
          expect(screen.queryByTestId("shop-transfer-confirm")).toBeNull();
        });

        it("should offer one Try again, which reads the parcels again, when they couldn't be read", async () => {
          show({ review: null, send: FEE_MOVED, funds: { mana: { needed: 0n, balance: null }, eth: null } });
          let reads = 0;
          estateHook.fingerprint = async () => {
            reads++;
            return undefined;
          };
          open({ category: "estate" });
          const review = await toReview();
          expect(await within(review).findByTestId("shop-transfer-estate")).toHaveTextContent("We couldn't read this Estate's parcels.");
          expect(within(review).getAllByRole("button", { name: "Try again" })).toHaveLength(1);
          fireEvent.click(within(review).getByRole("button", { name: "Try again" }));
          await waitFor(() => expect(reads).toBe(2));
          expect(did.refresh).not.toHaveBeenCalled();
        });

        it("should show a new fee of this opening as it is", async () => {
          show();
          const dialog = open({ category: "estate" });
          const review = await toReview();
          await waitFor(() => expect(lastPurchase()).toMatchObject({ fingerprint: FINGERPRINT }));
          fireEvent.click(within(review).getByRole("button", { name: "Transfer" }));
          show({ review: null, send: FEE_MOVED });
          dialog.rerender();
          fireEvent.click(await screen.findByRole("button", { name: "Confirm the new fee" }));
          expect(did.confirmFee).toHaveBeenCalledOnce();
        });
      });
    });

    it("should go back to the address it was given", async () => {
      open();
      const review = await toReview();
      fireEvent.click(within(review).getByRole("button", { name: "Back" }));
      expect(((await screen.findByPlaceholderText("0x...")) as HTMLInputElement).value).toBe(TO);
    });
  });

  describe("when it waits for another", () => {
    it("should say that an earlier transfer of the token may still go through, and look again", async () => {
      show({ review: null, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xa", earlierTransfer: true } });
      open();
      await toAddress();
      expect(await screen.findByRole("dialog", { name: "An earlier transfer of pepin.dcl.eth may still go through" })).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "View on Etherscan" })).toHaveAttribute("href", "https://etherscan.io/tx/0xa");
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      expect(did.refresh).toHaveBeenCalled();
    });

    it("should say that another transaction is on its way, with no link when no hash is known, and never the earlier transfer's words", async () => {
      show({ review: null, waitsForAnother: { txUrl: null, earlierTransfer: false } });
      open();
      await toAddress();
      expect(await screen.findByRole("dialog", { name: "Another transaction is on its way" })).toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent("You can send this one once it ends. Nothing was sent for this one.");
      expect(screen.queryByText(/earlier transfer/)).toBeNull();
      expect(screen.queryByRole("link")).toBeNull();
    });

    it("should say so too when the send itself was refused for it, with nothing of this try gone", async () => {
      show({ review: null, waitsForAnother: { txUrl: null, earlierTransfer: true }, send: { kind: "failed", reason: "rejected", steps: [{ step: "record", state: "waiting" }, { step: "transfer", state: "waiting" }] } });
      open();
      await toAddress();
      expect(await screen.findByRole("dialog", { name: "An earlier transfer of pepin.dcl.eth may still go through" })).toBeInTheDocument();
    });

    it.each([
      ["a NAME", "ens", [{ step: "record", state: "waiting" }, { step: "transfer", state: "waiting" }]],
      ["an Estate", "estate", [{ step: "transfer", state: "waiting" }]],
    ] as const)("should say so, with its link and Check again, when %s's new fee of this opening is read again behind another send", async (_, category, steps) => {
      const feeMoved = { kind: "fee-moved", steps, confirmedMax: 1n, fee: { likely: 2n, max: 3n }, ethBalance: 0n } as const;
      const fingerprint = `0x${"f0".repeat(32)}` as const;
      if (category === "estate") {
        const before = { ...estateHook };
        Object.assign(estateHook, { ready: true, empty: null, retry: null, fingerprint: async () => fingerprint });
        onTestFinished(() => void Object.assign(estateHook, before));
      }
      const dialog = open({ category });
      const review = await toReview();
      if (category === "estate") await waitFor(() => expect(lastPurchase()).toMatchObject({ fingerprint }));
      fireEvent.click(within(review).getByRole("button", { name: "Transfer" }));
      show({ review: null, send: feeMoved });
      dialog.rerender();
      expect(await screen.findByRole("button", { name: "Confirm the new fee" })).toBeInTheDocument();
      // An order of ETH ends and reads it again, behind another token's transfer: the store keeps the new fee as its send.
      show({ review: null, send: feeMoved, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xc", earlierTransfer: false } });
      dialog.rerender();
      expect(await screen.findByRole("dialog", { name: "Another transaction is on its way" })).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "View on Etherscan" })).toHaveAttribute("href", "https://etherscan.io/tx/0xc");
      expect(screen.queryByRole("button", { name: "Confirm the new fee" })).toBeNull();
      did.refresh.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      expect(did.refresh).toHaveBeenCalledOnce();
    });

    it("should keep a card purchase of ETH open for the new fee over that notice", async () => {
      const feeMoved = { kind: "fee-moved", steps: [{ step: "transfer", state: "waiting" }], confirmedMax: 1n, fee: { likely: 2n, max: 3n }, ethBalance: 0n } as const;
      const dialog = open({ category: "parcel" });
      fireEvent.click(within(await toReview()).getByRole("button", { name: "Transfer" }));
      show({ review: null, send: feeMoved });
      dialog.rerender();
      fireEvent.click(await screen.findByRole("button", { name: "Buy ETH" }));
      expect(await screen.findByRole("dialog", { name: "Buy ETH" })).toBeInTheDocument();
      // Another tab's send is read while the order is open: the order's screen stays until it is closed.
      show({ review: null, send: feeMoved, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xc", earlierTransfer: false } });
      dialog.rerender();
      expect(screen.getByRole("dialog", { name: "Buy ETH" })).toBeInTheDocument();
      expect(screen.queryByRole("dialog", { name: "Another transaction is on its way" })).toBeNull();
    });

    it.each([
      ["with the ETH it needs", 10n ** 18n, FUNDS],
      // The read behind it couldn't tell the balance, which was short before: it isn't said to be unread.
      ["with the ETH short and its balance unread", 0n, { mana: { needed: 0n, balance: null }, eth: null }],
    ] as const)("should keep the new fee's screen, say that another transaction goes first with its link, and read again, once a NAME's record went before its fee rose behind another send, %s", async (_, ethBalance, funds) => {
      show({
        review: null,
        funds,
        send: { kind: "fee-moved", steps: [{ step: "record", state: "confirmed", fee: 10n ** 14n }, { step: "transfer", state: "waiting" }], confirmedMax: 1n, fee: { likely: 2n, max: 3n }, ethBalance },
        waitsForAnother: { txUrl: "https://etherscan.io/tx/0xd", earlierTransfer: false },
        txUrl: "https://etherscan.io/tx/0x4ec0",
      });
      open();
      await toAddress();
      const wait = await screen.findByText("Another transaction from your account is on its way, so the rest can't be sent yet. Check again once it ends.");
      expect(wait).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "View on Etherscan" })).toHaveAttribute("href", "https://etherscan.io/tx/0xd");
      expect(screen.queryByText(/couldn't read your balance/)).toBeNull();
      expect(screen.queryByRole("button", { name: "Confirm the new fee" })).toBeNull();
      expect(screen.queryByRole("dialog", { name: "Another transaction is on its way" })).toBeNull();
      expect(screen.queryByText(/Nothing was sent for this one/)).toBeNull();
      did.refresh.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      expect(did.refresh).toHaveBeenCalledOnce();
    });

    it("should keep saying that another transaction goes first, with its link, while Check again reads over a new fee", async () => {
      const feeMoved = { kind: "fee-moved", steps: [{ step: "record", state: "confirmed", fee: 10n ** 14n }, { step: "transfer", state: "waiting" }], confirmedMax: 1n, fee: { likely: 2n, max: 3n }, ethBalance: 10n ** 18n } as const;
      const waitText = "Another transaction from your account is on its way, so the rest can't be sent yet. Check again once it ends.";
      show({ review: null, funds: FUNDS, send: feeMoved, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xd", earlierTransfer: false } });
      const dialog = open();
      await toAddress();
      expect(await screen.findByText(waitText)).toBeInTheDocument();
      // Check again: the store keeps the wait while it reads.
      show({ review: null, funds: "checking", send: feeMoved, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xd", earlierTransfer: false }, busy: true });
      dialog.rerender();
      expect(screen.getByText(waitText)).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "View on Etherscan" })).toHaveAttribute("href", "https://etherscan.io/tx/0xd");
      expect(screen.getByRole("button", { name: "Check again" })).toHaveAttribute("aria-busy", "true");
      expect(screen.queryByRole("button", { name: "Confirm the new fee" })).toBeNull();
      // The other send ended: the new fee can be confirmed.
      show({ review: null, funds: FUNDS, send: feeMoved, waitsForAnother: null, busy: false });
      dialog.rerender();
      expect(await screen.findByRole("button", { name: "Confirm the new fee" })).toBeInTheDocument();
      expect(screen.queryByText(waitText)).toBeNull();
    });

    it("should not say that nothing was sent once this try's record went: what that leaves is said instead, with no new try while it waits", async () => {
      show({
        review: null,
        waitsForAnother: { txUrl: null, earlierTransfer: false },
        send: { kind: "failed", reason: "rejected", steps: [{ step: "record", state: "confirmed", fee: 10n ** 14n }, { step: "transfer", state: "waiting" }] },
        stillHeld: true,
        stillGiven: true,
      });
      open();
      await toAddress();
      const [status, wait] = await screen.findAllByRole("status");
      expect(status).toHaveTextContent(/The NAME is still yours, but the other account already decides where it points\.$/);
      expect(status).not.toHaveTextContent(/Nothing was sent|Trying again/);
      // Why there is no new try: another transaction goes first.
      expect(wait).toHaveTextContent("Another transaction from your account is on its way, so a new try can't be sent yet. Check again once it ends.");
      // No new try while it waits: it is read again instead.
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      expect(did.refresh).toHaveBeenCalled();
    });

    it.each([
      ["known", "https://etherscan.io/tx/0xe"],
      ["unknown", null],
    ] as const)("should say that another transaction goes first once a NAME's rest was refused for it, linking it only when its hash is %s", async (_, other) => {
      show({
        review: null,
        send: { kind: "failed", reason: "rejected", cause: "another-pending", steps: [{ step: "record", state: "confirmed", fee: 10n ** 14n }, { step: "transfer", state: "waiting" }] },
        waitsForAnother: { txUrl: other, earlierTransfer: false },
        stillHeld: true,
        stillGiven: true,
        halfway: true,
        // This try's record, which went: never the link of a screen saying that another transaction goes first.
        txUrl: "https://etherscan.io/tx/0x4ec0",
      });
      open();
      await toAddress();
      expect(await screen.findByRole("status")).toHaveTextContent(
        "Another transaction from your account is on its way, so the transfer wasn't sent. The NAME is still yours, but the other account already decides where it points.",
      );
      if (other) expect(screen.getByRole("link", { name: /View on Etherscan/ })).toHaveAttribute("href", other);
      else expect(screen.queryByRole("link")).toBeNull();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      expect(did.refresh).toHaveBeenCalled();
    });

    it("should keep the link and a busy Check again while Check again reads over a NAME's rest refused for another send", async () => {
      const refused = { kind: "failed", reason: "rejected", cause: "another-pending", steps: [{ step: "record", state: "confirmed", fee: 10n ** 14n }, { step: "transfer", state: "waiting" }] } as const;
      const halfway = { stillHeld: true, stillGiven: true, halfway: true, stillOut: ["0xa1…b2"], txUrl: "https://etherscan.io/tx/0x4ec0" } as const;
      show({ review: null, send: refused, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xe", earlierTransfer: false }, ...halfway });
      const dialog = open();
      await toAddress();
      expect(await screen.findByRole("link", { name: /View on Etherscan/ })).toHaveAttribute("href", "https://etherscan.io/tx/0xe");
      const [lead] = screen.getAllByRole("status");
      const before = lead!.textContent;
      expect(before).toMatch(/The NAME is still yours/);
      expect(before).toMatch(/What you sent before to 0xa1…b2 can still go through/);
      // Check again: the store keeps the wait and what the try left while it reads.
      show({ review: null, send: refused, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xe", earlierTransfer: false }, busy: true, ...halfway });
      dialog.rerender();
      expect(screen.getByRole("link", { name: /View on Etherscan/ })).toHaveAttribute("href", "https://etherscan.io/tx/0xe");
      expect(screen.getByRole("button", { name: "Check again" })).toHaveAttribute("aria-busy", "true");
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      // The lead says the same until the read answers.
      expect(screen.getAllByRole("status")[0]).toHaveTextContent(before!);
      expect(screen.queryByText(/We couldn't check who has the NAME/)).toBeNull();
      // The same send still goes first.
      show({ review: null, send: refused, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xe", earlierTransfer: false }, busy: false, ...halfway });
      dialog.rerender();
      expect(screen.getByRole("button", { name: "Check again" })).not.toHaveAttribute("aria-busy", "true");
      expect(screen.getByRole("link", { name: /View on Etherscan/ })).toHaveAttribute("href", "https://etherscan.io/tx/0xe");
      // A read that can't tell any more: it only stopped, and a new try is offered. The link is this try's own, its record.
      show({ review: null, send: { kind: "failed", reason: "rejected", steps: refused.steps }, waitsForAnother: null, busy: false, ...halfway });
      dialog.rerender();
      expect(await screen.findByRole("button", { name: "Try again" })).toBeInTheDocument();
      expect(screen.getByRole("link", { name: /View on Etherscan/ })).toHaveAttribute("href", "https://etherscan.io/tx/0x4ec0");
      expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
    });

    it("should say that an earlier transfer to someone else may still go through, not that it is on its way, when a failed transfer waits for one", async () => {
      const reverted = { kind: "failed", reason: "reverted", steps: [{ step: "transfer", state: "failed", fee: 10n ** 14n }] } as const;
      show({ review: null, send: reverted, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xe", earlierTransfer: true }, txUrl: "https://etherscan.io/tx/0x4ec0" });
      open({ category: "parcel" });
      await toAddress();
      expect(
        await screen.findByText("An earlier transfer to someone else may still go through, so a new try can't be sent until that's settled. If something you sent before that transfer didn't go through, try it again from the page where you sent it."),
      ).toBeInTheDocument();
      expect(screen.queryByText(/on its way, so a new try/)).toBeNull();
      expect(screen.getByRole("link", { name: /View on Etherscan/ })).toHaveAttribute("href", "https://etherscan.io/tx/0xe");
      expect(screen.getByRole("button", { name: "Check again" })).toBeInTheDocument();
    });

    it("should link the other send, and keep it with a busy Check again while Check again reads, once Try again over a reverted transfer meets it", async () => {
      const reverted = { kind: "failed", reason: "reverted", steps: [{ step: "record", state: "confirmed", fee: 10n ** 14n }, { step: "transfer", state: "failed", fee: 10n ** 14n }] } as const;
      // The transfer that reverted: this screen's own link once nothing goes first.
      const own = { stillHeld: true, stillGiven: true, txUrl: "https://etherscan.io/tx/0x4ec0" } as const;
      show({ review: null, send: reverted, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xe", earlierTransfer: false }, ...own });
      const dialog = open();
      await toAddress();
      expect(await screen.findByRole("link", { name: /View on Etherscan/ })).toHaveAttribute("href", "https://etherscan.io/tx/0xe");
      expect(screen.getByText("Another transaction from your account is on its way, so a new try can't be sent yet. Check again once it ends.")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      const lead = screen.getAllByRole("status")[0]!.textContent;
      expect(lead).toMatch(/The NAME is still yours/);
      // Check again: the store keeps the wait and what the try left while it reads.
      show({ review: null, send: reverted, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xe", earlierTransfer: false }, busy: true, ...own });
      dialog.rerender();
      expect(screen.getAllByRole("status")[0]).toHaveTextContent(lead!);
      expect(screen.getByRole("link", { name: /View on Etherscan/ })).toHaveAttribute("href", "https://etherscan.io/tx/0xe");
      expect(screen.getByText(/Another transaction from your account is on its way/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Check again" })).toHaveAttribute("aria-busy", "true");
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      // The other send ended: a new try is offered, and the link is the reverted transfer's again.
      show({ review: null, send: reverted, waitsForAnother: null, busy: false, ...own });
      dialog.rerender();
      expect(await screen.findByRole("button", { name: "Try again" })).toBeInTheDocument();
      expect(screen.getByRole("link", { name: /View on Etherscan/ })).toHaveAttribute("href", "https://etherscan.io/tx/0x4ec0");
      expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
      expect(screen.queryByText(/Another transaction from your account is on its way/)).toBeNull();
    });

    it("should keep saying where its earlier transfer took it when the dialog is closed and opened again while it reads", async () => {
      const dropped = { kind: "failed", reason: "dropped", steps: [{ step: "transfer", state: "waiting" }] } as const;
      const lead = `Your earlier transfer already took it to ${OTHER}, so this one didn't go through.`;
      show({ review: null, send: dropped, wentTo: OTHER, txUrl: "https://etherscan.io/tx/0x4ec0" });
      const first = open({ category: "parcel" });
      await toAddress();
      expect(await screen.findByText(lead)).toBeInTheDocument();
      first.unmount();
      // Opened again: the store reads it again, and keeps where the token went until that read answers.
      show({ review: null, send: dropped, wentTo: OTHER, txUrl: "https://etherscan.io/tx/0x4ec0", funds: "checking", busy: true });
      open({ category: "parcel" });
      await toAddress();
      expect(await screen.findByText(lead)).toBeInTheDocument();
      expect(screen.queryByText(/took its place/)).toBeNull();
      expect(screen.getByRole("link", { name: "View on Etherscan" })).toHaveAttribute("href", "https://etherscan.io/tx/0x4ec0");
      // The token is gone: no new try, busy or not.
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    });

    it("should keep the other send, its link and a busy Check again when the dialog is closed and opened again while it reads", async () => {
      const refused = { kind: "failed", reason: "rejected", cause: "another-pending", steps: [{ step: "transfer", state: "waiting" }] } as const;
      const wait = { txUrl: "https://etherscan.io/tx/0xe", earlierTransfer: false } as const;
      show({ review: null, send: refused, waitsForAnother: wait });
      const first = open({ category: "parcel" });
      await toAddress();
      const [lead] = await screen.findAllByRole("status");
      const said = lead!.textContent;
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      expect(did.refresh).toHaveBeenCalled();
      first.unmount();
      // Opened again before that read answers: the store keeps the wait while it reads.
      show({ review: null, send: refused, waitsForAnother: wait, funds: "checking", busy: true });
      open({ category: "parcel" });
      await toAddress();
      const [again] = await screen.findAllByRole("status");
      expect(again).toHaveTextContent(said!);
      expect(screen.getByRole("link", { name: "View on Etherscan" })).toHaveAttribute("href", wait.txUrl);
      expect(screen.getByRole("button", { name: "Check again" })).toHaveAttribute("aria-busy", "true");
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    });

    it("should name the recipient a read finds still out, though as many were out before", async () => {
      const failed = { kind: "failed", reason: "rejected", steps: [{ step: "transfer", state: "waiting" }] } as const;
      show({ review: null, send: failed, stillOut: ["0xa1…b2"] });
      const dialog = open({ category: "parcel" });
      await toAddress();
      expect(await screen.findByText(/0xa1…b2/)).toBeInTheDocument();
      // Check again: the store keeps it while it reads.
      show({ review: null, send: failed, stillOut: ["0xa1…b2"], funds: "checking", busy: true });
      dialog.rerender();
      expect(screen.getByText(/0xa1…b2/)).toBeInTheDocument();
      // The read answers with another one, one as before.
      show({ review: null, send: failed, stillOut: ["0xc3…d4"], busy: false });
      dialog.rerender();
      expect(await screen.findByText(/0xc3…d4/)).toBeInTheDocument();
      expect(screen.queryByText(/0xa1…b2/)).toBeNull();
    });

    it("should keep its notice, with a busy Check again, while Check again reads over a new fee before anything went", async () => {
      const feeMoved = { kind: "fee-moved", steps: [{ step: "transfer", state: "waiting" }], confirmedMax: 1n, fee: { likely: 2n, max: 3n }, ethBalance: 10n ** 18n } as const;
      const wait = { txUrl: "https://etherscan.io/tx/0xd", earlierTransfer: true } as const;
      show({ review: null, funds: FUNDS, send: feeMoved, waitsForAnother: wait });
      const dialog = open({ category: "parcel" });
      await toAddress();
      expect(await screen.findByTestId("ethereum-notice")).toHaveAttribute("data-reason", "earlier-transfer");
      // Check again: the store keeps the wait while it reads, and the notice stays, in its own words.
      show({ review: null, funds: "checking", send: feeMoved, waitsForAnother: wait, busy: true });
      dialog.rerender();
      expect(screen.getByTestId("ethereum-notice")).toHaveAttribute("data-reason", "earlier-transfer");
      expect(screen.getByRole("button", { name: "Check again" })).toHaveAttribute("aria-busy", "true");
      expect(screen.queryByRole("button", { name: "Confirm the new fee" })).toBeNull();
    });
  });

  describe("once it went", () => {
    it("should say why a refused one wasn't sent", async () => {
      show({ review: null, send: { kind: "failed", reason: "rejected", cause: "decentraland-contract", steps: [] } });
      open();
      await toAddress();
      expect(await screen.findByRole("status")).toHaveTextContent("That address is one of Decentraland's contracts and what you send to it can be lost, so nothing was sent. Nothing was charged.");
    });

    it("should offer a new try on a failed one that can go again, which reads it again", async () => {
      show({ review: null, send: { kind: "failed", reason: "reverted", steps: [{ step: "transfer", state: "failed", fee: 10n ** 14n }] }, stillHeld: true, stillGiven: true });
      open();
      await toAddress();
      fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
      expect(did.refresh).toHaveBeenCalled();
    });

    it("should say that a NAME was left halfway when neither of its reads answered", async () => {
      show({ review: null, send: { kind: "failed", reason: "reverted", steps: [{ step: "transfer", state: "failed", fee: 10n ** 14n }] }, halfway: true });
      open();
      await toAddress();
      expect(await screen.findByRole("status")).toHaveTextContent("We couldn't check who has the NAME or who controls it now.");
    });

    it.each([
      ["one of Decentraland's contracts", { send: { kind: "failed", reason: "rejected", cause: "decentraland-contract", steps: [] } }],
      ["too many lost tries", { send: { kind: "failed", reason: "rejected", cause: "too-many-tries", steps: [] } }],
      ["the token gone", { send: { kind: "failed", reason: "rejected", cause: "moved", steps: [] } }],
      ["an address that can't take it", { send: { kind: "failed", reason: "rejected", cause: "cannot-receive", steps: [] } }],
      ["an Estate with no parcels", { send: { kind: "failed", reason: "rejected", cause: "estate-empty", steps: [] } }],
      ["an Estate that isn't the one its page shows", { send: { kind: "failed", reason: "rejected", cause: "estate-changed", steps: [] } }],
      ["a NAME no longer the account's", { send: { kind: "failed", reason: "reverted", steps: [{ step: "transfer", state: "failed" }] }, stillHeld: false }],
      ["the token taken by an earlier transfer", { send: { kind: "failed", reason: "rejected", steps: [] }, wentTo: OTHER }],
    ])("should offer no new try when it was refused for %s", async (_, over) => {
      show({ review: null, ...(over as Partial<EthereumPurchaseView>) });
      open();
      await toAddress();
      expect(await screen.findByRole("button", { name: "Done" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    });

    it("should stay open, and hold the page, while a step is on its way", async () => {
      show({ review: null, send: { kind: "sending", steps: [{ step: "record", state: "sent" }, { step: "transfer", state: "waiting" }] }, mustStayOpen: true });
      const { onClose } = open();
      await toAddress();
      await screen.findByRole("dialog", { name: /in progress/i });
      for (const close of screen.queryAllByRole("button", { name: /close/i })) fireEvent.click(close);
      expect(onClose).not.toHaveBeenCalled();
      const leaving = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(leaving);
      expect(leaving.defaultPrevented).toBe(true);
    });

    it("should keep the send screen while a step must stay open, even with every step waiting and the token now listed", async () => {
      const kept = { kind: "transfer", chainId: TEST_CHAIN, contractAddress: BOOK.registrar.contract.toLowerCase(), tokenId: "67", to: OTHER, item: { name: "pepin.dcl.eth", kind: "NAME" } } as const;
      const records = memoryRecords();
      // Nothing of this try went, and the dialog still has to stay open (the store is about to say more).
      show({ review: null, send: { kind: "failed", reason: "rejected", steps: [{ step: "record", state: "waiting" }, { step: "transfer", state: "waiting" }] }, mustStayOpen: true });
      open({
        records,
        onSale: true,
        before: (account) => records.write(account, [{ purchase: purchaseKey(kept, TEST_CHAIN), step: "buy", attempt: "a", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: Date.now() }]),
      });
      expect(await screen.findByRole("dialog", { name: "The transfer didn't go through" })).toBeInTheDocument();
      expect(screen.queryByTestId("shop-transfer-blocked")).toBeNull();
    });

    it("should say where it went, with its transaction", async () => {
      show({ review: null, done: { kind: "transferred", steps: [] }, txUrl: "https://etherscan.io/tx/0xb" });
      open();
      await toAddress();
      const done = await screen.findByTestId("shop-transfer-done");
      expect(done).toHaveTextContent(/pepin\.dcl\.eth is on its way to 0xc3c3…c3c3/i);
      expect(within(done).getByRole("link", { name: /View transaction/ })).toHaveAttribute("href", "https://etherscan.io/tx/0xb");
    });

    describe("when another account signs in with the dialog open", () => {
      const other = fakeWallet({ key: `0x${"22".repeat(32)}`, chainId: 1 });
      const elsewhere = `0x${"e6".repeat(20)}`;
      const keptOf = (to: string) => ({ kind: "transfer", chainId: TEST_CHAIN, contractAddress: BOOK.registrar.contract.toLowerCase(), tokenId: "66", to, item: { name: "pepin.dcl.eth", kind: "NAME" } }) as const;
      const sentTo = (to: string, hash: string) => ({ purchase: purchaseKey(keptOf(to), TEST_CHAIN), step: "buy" as const, attempt: hash.slice(2, 6), hash: hash as `0x${string}`, nonce: 4, maxFee: "1", sentAt: Date.now() });

      it("should start over at the address, with nothing of the first one's recipient, before anything was sent", async () => {
        const dialog = open();
        await toAddress();
        expect(await screen.findByTestId("shop-transfer-confirm")).toHaveTextContent(/0xc3c3/i);
        dialog.switchTo(other);
        expect(((await screen.findByPlaceholderText("0x...", {}, { timeout: 2000 })) as HTMLInputElement).value).toBe("");
        expect(screen.queryByTestId("shop-transfer-confirm")).toBeNull();
        expect(screen.queryByText(/0xc3c3/i)).toBeNull();
      });

      it("should resume the other account's own transfer, not the first one's", async () => {
        const records = memoryRecords();
        const dialog = open({ records });
        await toAddress();
        await waitFor(() => expect(lastPurchase()).toMatchObject({ to: TO }));
        records.write(other.address, [sentTo(elsewhere, `0x${"bb".repeat(32)}`)]);
        dialog.switchTo(other);
        await waitFor(() => expect(lastPurchase()).toMatchObject({ to: elsewhere }), { timeout: 2000 });
        expect(screen.queryByText(/0xc3c3/i)).toBeNull();
      });

      it("should keep the first account's transfer on its way to itself: not shown to the other, back once it is", async () => {
        const records = memoryRecords();
        const sending = { review: null, send: { kind: "sending", steps: [{ step: "transfer", state: "sent" }] }, txUrl: "https://etherscan.io/tx/0xab", mustStayOpen: true } as const;
        show(sending);
        const dialog = open({ records, before: (account) => records.write(account, [sentTo(TO, `0x${"ab".repeat(32)}`)]) });
        expect(await screen.findByRole("dialog", { name: "Transfer in progress" })).toBeInTheDocument();
        // The other account has nothing of this NAME: its screen is its own address step.
        show({ review: null, funds: "checking" });
        dialog.switchTo(other);
        expect(((await screen.findByPlaceholderText("0x...", {}, { timeout: 2000 })) as HTMLInputElement).value).toBe("");
        expect(screen.queryByRole("dialog", { name: "Transfer in progress" })).toBeNull();
        // Back to the first account: its transfer is still on its way.
        show(sending);
        dialog.switchTo(dialog.wallet);
        expect(await screen.findByRole("dialog", { name: "Transfer in progress" }, { timeout: 2000 })).toBeInTheDocument();
        expect(lastPurchase()).toMatchObject({ to: TO });
      });
    });

    it("should keep what was sent on screen when the switch goes off while it goes", async () => {
      show({ review: null, send: { kind: "sending", steps: [{ step: "transfer", state: "sent" }] }, txUrl: "https://etherscan.io/tx/0xb", mustStayOpen: true });
      const dialog = open();
      await toAddress();
      expect(await screen.findByRole("dialog", { name: "Transfer in progress" })).toBeInTheDocument();
      // The hook keeps a purchase sent while it was mounted (`staysOnceSent`); the dialog asks it to.
      expect(hook.options).toEqual({ staysOnceSent: true });
      // The switch goes off: the page asks for a wallet now, and what was sent is still what the dialog shows.
      hook.capable = false;
      dialog.rerender();
      expect(await screen.findByRole("dialog", { name: "Transfer in progress" })).toBeInTheDocument();
      expect(screen.getAllByRole("link").some((link) => link.getAttribute("href") === "https://etherscan.io/tx/0xb")).toBe(true);
    });

    it("should let no ETH order read it again once it is done", async () => {
      show({ review: null, send: null, done: { kind: "transferred", steps: [] } });
      open();
      await toAddress();
      expect(await screen.findByTestId("shop-transfer-done")).toBeInTheDocument();
      expect(funding.free).toBe(false);
    });

    it("should mark its token gone once it goes through with the dialog open, and not again when the dialog opens on it", async () => {
      marked.gone = 0;
      const first = open();
      await toReview();
      show({ review: null, send: null, done: { kind: "transferred", steps: [] } });
      first.rerender();
      expect(await screen.findByTestId("shop-transfer-done")).toBeInTheDocument();
      await waitFor(() => expect(marked.gone).toBe(1));
      first.unmount();
      did.refresh.mockClear();
      // The token came back since; the dialog opens on what the store last read, and reads it again.
      open();
      await toAddress();
      expect(await screen.findByTestId("shop-transfer-done")).toBeInTheDocument();
      await waitFor(() => expect(did.refresh).toHaveBeenCalled(), { timeout: 2000 });
      expect(marked.gone).toBe(1);
    });

    it("should leave the cached lists alone when it opens on a finished transfer, until reading it again says the token went", async () => {
      marked.gone = 0;
      show({ review: null, send: null, done: { kind: "transferred", steps: [] } });
      const dialog = open({ category: "parcel" });
      const account = dialog.wallet.address;
      // The parcel came back since, and what was read of the account's tokens before still has it: its own page's record,
      // My items, and My items › LAND, which isn't to be read again until it is stale.
      const parcel = parcelResult({ owner: account });
      const row = { ...parcel, nft: { ...parcel.nft, contractAddress: dialog.contract, tokenId: dialog.tokenId } };
      const asset: MyAsset = { id: "p", contractAddress: dialog.contract, tokenId: dialog.tokenId, itemId: "", name: "Thing", category: "parcel", image: "", network: "ETHEREUM", chainId: 1, isOnSale: false, openRentalId: null };
      const ownedKey = ["owned-token", dialog.contract, dialog.tokenId, account];
      const itemsKey = ["my-assets", account, "land"];
      const landKey = myLandKey(account, "owned");
      dialog.client.setQueryData(ownedKey, asset);
      dialog.client.setQueryData(itemsKey, { items: [asset], total: 1 });
      dialog.client.setQueryData(landKey, { results: [row], total: 1 }, { updatedAt: 1 });
      const lands = () => dialog.client.getQueryData<{ results: unknown[] }>(landKey)!.results;
      await toAddress();
      expect(await screen.findByTestId("shop-transfer-done")).toBeInTheDocument();
      await waitFor(() => expect(did.refresh).toHaveBeenCalled());
      expect(marked.gone).toBe(0);
      expect(dialog.client.getQueryData(ownedKey)).toEqual(asset);
      expect(dialog.client.getQueryData<{ items: MyAsset[] }>(itemsKey)!.items).toEqual([asset]);
      expect([lands(), dialog.client.getQueryState(landKey)!.dataUpdatedAt]).toEqual([[row], 1]);
      // Read again, it went: now the caches say so.
      show({ review: null, send: null, done: { kind: "transferred", steps: [] } });
      dialog.rerender();
      await waitFor(() => expect(marked.gone).toBe(1));
      expect(dialog.client.getQueryData(ownedKey)).toBeNull();
      expect(lands()).toEqual([]);
    });

    it("should read the cached lists again, and not drop the token from them, when a reload finds an unverified finished transfer", async () => {
      marked.gone = 0;
      const dialog = open({ category: "parcel" });
      const account = dialog.wallet.address;
      // The parcel came back since, and what was read of the account's tokens has it.
      const parcel = parcelResult({ owner: account });
      const row = { ...parcel, nft: { ...parcel.nft, contractAddress: dialog.contract, tokenId: dialog.tokenId } };
      const asset: MyAsset = { id: "p", contractAddress: dialog.contract, tokenId: dialog.tokenId, itemId: "", name: "Thing", category: "parcel", image: "", network: "ETHEREUM", chainId: 1, isOnSale: false, openRentalId: null };
      const ownedKey = ["owned-token", dialog.contract, dialog.tokenId, account];
      const itemsKey = ["my-assets", account, "land"];
      const landKey = myLandKey(account, "owned");
      dialog.client.setQueryData(ownedKey, asset);
      dialog.client.setQueryData(itemsKey, { items: [asset], total: 1 });
      dialog.client.setQueryData(landKey, { results: [row], total: 1 });
      await toReview();
      // After the reload, the account's records say that the transfer went through, while who holds the parcel now couldn't
      // be read: the store restores it, unverified, once the dialog is open.
      show({ review: null, send: null, done: { kind: "transferred", steps: [], unverified: true } });
      dialog.rerender();
      expect(await screen.findByTestId("shop-transfer-done")).toBeInTheDocument();
      await waitFor(() => expect(dialog.client.getQueryState(landKey)!.isInvalidated).toBe(true));
      expect(marked.gone).toBe(0);
      expect(dialog.client.getQueryData(ownedKey)).toEqual(asset);
      expect(dialog.client.getQueryData<{ items: MyAsset[] }>(itemsKey)!.items).toEqual([asset]);
      expect(dialog.client.getQueryData<{ results: unknown[] }>(landKey)!.results).toEqual([row]);
      expect([ownedKey, itemsKey].map((key) => dialog.client.getQueryState(key)!.isInvalidated)).toEqual([true, true]);
    });

    it.each([
      ["went out and isn't confirmed", { send: { kind: "unconfirmed" }, lost: false }, true],
      ["is going", { send: { kind: "sending", steps: [{ step: "transfer", state: "confirming" }] } }, true],
      ["went through, by its records alone", { send: null, done: { kind: "transferred", steps: [], unverified: true } }, true],
      ["failed", { send: { kind: "failed", reason: "reverted", steps: [{ step: "transfer", state: "failed" }] } }, false],
    ] as const)("should have the token's pages ask who has it when its transfer %s: %#", async (_what, how, asks) => {
      resetConfirmedForTests();
      sessionStorage.clear();
      const dialog = open();
      await toReview();
      expect(sessionStorage.getItem("dcl-shop-sent:v1")).toBeNull();
      show({ review: null, ...how } as never);
      dialog.rerender();
      await act(async () => {});
      const kept = JSON.parse(sessionStorage.getItem("dcl-shop-sent:v1") ?? "[]") as object[];
      expect(kept).toEqual(asks ? [expect.objectContaining({ tokenId: dialog.tokenId, chainId: 1, account: dialog.wallet.address.toLowerCase() })] : []);
    });

    it("should read a transfer shown as done again when the dialog opens: the token may have come back since", async () => {
      show({ review: null, send: null, done: { kind: "transferred", steps: [] }, funds: "checking" });
      open();
      await toAddress();
      await waitFor(() => expect(did.refresh).toHaveBeenCalled());
    });

    it("should review it again when the dialog opens again over a failure that was seen", async () => {
      const failed = { kind: "failed", reason: "reverted", steps: [{ step: "transfer", state: "failed" }] } as const;
      show({ review: null, send: failed });
      const first = open();
      await toAddress();
      expect(await screen.findByRole("status")).toBeInTheDocument();
      expect(did.refresh).not.toHaveBeenCalled();
      first.unmount();
      open();
      await toAddress();
      await waitFor(() => expect(did.refresh).toHaveBeenCalled());
    });
  });
});
