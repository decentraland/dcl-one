// @vitest-environment jsdom
import "../test-setup";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hook = vi.hoisted(() => ({ capable: true, card: "off" as "on" | "off", view: {} as Record<string, unknown>, seen: [] as unknown[], options: [] as unknown[] }));
const readEstateAsShown = vi.hoisted(() => vi.fn());
vi.mock("@shop/land/estate", async (original) => ({ ...(await original<object>()), readEstateAsShown }));
vi.mock("../market/ethereum/capability", () => ({ useEthereumByEmail: () => hook.capable, holdWallet: () => {}, ethereumWalletNow: () => null }));
vi.mock("../market/ethereum/useEthereumPurchase", () => ({
  useEthereumPurchase: (purchase: unknown, _env: unknown, options: unknown) => {
    hook.seen.push(purchase);
    hook.options.push(options);
    return hook.view;
  },
}));
vi.mock("../mana/useBuyManaByCard", () => ({ useBuyManaByCard: () => hook.card }));

import type { EthereumPurchaseEnv, EthereumPurchaseView } from "../market/ethereum/useEthereumPurchase";
import { memoryRecords } from "../market/ethereum/testing";
import type { EthereumPurchase } from "../market/ethereum/venue";
import { purchaseKey } from "../market/ethereum/venue";
import { estateResult, NET, parcelResult, rentalListing, sampleTiles, TENANT } from "./fixtures";
import { shortAddress } from "@shop/model/address";
import { mediumDateText } from "./format";
import RentPage from "./RentPage";
import { stubClient, type Answer } from "./testkit";
import { ShopHarness } from "./testkit-react";

const MANA = 10n ** 18n;
const tiles = async () => ({ tiles: sampleTiles(), lastModified: null });
const nfts = (results: unknown[]): Answer => ({ status: 200, body: { data: results, total: results.length } });
const FUNDS = { mana: { needed: 30n * MANA, balance: 100n * MANA }, eth: { likelyFee: 1n, maxFee: 2n, balance: 10n ** 18n } };
const REVIEW = { spender: "the Rentals contract", price: 30n * MANA, approve: 30n * MANA, fee: { likely: 10n ** 15n, max: 3n * 10n ** 15n }, steps: ["approve", "rent"], allowanceLeft: null, rent: { operator: TENANT, days: 30, contract: false, onPolygon: false } };
const acts = () => ({ refresh: vi.fn(async () => false), confirm: vi.fn(async () => true), confirmFee: vi.fn(async () => true) });
let did: ReturnType<typeof acts>;
const show = (over: Partial<EthereumPurchaseView> = {}) => {
  hook.view = { funds: FUNDS, review: REVIEW, usd: {}, send: null, done: null, tryAgain: null, lost: false, dismiss: null, waitsForAnother: null, historyBlocked: false, wentTo: null, stillOut: [], stillHeld: null, stillGiven: null, sentHere: true, txUrl: null, mustStayOpen: false, busy: false, ...did, ...over };
};
const lastPurchase = () => hook.seen.filter(Boolean).at(-1) as EthereumPurchase | undefined;
const SENDING_KEPT = { kind: "sending", steps: [{ step: "rent", state: "sent" }] } as const;

function open(result = parcelResult({ rental: rentalListing() }), env?: EthereumPurchaseEnv) {
  const client = stubClient({ "GET /shop-api/v1/nfts": nfts([result]) });
  // A new element each time, so a rerender reads the view again.
  const page = () => (
    <ShopHarness session="web2" account={TENANT} path={`/shop/token/${result.nft.contractAddress}/${result.nft.tokenId}/rent`} route="/shop/token/:contractAddress/:tokenId/rent">
      <RentPage client={client} loadTiles={tiles} ethereumEnv={env} />
    </ShopHarness>
  );
  const view = render(page());
  return { rerender: () => view.rerender(page()) };
}
async function enabledButton(name: string) {
  await waitFor(() => expect(screen.getByRole("button", { name })).toBeEnabled());
  return screen.getByRole("button", { name });
}
/** Picks 30 days on the rent dialog and goes on to its Review, the account as the operator. */
async function rent() {
  fireEvent.click(await screen.findByRole("radio", { name: /^30 days · / }));
  fireEvent.click(await enabledButton("Continue"));
}
/** From Review, through Confirm with the total typed again: sends the approval and the rental. */
async function confirm(total = "30") {
  fireEvent.click(await enabledButton("Continue"));
  fireEvent.change(await screen.findByLabelText(`Enter ${total} to confirm`), { target: { value: total } });
  fireEvent.click(await enabledButton("Continue"));
}
/** Review's Change: the operator's dialog, where `choose` names another address before its Continue. */
async function changeOperator(choose: (dialog: HTMLElement) => void) {
  fireEvent.click(await screen.findByRole("button", { name: "Change" }));
  const operator = await screen.findByRole("dialog", { name: /Choose the operator/ });
  choose(operator);
  fireEvent.click(within(operator).getByRole("button", { name: "Continue" }));
}
/** The periods step, before anything is chosen or sent. */
const periods = () => screen.findByRole("radio", { name: /^30 days · / });
const operatorsSeen = () => hook.seen.filter(Boolean).map((purchase) => (purchase as { operator?: string }).operator);

describe("an email account's rent on Ethereum", () => {
  beforeEach(() => {
    hook.capable = true;
    hook.card = "off";
    hook.seen = [];
    hook.options = [];
    did = acts();
    show();
    readEstateAsShown.mockReset();
  });
  afterEach(cleanup);

  it("should ask for no wallet, and rent the period from the account's own address once its total is typed again", async () => {
    open();
    await periods();
    expect(screen.queryByText(/web3 wallet/)).toBeNull();
    await rent();
    expect(lastPurchase()).toMatchObject({ kind: "rent", index: 1, days: 30, operator: TENANT.toLowerCase(), item: { kind: "LAND" } });
    const details = await screen.findByTestId("rent-details");
    expect(details).toHaveTextContent(`OperatorYou · ${shortAddress(TENANT)} Change`);
    expect(details).toHaveTextContent("Network feeAbout 0.001 ETH (up to 0.003 ETH)");
    // It pays the fee in ETH from its own address: its ETH shows beside its MANA.
    expect(screen.getByRole("dialog", { name: "Rent LAND" })).toHaveTextContent("MANA balance: 100 MANA on Ethereum · ETH balance: 1");
    // The balances cover it: no screen of their own.
    expect(screen.queryByRole("dialog", { name: "Rent on Ethereum" })).toBeNull();
    fireEvent.click(await enabledButton("Continue"));
    expect(screen.getByText("Type the total to confirm. We’ll approve the MANA and pay the rent.")).toBeInTheDocument();
    fireEvent.change(await screen.findByLabelText("Enter 30 to confirm"), { target: { value: "29" } });
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    expect(did.confirm).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Enter 30 to confirm"), { target: { value: "30" } });
    fireEvent.click(await enabledButton("Continue"));
    expect(did.confirm).toHaveBeenCalledOnce();
  });

  it("should not say it approves the MANA when the allowance covers the rent already", async () => {
    show({ review: { ...REVIEW, steps: ["rent"] } as EthereumPurchaseView["review"] });
    open();
    await rent();
    fireEvent.click(await enabledButton("Continue"));
    expect(await screen.findByText("Type the total to confirm. We’ll pay the rent.")).toBeInTheDocument();
  });

  it("should not say what it sends while the review is still being read", async () => {
    open();
    await rent();
    fireEvent.click(await enabledButton("Continue"));
    await screen.findByText("Type the total to confirm. We’ll approve the MANA and pay the rent.");
    show({ review: null });
    // Typing draws the step again, with the review being read.
    fireEvent.change(screen.getByLabelText("Enter 30 to confirm"), { target: { value: "30" } });
    expect(await screen.findByText("Type the total to confirm the price of your rental.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
  });

  it("should take the total as it is shown, with its thousands comma, and no other comma", async () => {
    show({ review: { ...REVIEW, price: 12345n * 10n ** 17n } as EthereumPurchaseView["review"] });
    open();
    await rent();
    fireEvent.click(await enabledButton("Continue"));
    const field = await screen.findByLabelText("Enter 1,234.5 to confirm");
    for (const other of ["12,34.5", "1,2345", "1.234,5"]) {
      fireEvent.change(field, { target: { value: other } });
      expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    }
    for (const same of ["1234.5", "1,234.5"]) {
      fireEvent.change(field, { target: { value: same } });
      expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
    }
  });

  it("should go back from Review to the periods, with nothing sent", async () => {
    open();
    await rent();
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Back" }));
    expect(await periods()).toBeInTheDocument();
    expect(screen.queryByTestId("rent-details")).toBeNull();
    expect(did.confirm).not.toHaveBeenCalled();
  });

  it("should show the MANA approval while it goes, then the rental on its way, in the dialog's steps", async () => {
    const page = open();
    await rent();
    await confirm();
    show({ review: null, send: { kind: "sending", steps: [{ step: "approve", state: "sent" }, { step: "rent", state: "waiting" }] }, mustStayOpen: true });
    page.rerender();
    expect(await screen.findByText("Your MANA approval is still confirming. Your rental is sent as soon as it does.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();
    show({ review: null, send: { kind: "sending", steps: [{ step: "approve", state: "confirmed" }, { step: "rent", state: "sent" }] }, mustStayOpen: true });
    page.rerender();
    expect(await screen.findByText("Your rental was sent. Waiting for the network to confirm it…")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rent" })).toBeDisabled();
  });

  it("should say on the review that ETH is short of the fee, with Buy ETH, and go no further", async () => {
    hook.card = "on";
    show({ funds: { ...FUNDS, eth: { likelyFee: 10n ** 15n, maxFee: 3n * 10n ** 15n, balance: 0n } } });
    open();
    await rent();
    const short = await screen.findByTestId("shop-rent-eth-short");
    expect(short).toHaveTextContent("You need more ETH on Ethereum to pay the network fee. It can cost up to 0.003 ETH, and you have 0 ETH.");
    // One box to act on: what an operator is waits.
    expect(screen.queryByText(/^The operator is who can build/)).toBeNull();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    fireEvent.click(within(short).getByRole("button", { name: "Buy ETH" }));
    expect(await screen.findByRole("dialog", { name: "Buy ETH" })).toBeInTheDocument();
  });

  it("should show the balances on their own screen when the MANA is short", async () => {
    show({ funds: { ...FUNDS, mana: { needed: 30n * MANA, balance: MANA } } });
    open();
    await rent();
    expect(await screen.findByRole("dialog", { name: "Rent on Ethereum" })).toBeInTheDocument();
    expect(screen.queryByTestId("rent-details")).toBeNull();
  });

  it("should rent an Estate with the parcels the page shows, read again with its fingerprint", async () => {
    const FINGERPRINT = `0x${"f0".repeat(32)}`;
    readEstateAsShown.mockResolvedValue({ fingerprint: FINGERPRINT, asShown: true });
    const result = estateResult({ rental: rentalListing({ contractAddress: NET.estate, category: "estate", tokenId: "4213" }) });
    open(result);
    await rent();
    await waitFor(() => expect(lastPurchase()).toMatchObject({ kind: "rent", fingerprint: FINGERPRINT, parcels: 3, item: { kind: "Estate" } }));
    expect(readEstateAsShown).toHaveBeenCalledWith(expect.anything(), NET.estate, "4213", expect.arrayContaining([{ x: 10, y: 10 }]), expect.anything());
  });

  it("should say so, and rent nothing, when the Estate isn't the one the page shows", async () => {
    readEstateAsShown.mockResolvedValue({ fingerprint: `0x${"f0".repeat(32)}`, asShown: false });
    open(estateResult({ rental: rentalListing({ contractAddress: NET.estate, category: "estate", tokenId: "4213" }) }));
    await rent();
    const notice = await screen.findByRole("dialog", { name: "Can't rent this here" });
    expect(notice).toHaveTextContent("This Estate's parcels changed, so it isn't the one this page shows. Reload the page to see it as it is now. Nothing was sent.");
    expect(hook.seen.filter(Boolean)).toEqual([]);
  });

  it("should say in a rent's words when the Estate's parcels couldn't be read", async () => {
    readEstateAsShown.mockRejectedValue(new Error("no node"));
    open(estateResult({ rental: rentalListing({ contractAddress: NET.estate, category: "estate", tokenId: "4213" }) }));
    await rent();
    const notice = await screen.findByRole("dialog", { name: "Can't rent this here" });
    expect(notice).toHaveTextContent("We couldn't read this Estate's parcels to confirm what you are renting. Nothing was sent.");
  });

  it.each([
    ["another token", { tokenId: "999" }],
    ["the same token id on the Estate registry", { contractAddress: NET.estate }],
    ["the same LAND on another chain", { chainId: 11155111 }],
  ])("should rent nothing when the listing is for another LAND than the page's (%s), and say so", async (_, over) => {
    open(parcelResult({ rental: rentalListing(over) }));
    await rent();
    expect(await screen.findByRole("alert")).toHaveTextContent("This listing is for another LAND. Reload the page to see it as it is now. Nothing was sent.");
    expect(screen.queryByTestId("rent-details")).toBeNull();
    expect(hook.seen.filter(Boolean)).toEqual([]);
  });

  it("should keep what was sent on screen if paying by email goes off while it goes", async () => {
    const page = open();
    await rent();
    expect(hook.options.at(-1)).toEqual({ staysOnceSent: true });
    await confirm();
    show({ review: null, send: SENDING_KEPT, mustStayOpen: true });
    hook.capable = false;
    page.rerender();
    expect(await screen.findByText("Your rental was sent. Waiting for the network to confirm it…")).toBeInTheDocument();
    show({ review: null, done: { kind: "rented", steps: [] }, txUrl: "https://etherscan.io/tx/0xb" });
    page.rerender();
    expect(await screen.findByRole("dialog", { name: "LAND rented!" })).toBeInTheDocument();
  });

  it("should offer an email account no way to rent when it can't send on Ethereum: its route doesn't let it in", async () => {
    hook.capable = false;
    open();
    expect(await screen.findByRole("heading", { name: /^Rent / })).toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: /^30 days · / })).toBeNull();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });

  describe("when the fee moved before its approval went", () => {
    const FEE_MOVED = { kind: "fee-moved", steps: [{ step: "approve", state: "waiting" }, { step: "rent", state: "waiting" }], confirmedMax: 1n, fee: { likely: 2n, max: 3n }, ethBalance: 0n } as const;

    it("should say it waits for another transaction, with its link and Check again, once it is read again behind one", async () => {
      show({ review: null, send: FEE_MOVED, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xc", earlierTransfer: false } });
      const page = open();
      await rent();
      const notice = await screen.findByRole("dialog", { name: "Another transaction is on its way" });
      expect(notice).toHaveTextContent("You can rent this once it ends. Nothing was sent for this one.");
      expect(within(notice).getByRole("link", { name: "View on Etherscan" })).toHaveAttribute("href", "https://etherscan.io/tx/0xc");
      expect(screen.queryByRole("button", { name: "Confirm the new fee" })).toBeNull();
      fireEvent.click(within(notice).getByRole("button", { name: "Check again" }));
      expect(did.refresh).toHaveBeenCalled();
      // While that read is under way the store keeps the wait: the notice stays, its Check again busy.
      show({ review: null, funds: "checking", send: FEE_MOVED, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xc", earlierTransfer: false }, busy: true });
      page.rerender();
      const reading = screen.getByRole("dialog", { name: "Another transaction is on its way" });
      expect(within(reading).getByRole("button", { name: "Check again" })).toHaveAttribute("aria-busy", "true");
      expect(screen.queryByRole("button", { name: "Confirm the new fee" })).toBeNull();
    });

    it("should keep a card purchase of ETH open for the new fee over that notice", async () => {
      hook.card = "on";
      show({ review: null, send: FEE_MOVED });
      const page = open();
      await rent();
      fireEvent.click(await screen.findByRole("button", { name: "Buy ETH" }));
      expect(await screen.findByRole("dialog", { name: "Buy ETH" })).toBeInTheDocument();
      show({ review: null, send: FEE_MOVED, waitsForAnother: { txUrl: null, earlierTransfer: false } });
      page.rerender();
      expect(screen.getByRole("dialog", { name: "Buy ETH" })).toBeInTheDocument();
      expect(screen.queryByRole("dialog", { name: "Another transaction is on its way" })).toBeNull();
    });
  });

  it("should wait for another transaction of the account's, in a rent's words", async () => {
    show({ review: null, waitsForAnother: { txUrl: null, earlierTransfer: false } });
    open();
    await rent();
    expect(await screen.findByRole("dialog", { name: "Another transaction is on its way" })).toHaveTextContent("You can rent this once it ends. Nothing was sent for this one.");
  });

  it("should not say that nothing was sent once this try's approve went: the send screen says what went", async () => {
    show({
      review: null,
      waitsForAnother: { txUrl: null, earlierTransfer: false },
      send: { kind: "failed", reason: "rejected", steps: [{ step: "approve", state: "confirmed", fee: 10n ** 14n }, { step: "rent", state: "waiting" }] },
    });
    open();
    await rent();
    expect(await screen.findByRole("dialog", { name: "The rental didn't go through" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Another transaction is on its way" })).toBeNull();
    expect(screen.queryByText(/Nothing was sent/)).toBeNull();
  });

  it("should say that another transaction goes first over a failure whose turned-down step was kept, link it and look again", async () => {
    show({
      review: null,
      waitsForAnother: { txUrl: "https://etherscan.io/tx/0xc", earlierTransfer: false },
      txUrl: "https://etherscan.io/tx/0xf",
      send: { kind: "failed", reason: "reverted", steps: [{ step: "approve", state: "confirmed", fee: 10n ** 14n }, { step: "rent", state: "failed", fee: 10n ** 14n }] },
    });
    open();
    await rent();
    expect(await screen.findByText("Another transaction from your account is on its way, so a new try can't be sent yet. Check again once it ends.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /etherscan/i })).toHaveAttribute("href", "https://etherscan.io/tx/0xc");
    did.refresh.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(did.refresh).toHaveBeenCalledOnce();
  });

  it("should say that another transaction goes first over a new fee after the authorization went, with no fee to confirm", async () => {
    show({ review: null, waitsForAnother: { txUrl: "https://etherscan.io/tx/0xc", earlierTransfer: false }, txUrl: "https://etherscan.io/tx/0xf", send: { kind: "fee-moved", steps: [{ step: "approve", state: "confirmed", fee: 10n ** 14n }, { step: "rent", state: "waiting" }], confirmedMax: 2n, fee: { likely: 1n, max: 3n }, ethBalance: 10n ** 18n } });
    open();
    await rent();
    expect(await screen.findByText(/^Another transaction from your account is on its way, so .+ can't be sent yet\. Check again once it ends\.$/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /etherscan/i })).toHaveAttribute("href", "https://etherscan.io/tx/0xc");
    expect(screen.queryByRole("button", { name: "Confirm the new fee" })).toBeNull();
    did.refresh.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(did.refresh).toHaveBeenCalledOnce();
  });

  it("should say how a rent that went out stands", async () => {
    show({ review: null, send: { kind: "failed", reason: "reverted", steps: [{ step: "approve", state: "confirmed", fee: 1n }, { step: "rent", state: "failed", fee: 1n }] } });
    open();
    await rent();
    expect(await screen.findByRole("dialog", { name: "The rental didn't go through" })).toBeInTheDocument();
  });

  it("should show the LAND rented, with its transaction, once the rent went through", async () => {
    show({ review: null, done: { kind: "rented", steps: [] }, txUrl: "https://etherscan.io/tx/0xb" });
    open();
    // The store's view is this one whatever is asked: the dialog leaves before its Review.
    await rent();
    const rented = await screen.findByRole("dialog", { name: "LAND rented!" });
    expect(rented).toHaveTextContent(`Parcel 12,-4 is yours to build on until ${mediumDateText(Date.now() + 30 * 86_400_000)}.`);
    expect(within(rented).getByRole("link", { name: "Go to My LAND" })).toBeInTheDocument();
    expect(within(rented).getByRole("link", { name: "View transaction" })).toHaveAttribute("href", "https://etherscan.io/tx/0xb");
  });

  it("should tell the LAND's page of a rent that went through, and of none that didn't", async () => {
    const kept = () => JSON.parse(sessionStorage.getItem("dcl-shop-rented:v1") ?? "null");
    show({ review: null, send: SENDING_KEPT, mustStayOpen: true });
    const { rerender } = open();
    await rent();
    for (const send of [SENDING_KEPT, { kind: "unconfirmed" }, { kind: "failed", reason: "reverted", steps: [{ step: "rent", state: "failed", fee: 1n }] }] as const) {
      show({ review: null, send } as never);
      rerender();
      expect(kept()).toBeNull();
    }
    show({ review: null, done: { kind: "rented", steps: [] }, txUrl: null });
    rerender();
    await screen.findByRole("dialog", { name: "LAND rented!" });
    expect(kept()).toEqual([expect.objectContaining({ account: TENANT.toLowerCase(), contractAddress: NET.land.toLowerCase(), tokenId: rentalListing().tokenId, chainId: 1, listing: "rental-1", days: 30 })]);
  });

  it("should not open on a rent the account put away, nor on one that ended", async () => {
    const records = memoryRecords();
    const rental = rentalListing();
    const sent = { kind: "rent", rental, index: 1, days: 30, item: { name: "", kind: "" } } as const;
    const record = { purchase: purchaseKey(sent, 1), step: "buy", attempt: "a", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: Date.now() } as const;
    records.write(TENANT, [{ ...record, dismissed: true }, { ...record, attempt: "b", hash: `0x${"cd".repeat(32)}`, outcome: "success", block: "9", settledAt: Date.now() }]);
    open(parcelResult({ rental }), { chainId: 1, records } as unknown as EthereumPurchaseEnv);
    expect(await periods()).toBeInTheDocument();
    expect(hook.seen.filter(Boolean)).toEqual([]);
    expect(screen.queryByRole("dialog", { name: "Rental in progress" })).toBeNull();
  });

  it("should open on a rent this browser sent and hasn't seen end, after a reload", async () => {
    const records = memoryRecords();
    const rental = rentalListing();
    const sent = { kind: "rent", rental, index: 1, days: 30, item: { name: "", kind: "" } } as const;
    records.write(TENANT, [{ purchase: purchaseKey(sent, 1), step: "buy", attempt: "a", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: Date.now() }]);
    show({ review: null, send: { kind: "sending", steps: [{ step: "rent", state: "sent" }] }, mustStayOpen: true });
    open(parcelResult({ rental }), { chainId: 1, records } as unknown as EthereumPurchaseEnv);
    await waitFor(() => expect(lastPurchase()).toMatchObject({ kind: "kept", key: purchaseKey(sent, 1), item: { name: "Parcel 12,-4", kind: "LAND" } }));
    const dialog = await screen.findByRole("dialog", { name: "Rental in progress" });
    // Nothing new was chosen: it is the rental the page opened on.
    expect(dialog).not.toHaveTextContent("sent earlier");
  });

  it("should say the LAND is rented until the days of the rent that went through, not the period chosen since", async () => {
    const records = memoryRecords();
    const rental = rentalListing();
    const sent = { kind: "rent", rental, index: 0, days: 7, item: { name: "", kind: "" } } as const;
    // A 7-day rent the dialog followed went through, while 30 days were chosen on the page.
    records.write(TENANT, [{ purchase: purchaseKey(sent, 1), step: "buy", attempt: "a", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: Date.now(), days: "7", outcome: "success", block: "9", settledAt: Date.now() }]);
    show({ review: null, done: { kind: "rented", steps: [{ step: "rent", state: "confirmed" }] }, txUrl: "https://etherscan.io/tx/0xb" });
    open(parcelResult({ rental }), { chainId: 1, records } as unknown as EthereumPurchaseEnv);
    await rent();
    expect(await screen.findByRole("dialog", { name: "LAND rented!" })).toHaveTextContent(`until ${mediumDateText(Date.now() + 7 * 86_400_000)}.`);
  });

  describe("a rent sent earlier that the dialog goes on following", () => {
    const SENDING = { kind: "sending", steps: [{ step: "rent", state: "sent" }] } as const;
    const EARLIER = "This is the rental you sent earlier. What you chose now wasn't sent.";

    it("should say it is the rental sent earlier, and that what was chosen now wasn't sent", async () => {
      show({ review: null, send: SENDING, mustStayOpen: true });
      open();
      await rent();
      expect(await screen.findByRole("dialog", { name: "Rental in progress" })).toHaveTextContent(EARLIER);
    });

    it("should say of one Ethereum lost that trying again rents what was chosen now, and offer no Dismiss beside it", async () => {
      const tryAgain = vi.fn();
      show({ review: null, send: { kind: "unconfirmed" }, tryAgain, dismiss: vi.fn(async () => {}) });
      open();
      await rent();
      const dialog = await screen.findByRole("dialog");
      expect(dialog).toHaveTextContent("This is the rental you sent earlier. To rent what you chose now, try again.");
      expect(within(dialog).queryByRole("button", { name: "Dismiss" })).toBeNull();
      fireEvent.click(within(dialog).getByRole("button", { name: "Try again" }));
      expect(tryAgain).toHaveBeenCalledOnce();
    });

    it("should say it wasn't sent while Ethereum may still have it, beside Check again", async () => {
      show({ review: null, send: { kind: "unconfirmed" }, tryAgain: null });
      open();
      await rent();
      const dialog = await screen.findByRole("dialog");
      expect(dialog).toHaveTextContent(EARLIER);
      fireEvent.click(within(dialog).getByRole("button", { name: "Check again" }));
      expect(did.refresh).toHaveBeenCalled();
    });

    it("should say it of a rent another tab sent, found when this dialog confirmed its own", async () => {
      const page = open();
      await rent();
      await confirm();
      show({ review: null, send: SENDING, sentHere: false });
      page.rerender();
      expect(await screen.findByRole("dialog", { name: "Rental in progress" })).toHaveTextContent(EARLIER);
      expect(screen.queryByText(/for 30 days/)).toBeNull();
    });

    it("should not say it of the rental this dialog sent", async () => {
      const page = open();
      await rent();
      await confirm();
      show({ review: null, send: SENDING, mustStayOpen: true });
      page.rerender();
      expect(await screen.findByText("Your rental was sent. Waiting for the network to confirm it…")).toBeInTheDocument();
      expect(screen.queryByText(/sent earlier/)).toBeNull();
    });
  });

  describe("when another account signs in with the dialog open", () => {
    const OTHER = "0x0000000000000000000000000000000000000a0a";
    const result = parcelResult({ rental: rentalListing() });
    const client = () => stubClient({ "GET /shop-api/v1/nfts": nfts([result]) });
    const page = (account: string | null, c: ReturnType<typeof stubClient>, env?: EthereumPurchaseEnv) => (
      <ShopHarness session={account ? "web2" : "signedOut"} account={account ?? undefined} path={`/shop/token/${result.nft.contractAddress}/${result.nft.tokenId}/rent`} route="/shop/token/:contractAddress/:tokenId/rent">
        <RentPage client={c} loadTiles={tiles} ethereumEnv={env} />
      </ShopHarness>
    );

    it("should close it, so the operator the first one chose never goes in the other's name", async () => {
      const c = client();
      const view = render(page(TENANT, c));
      await rent();
      expect(await screen.findByTestId("rent-details")).toBeInTheDocument();
      const asked = hook.seen.length;
      view.rerender(page(OTHER, c));
      await waitFor(() => expect(screen.queryByTestId("rent-details")).toBeNull());
      // Not even once with the other account: the first one's rent never reaches its store.
      expect(hook.seen).toHaveLength(asked);
      // Nor again when the first one comes back: it chose nothing more.
      view.rerender(page(TENANT, c));
      expect(await periods()).toBeInTheDocument();
      expect(screen.queryByTestId("rent-details")).toBeNull();
      view.rerender(page(OTHER, c));
      // A new rent names the account signed in now as the operator.
      await rent();
      expect(await screen.findByTestId("rent-details")).toHaveTextContent(`OperatorYou · ${shortAddress(OTHER)}`);
      expect(lastPurchase()).toMatchObject({ kind: "rent", operator: OTHER });
    });

    it("should leave open the rent an account chose while the page reads its LAND again", async () => {
      const c = client();
      const env = { chainId: 1, records: memoryRecords() } as unknown as EthereumPurchaseEnv;
      const view = render(page(TENANT, c, env));
      await rent();
      expect(await screen.findByTestId("rent-details")).toBeInTheDocument();
      view.rerender(page(TENANT, c, { ...env } as EthereumPurchaseEnv));
      expect(screen.getByTestId("rent-details")).toBeInTheDocument();
    });

    it("should not open again what an account chose before it signed out, once it signs back in", async () => {
      const c = client();
      const view = render(page(TENANT, c));
      await rent();
      expect(await screen.findByTestId("rent-details")).toBeInTheDocument();
      view.rerender(page(null, c));
      await waitFor(() => expect(screen.queryByTestId("rent-details")).toBeNull());
      view.rerender(page(TENANT, c));
      expect(await periods()).toBeInTheDocument();
      expect(screen.queryByTestId("rent-details")).toBeNull();
    });

    it("should open again on a rent the account has on its way once it signs back in, as on a reload", async () => {
      const records = memoryRecords();
      const sent = { kind: "rent", rental: result.rental!, index: 1, days: 30, item: { name: "", kind: "" } } as const;
      records.write(TENANT, [{ purchase: purchaseKey(sent, 1), step: "buy", attempt: "a", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: Date.now(), days: "30" }]);
      show({ review: null, send: SENDING_KEPT, mustStayOpen: true });
      const c = client();
      const env = { chainId: 1, records } as unknown as EthereumPurchaseEnv;
      const view = render(page(TENANT, c, env));
      expect(await screen.findByRole("dialog", { name: "Rental in progress" })).toBeInTheDocument();
      view.rerender(page(null, c, env));
      // Signed out, it sees the periods it would sign in from, not the account's rent.
      expect(await periods()).toBeInTheDocument();
      expect(screen.queryByRole("dialog", { name: "Rental in progress" })).toBeNull();
      view.rerender(page(TENANT, c, env));
      expect(await screen.findByRole("dialog", { name: "Rental in progress" })).toBeInTheDocument();
    });

    it("should show a rent done only to the account that rented, and open the other's rent on its way", async () => {
      const records = memoryRecords();
      const sent = { kind: "rent", rental: result.rental!, index: 1, days: 30, item: { name: "", kind: "" } } as const;
      records.write(OTHER, [{ purchase: purchaseKey(sent, 1), step: "buy", attempt: "a", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: Date.now(), days: "30" }]);
      show({ review: null, done: { kind: "rented", steps: [] }, txUrl: "https://etherscan.io/tx/0xfirst" });
      const c = client();
      const env = { chainId: 1, records } as unknown as EthereumPurchaseEnv;
      const view = render(page(TENANT, c, env));
      await rent();
      expect(await screen.findByRole("dialog", { name: "LAND rented!" })).toBeInTheDocument();
      show({ review: null, send: SENDING_KEPT, mustStayOpen: true });
      view.rerender(page(OTHER, c, env));
      expect(await screen.findByRole("dialog", { name: "Rental in progress" })).toBeInTheDocument();
      expect(lastPurchase()).toMatchObject({ kind: "kept", key: purchaseKey(sent, 1) });
      expect(screen.queryByRole("dialog", { name: "LAND rented!" })).toBeNull();
    });

    it("should leave the other account's rent open when the first one's Dismiss ends after the switch", async () => {
      const records = memoryRecords();
      const lost = { kind: "rent", rental: result.rental!, index: 1, days: 30, item: { name: "", kind: "" } } as const;
      const record = { purchase: purchaseKey(lost, 1), step: "buy", attempt: "a", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: Date.now(), days: "30" } as const;
      records.write(TENANT, [record]);
      records.write(OTHER, [{ ...record, attempt: "b", hash: `0x${"cd".repeat(32)}` }]);
      // The Dismiss waits for another tab, which holds the account's lock, until `release`.
      let release!: () => void;
      const dismiss = vi.fn(() => new Promise<void>((resolve) => (release = resolve)));
      show({ review: null, send: { kind: "unconfirmed" }, dismiss, tryAgain: null, txUrl: "https://etherscan.io/tx/0xb" });
      const c = client();
      const env = { chainId: 1, records } as unknown as EthereumPurchaseEnv;
      const view = render(page(TENANT, c, env));
      fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Dismiss" }));
      expect(dismiss).toHaveBeenCalledOnce();
      show({ review: null, send: SENDING_KEPT, mustStayOpen: true });
      view.rerender(page(OTHER, c, env));
      expect(await screen.findByRole("dialog", { name: "Rental in progress" })).toBeInTheDocument();
      await act(async () => release());
      expect(screen.getByRole("dialog", { name: "Rental in progress" })).toBeInTheDocument();
    });

    it("should leave open a new rent the same account started when its earlier Dismiss ends late", async () => {
      const records = memoryRecords();
      const lost = { kind: "rent", rental: result.rental!, index: 1, days: 30, item: { name: "", kind: "" } } as const;
      records.write(TENANT, [{ purchase: purchaseKey(lost, 1), step: "buy", attempt: "a", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: Date.now(), days: "30" }]);
      let release!: () => void;
      const dismiss = vi.fn(() => new Promise<void>((resolve) => (release = resolve)));
      show({ review: null, send: { kind: "unconfirmed" }, dismiss, tryAgain: null, txUrl: "https://etherscan.io/tx/0xb" });
      const env = { chainId: 1, records } as unknown as EthereumPurchaseEnv;
      render(page(TENANT, client(), env));
      const lostDialog = await screen.findByRole("dialog");
      fireEvent.click(within(lostDialog).getByRole("button", { name: "Dismiss" }));
      fireEvent.click(within(lostDialog).getAllByRole("button", { name: /close/i })[0]!);
      expect(await periods()).toBeInTheDocument();
      show();
      await rent();
      expect(await screen.findByTestId("rent-details")).toBeInTheDocument();
      await act(async () => release());
      expect(screen.getByTestId("rent-details")).toBeInTheDocument();
    });

    it("should open on the rent the other account has on its way, and close it when the first comes back", async () => {
      const records = memoryRecords();
      const sent = { kind: "rent", rental: result.rental!, index: 1, days: 30, item: { name: "", kind: "" } } as const;
      records.write(OTHER, [{ purchase: purchaseKey(sent, 1), step: "buy", attempt: "a", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: Date.now(), days: "30" }]);
      show({ review: null, send: SENDING_KEPT, mustStayOpen: true });
      const c = client();
      const env = { chainId: 1, records } as unknown as EthereumPurchaseEnv;
      const view = render(page(TENANT, c, env));
      expect(await periods()).toBeInTheDocument();
      expect(screen.queryByRole("dialog", { name: "Rental in progress" })).toBeNull();
      view.rerender(page(OTHER, c, env));
      expect(await screen.findByRole("dialog", { name: "Rental in progress" })).toBeInTheDocument();
      expect(lastPurchase()).toMatchObject({ kind: "kept", key: purchaseKey(sent, 1) });
      view.rerender(page(TENANT, c, env));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Rental in progress" })).toBeNull());
    });
  });

  describe("a rent it opens on after a reload", () => {
    const records = memoryRecords();
    const rental = rentalListing();
    const sent = { kind: "rent", rental, index: 1, days: 30, item: { name: "", kind: "" } } as const;
    // Sent at the test's own clock, which each test sets.
    const record = () => ({ purchase: purchaseKey(sent, 1), step: "buy", attempt: "a", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: Date.now() }) as const;
    beforeEach(() => records.write(TENANT, []));

    it("should count the days of the rent from when it was sent, not from when the page sees it went through", async () => {
      const sentAt = Date.now() - 3 * 86_400_000;
      records.write(TENANT, [{ ...record(), sentAt, days: "45" }]);
      show({ review: null, done: { kind: "rented", steps: [{ step: "rent", state: "confirmed" }] }, txUrl: "https://etherscan.io/tx/0xb" });
      open(parcelResult({ rental }), { chainId: 1, records } as unknown as EthereumPurchaseEnv);
      expect(await screen.findByRole("dialog", { name: "LAND rented!" })).toHaveTextContent(`until ${mediumDateText(sentAt + 45 * 86_400_000)}.`);
    });

    it("should end on LAND rented, until the days its rent was sent for", async () => {
      // 45 days: no period the listing offers now.
      records.write(TENANT, [{ ...record(), days: "45" }]);
      show({ review: null, done: { kind: "rented", steps: [{ step: "rent", state: "confirmed" }] }, txUrl: "https://etherscan.io/tx/0xb" });
      open(parcelResult({ rental }), { chainId: 1, records } as unknown as EthereumPurchaseEnv);
      expect(await screen.findByRole("dialog", { name: "LAND rented!" })).toHaveTextContent(`until ${mediumDateText(Date.now() + 45 * 86_400_000)}.`);
      // The store follows the records by their key: the days are the page's.
      expect(lastPurchase()).toMatchObject({ kind: "kept", key: purchaseKey(sent, 1) });
      expect(lastPurchase()).not.toHaveProperty("days");
    });

    it("should let a lost one be put away, so the page stops opening on it", async () => {
      records.write(TENANT, [record()]);
      const dismiss = vi.fn(async () => {});
      show({ review: null, send: { kind: "unconfirmed" }, dismiss, tryAgain: null, txUrl: "https://etherscan.io/tx/0xb" });
      open(parcelResult({ rental }), { chainId: 1, records } as unknown as EthereumPurchaseEnv);
      const dialog = await screen.findByRole("dialog");
      expect(dialog).toHaveTextContent("Ethereum doesn't have your rental anymore, so it probably won't go through. Check again, or stop showing this rental.");
      fireEvent.click(within(dialog).getByRole("button", { name: "Dismiss" }));
      // Back to the periods, the lost rent put away.
      expect(await periods()).toBeInTheDocument();
      expect(screen.queryByText(/Ethereum doesn't have your rental anymore/)).toBeNull();
      expect(dismiss).toHaveBeenCalledOnce();
    });

    it("should say so when a lost one couldn't be put away, and stay open", async () => {
      records.write(TENANT, [record()]);
      show({ review: null, send: { kind: "unconfirmed" }, dismiss: vi.fn(async () => Promise.reject(new Error("quota"))), tryAgain: null });
      open(parcelResult({ rental }), { chainId: 1, records } as unknown as EthereumPurchaseEnv);
      fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Dismiss" }));
      expect(await screen.findByText("This browser couldn't save that. Try again, or allow site data for this page.")).toBeInTheDocument();
    });

    it("should offer a new try, not Dismiss, for a lost rent it can send again", async () => {
      records.write(TENANT, [record()]);
      show({ review: null, send: { kind: "unconfirmed" }, dismiss: vi.fn(async () => {}), tryAgain: vi.fn() });
      open(parcelResult({ rental }), { chainId: 1, records } as unknown as EthereumPurchaseEnv);
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByRole("button", { name: "Try again" })).toBeInTheDocument();
      expect(within(dialog).queryByRole("button", { name: "Dismiss" })).toBeNull();
    });
  });

  describe("its operator", () => {
    const WALLET = "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed";
    const CHECKSUMMED = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
    const type = (dialog: HTMLElement, text: string) => fireEvent.change(within(dialog).getByRole("textbox", { name: "Operator address" }), { target: { value: text } });

    it("should be the account by default, in a field that can't be edited until the box is unticked", async () => {
      open();
      await rent();
      expect(await screen.findByTestId("rent-details")).toHaveTextContent(`OperatorYou · ${shortAddress(TENANT)} Change`);
      await changeOperator((dialog) => {
        const field = within(dialog).getByRole("textbox", { name: "Operator address" });
        expect(field).toBeDisabled();
        expect(field).toHaveValue(TENANT);
        expect(within(dialog).getByRole("checkbox", { name: "I will be the operator of this LAND" })).toBeChecked();
        const hint = within(dialog).getByTestId("shop-rent-operator-hint");
        expect(hint).toHaveTextContent("The operator can deploy scenes to this LAND while you rent it. To use another address, untick the box.");
        expect(field.getAttribute("aria-describedby")?.split(" ")).toContain(hint.id);
      });
      expect(lastPurchase()).toMatchObject({ kind: "rent", operator: TENANT.toLowerCase() });
    });

    it("should say nothing of an empty field after unticking, and wait for an address", async () => {
      open();
      await rent();
      fireEvent.click(await screen.findByRole("button", { name: "Change" }));
      const dialog = await screen.findByRole("dialog", { name: /Choose the operator/ });
      fireEvent.click(within(dialog).getByRole("checkbox", { name: "I will be the operator of this LAND" }));
      const field = within(dialog).getByRole("textbox", { name: "Operator address" });
      expect(dialog).not.toHaveTextContent(/wallet/i);
      expect(field).toBeEnabled();
      expect(field).toHaveValue("");
      expect(field).not.toHaveAttribute("aria-invalid", "true");
      expect(dialog).not.toHaveTextContent("Enter a valid address.");
      const hint = within(dialog).getByTestId("shop-rent-operator-hint");
      expect(hint).toHaveTextContent("The operator can deploy scenes to this LAND while you rent it. Check the address: they'll have that permission, not you.");
      expect(field.getAttribute("aria-describedby")?.split(" ")).toContain(hint.id);
      expect(within(dialog).getByRole("button", { name: "Continue" })).toBeDisabled();
      // Only the account's rent was read: nothing for an address not given.
      expect(new Set(operatorsSeen())).toEqual(new Set([TENANT.toLowerCase()]));
    });

    it.each([
      ["no address", "0x12", "Enter a valid address."],
      ["a mistyped capital", CHECKSUMMED.replace("aAeb", "aaEb"), "Check this address: one of its characters looks mistyped."],
      ["a burn address", "0x000000000000000000000000000000000000dEaD", "This address can't be the LAND's operator. Enter another address."],
      ["the Rentals contract", NET.rentals, "This address can't be the LAND's operator. Enter another address."],
    ])("should refuse %s once it is typed, and send nothing", async (_, text, error) => {
      open();
      await rent();
      fireEvent.click(await screen.findByRole("button", { name: "Change" }));
      const dialog = await screen.findByRole("dialog", { name: /Choose the operator/ });
      fireEvent.click(within(dialog).getByRole("checkbox", { name: "I will be the operator of this LAND" }));
      type(dialog, text);
      expect(dialog).toHaveTextContent(error);
      expect(dialog).not.toHaveTextContent(/wallet/i);
      expect(within(dialog).getByRole("button", { name: "Continue" })).toBeDisabled();
      expect(new Set(operatorsSeen())).toEqual(new Set([TENANT.toLowerCase()]));
    });

    it.each([
      ["in small letters", WALLET],
      ["with its checksum", CHECKSUMMED],
    ])("should rent for another wallet typed %s, sent in small letters, and show it in the review", async (_, text) => {
      show({ review: { ...REVIEW, rent: { operator: WALLET, days: 30, contract: false, onPolygon: false } } as EthereumPurchaseView["review"] });
      open();
      await rent();
      await changeOperator((dialog) => {
        fireEvent.click(within(dialog).getByRole("checkbox", { name: "I will be the operator of this LAND" }));
        type(dialog, text);
      });
      expect(lastPurchase()).toMatchObject({ kind: "rent", operator: WALLET });
      const review = await screen.findByRole("dialog");
      expect(within(review).getByTestId("rent-details")).toHaveTextContent(`Operator${WALLET} Change`);
      expect(within(review).queryByRole("alert")).toBeNull();
    });

    it("should show whole addresses on Review and Confirm, so two with the same ends are told apart", async () => {
      const twin = `${WALLET.slice(0, 10)}${"0".repeat(24)}${WALLET.slice(-8)}`;
      expect(shortAddress(twin)).toBe(shortAddress(WALLET));
      for (const address of [WALLET, twin]) {
        show({ review: { ...REVIEW, rent: { operator: address, days: 30, contract: false, onPolygon: false } } as EthereumPurchaseView["review"] });
        open();
        await rent();
        await changeOperator((dialog) => {
          fireEvent.click(within(dialog).getByRole("checkbox", { name: "I will be the operator of this LAND" }));
          type(dialog, address);
        });
        expect(await screen.findByTestId("rent-details")).toHaveTextContent(`Operator${address} Change`);
        fireEvent.click(await enabledButton("Continue"));
        expect(await screen.findByLabelText("Enter 30 to confirm")).toBeInTheDocument();
        expect(screen.getByTestId("rent-details")).toHaveTextContent(`Operator${address}`);
        cleanup();
      }
    });

    it("should ask for the total again after Back, and when a rent that failed is tried again", async () => {
      const empty = async () => {
        expect(await screen.findByLabelText("Enter 30 to confirm")).toHaveValue("");
        expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
      };
      const { rerender } = open();
      await rent();
      fireEvent.click(await enabledButton("Continue"));
      fireEvent.change(await screen.findByLabelText("Enter 30 to confirm"), { target: { value: "30" } });
      fireEvent.click(await enabledButton("Back"));
      fireEvent.click(await enabledButton("Continue"));
      await empty();
      fireEvent.change(screen.getByLabelText("Enter 30 to confirm"), { target: { value: "30" } });
      fireEvent.click(await enabledButton("Continue"));
      expect(did.confirm).toHaveBeenCalledOnce();
      show({ review: null, send: { kind: "unconfirmed" }, lost: true, tryAgain: () => {} });
      rerender();
      await screen.findByTestId("ethereum-send");
      show();
      rerender();
      await empty();
    });

    it("should ask for the total again once another operator is named", async () => {
      open();
      await rent();
      fireEvent.click(await enabledButton("Continue"));
      fireEvent.change(await screen.findByLabelText("Enter 30 to confirm"), { target: { value: "30" } });
      fireEvent.click(await enabledButton("Back"));
      await changeOperator((dialog) => {
        fireEvent.click(within(dialog).getByRole("checkbox", { name: "I will be the operator of this LAND" }));
        type(dialog, WALLET);
      });
      fireEvent.click(await enabledButton("Continue"));
      expect(await screen.findByLabelText("Enter 30 to confirm")).toHaveValue("");
      expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    });

    it.each([
      [{ contract: true, onPolygon: false }, "shop-rent-operator-contract", "This address is a contract, and some contracts can't deploy scenes. Make sure this one can before you rent."],
      [{ contract: false, onPolygon: true }, "shop-rent-operator-other-chain", "This address is a contract on Polygon, but not on Ethereum. It may not be able to deploy scenes to this LAND."],
      [{ contract: false, onPolygon: null }, "shop-rent-operator-other-chain-unread", "We couldn't check whether this address is a contract on Polygon. If it is, it may not be able to deploy scenes to this LAND."],
    ])("should warn in the review of what was read at the operator's address (%o), and still let it rent", async (read, testId, text) => {
      show({ review: { ...REVIEW, rent: { operator: WALLET, days: 30, ...read } } as EthereumPurchaseView["review"] });
      open();
      await rent();
      await changeOperator((dialog) => {
        fireEvent.click(within(dialog).getByRole("checkbox", { name: "I will be the operator of this LAND" }));
        type(dialog, WALLET);
      });
      expect(await screen.findByTestId(testId)).toHaveTextContent(text);
      await confirm();
      expect(screen.getByTestId(testId)).toHaveTextContent(text);
      expect(did.confirm).toHaveBeenCalledOnce();
    });
  });
});
