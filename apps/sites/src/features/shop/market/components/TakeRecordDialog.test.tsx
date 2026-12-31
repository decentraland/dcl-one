// @vitest-environment jsdom
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { decodeFunctionData, type Hex } from "viem";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { ShopWalletHost } from "@dcl/one-ui/apps/shop/session";
import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { registrarAbi } from "@shop/names/name";
import { BOOK } from "@shop/payment/fixtures";
import { fakeChain, fakeWallet, noWait } from "../testing";

const s = vi.hoisted(() => ({ on: false, later: false, view: {} as Record<string, unknown>, record: "open" }));
vi.mock("../ethereum/capability", async (original) => ({ ...(await original<object>()), useEthereumByEmail: () => s.on }));
vi.mock("../signerAway", async (original) => ({ ...(await original<object>()), useEthereumAfterSignIn: () => s.later }));
vi.mock("../ethereum/useEthereumPurchase", async (original) => ({ ...(await original<object>()), useEthereumPurchase: () => (s.on ? s.view : IDLE_VIEW) }));
/** The hook's, for an account that can't send. */
const IDLE_VIEW = vi.hoisted(() => ({ funds: "checking", review: null, usd: {}, send: null, done: null, tryAgain: null, txUrl: null, mustStayOpen: false, busy: false, historyBlocked: false, waitsForAnother: null, refresh: async () => false }));
const check = vi.hoisted(() => vi.fn());
const took = vi.hoisted(() => vi.fn());
vi.mock("../../detail/lib/useNameRecord", async (original) => ({ ...(await original<object>()), useNameRecord: () => ({ record: s.record, checking: false, check, took }) }));

const { default: TakeRecordDialog } = await import("./TakeRecordDialog");

const HASH = `0x${"1".padStart(64, "0")}`;
const all = { has: () => true } as unknown as Set<string>;
const ELSEWHERE = "The NAME is still yours, but another account decides where it points.";

function mount({ email = false, openedByWallet = !email, contract = BOOK.registrar.contract, chainId = 1, network = {} }: { email?: boolean; openedByWallet?: boolean; contract?: string; chainId?: number; network?: Parameters<typeof fakeChain>[0] } = {}) {
  const wallet = fakeWallet({ chainId });
  onTestFinished(fakeChain(network));
  const host = (email: boolean): ShopWalletHost => ({
    identity: { signer: wallet.address, ephemeral: { address: "0x0000000000000000000000000000000000000001", privateKey: `0x${"11".repeat(32)}` }, expiration: new Date(Date.now() + 3_600_000).toISOString(), authChain: [] },
    walletKind: email ? "managed" : "web3",
    provider: () => wallet,
  });
  let now = host(email);
  const onClose = vi.fn();
  const client = new QueryClient();
  const tree = () => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ShopWalletProvider host={now}>
          <TakeRecordDialog token={{ chainId: 1, contractAddress: contract, tokenId: "66" }} item={{ name: "pepin.dcl.eth", kind: "NAME" }} opener={{ account: wallet.address, byWallet: openedByWallet }} onClose={onClose} wait={noWait} />
        </ShopWalletProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(tree());
  return { wallet, onClose, again: () => view.rerender(tree()), signInByEmail: () => ((now = host(true)), view.rerender(tree())) };
}
const confirm = async () => fireEvent.click(within(await screen.findByTestId("shop-take-record-confirm")).getByRole("button", { name: "Confirm" }));

beforeEach(() => {
  Object.assign(s, { on: false, later: false, record: "open", view: { ...IDLE_VIEW } });
  check.mockClear();
  took.mockClear();
});

describe("from the owner's wallet", () => {
  it("should ask the registrar for it, for the owner itself, and say so once it is confirmed", async () => {
    const { wallet, onClose } = mount();
    expect(screen.getByRole("dialog", { name: /Take over the ENS record of pepin\.dcl\.eth/ })).toHaveTextContent("You'll decide where the NAME points. It takes one transaction on Ethereum, and your wallet pays the network fee.");
    await confirm();
    const done = await screen.findByTestId("shop-take-record-done");
    expect(done).toHaveTextContent("You now decide where pepin.dcl.eth points.");
    expect(took).toHaveBeenCalledOnce();
    expect(within(done).getByRole("link", { name: /View transaction/ })).toHaveAttribute("href", expect.stringContaining(HASH));
    const call = decodeFunctionData({ abi: registrarAbi, data: wallet.sent[0]!.data as Hex });
    expect([wallet.sent.length, wallet.sent[0]!.to.toLowerCase(), call.functionName, call.args![0], String(call.args![1]).toLowerCase()]).toEqual([1, BOOK.registrar.contract.toLowerCase(), "reclaim", 66n, wallet.address.toLowerCase()]);
    fireEvent.click(within(done).getByRole("button", { name: "Done" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("should offer another try when the wallet declines", async () => {
    const { wallet } = mount();
    wallet.failNext("eth_sendTransaction", Object.assign(new Error("User rejected the request."), { code: 4001 }));
    await confirm();
    expect(await screen.findByRole("alert")).toHaveTextContent(`The ENS record wasn't taken over. ${ELSEWHERE} The request was cancelled.`);
    expect(check).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await confirm();
    expect(await screen.findByTestId("shop-take-record-done")).toBeInTheDocument();
  });

  it("should say what the network refused cost, and nothing of the record that wasn't read", async () => {
    s.record = "reading";
    mount({ network: { reverted: all } });
    await confirm();
    expect((await screen.findByRole("alert")).textContent).toBe("The ENS record wasn't taken over. On Ethereum the fee is paid even when a step fails.");
  });

  it.each<[string, Parameters<typeof mount>[0], boolean, string]>([
    ["is still confirming", { network: { pending: all } }, false, "shop-take-record-pending"],
    ["may have gone out", {}, true, "shop-take-record-unknown"],
  ])("should never offer to send again one that %s", async (_when, opts, lost, testId) => {
    const { wallet } = mount(opts);
    if (lost) wallet.failNext("eth_sendTransaction", new Error("The message port closed before a response was received."));
    await confirm();
    expect(await screen.findByTestId(testId)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /try again|confirm/i })).toBeNull();
  });

  it("should ask for Ethereum first", () => {
    mount({ chainId: 137 });
    return waitFor(() => expect(screen.getByTestId("shop-take-record-blocked")).toHaveTextContent("Taking over the ENS record runs on Ethereum."));
  });
});

describe("from an email account's own address", () => {
  const ETH = { likelyFee: 10n ** 14n, maxFee: 2n * 10n ** 14n, balance: 10n ** 18n };
  const did = { refresh: vi.fn(async () => false), confirm: vi.fn(async () => true), confirmFee: vi.fn(async () => true) };
  const show = (over: Record<string, unknown> = {}) => {
    s.on = true;
    s.view = { funds: { mana: { needed: 0n, balance: 0n }, eth: ETH }, review: { fee: { likely: ETH.likelyFee, max: ETH.maxFee }, steps: ["take-record"] }, usd: {}, send: null, done: null, tryAgain: null, txUrl: null, mustStayOpen: false, busy: false, historyBlocked: false, waitsForAnother: null, ...did, ...over };
  };

  it("should show the fee, confirm it and never name a wallet", async () => {
    show();
    const { again } = mount({ email: true });
    const dialog = screen.getByRole("dialog", { name: /Take over the ENS record of pepin\.dcl\.eth/ });
    expect(screen.getByTestId("shop-take-record-fee")).toHaveTextContent("Network feeabout 0.0001 ETH · up to 0.0002 ETH");
    expect(dialog).not.toHaveTextContent(/wallet/i);
    await confirm();
    expect(did.confirm).toHaveBeenCalledOnce();
    show({ review: null, done: { kind: "record-taken", steps: [] } });
    again();
    expect(screen.getByTestId("shop-take-record-done")).toHaveTextContent("You now decide where pepin.dcl.eth points.");
    expect(took).toHaveBeenCalledOnce();
  });

  it.each([
    ["with the sender here", true],
    ["when the sender comes back over a dialog that opened without it", false],
  ])("should read again what an earlier one left in the page, and take it over only once confirmed, %s", async (_when, capable) => {
    did.confirm.mockClear();
    did.refresh.mockClear();
    // As the store does: the old end goes at once, and who has it now comes later.
    did.refresh.mockImplementationOnce(async () => (show({ review: null, funds: "checking", busy: true }), false));
    show({ review: null, done: { kind: "record-taken", steps: [] } });
    s.on = capable;
    const { again } = mount({ email: true });
    if (!capable) {
      expect(screen.getByRole("dialog")).toHaveTextContent("isn't available right now");
      s.on = true;
      again();
    }
    expect(did.refresh).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("shop-take-record-done")).toBeNull();
    show();
    again();
    expect(took).not.toHaveBeenCalled();
    expect(did.confirm).not.toHaveBeenCalled();
    await confirm();
    expect(did.confirm).toHaveBeenCalledOnce();
  });

  it("should say what a refusal leaves, and review it again", () => {
    show({ review: null, send: { kind: "failed", reason: "reverted", steps: [{ step: "take-record", state: "failed", fee: 4n }] } });
    mount({ email: true });
    const failed = screen.getByRole("dialog", { name: /The ENS record wasn't taken over/ });
    expect(failed).toHaveTextContent(ELSEWHERE);
    expect(failed).toHaveTextContent("On Ethereum the fee is paid even when a step fails.");
    expect(failed).not.toHaveTextContent(/wallet/i);
    did.refresh.mockClear();
    fireEvent.click(within(failed).getByRole("button", { name: "Try again" }));
    expect(did.refresh).toHaveBeenCalledOnce();
  });

  it("should offer no other try once the NAME isn't the account's", () => {
    show({ review: null, send: { kind: "failed", reason: "rejected", cause: "moved", steps: [] } });
    mount({ email: true });
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByText(new RegExp(ELSEWHERE))).toBeNull();
  });
});

describe("when who is signed in isn't who opened it", () => {
  const said = () => document.body.textContent ?? "";

  it("should close when an email account signs in over a wallet's, asking for no wallet", async () => {
    const { wallet, onClose, signInByEmail } = mount();
    await screen.findByTestId("shop-take-record-confirm");
    signInByEmail();
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(said()).not.toMatch(/wallet/i);
    expect(wallet.sent).toEqual([]);
  });

  it("should not even open for it when it signed in while the dialog was loading", async () => {
    const { onClose } = mount({ email: true, openedByWallet: true });
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([
    ["to sign in again, with its signer gone", true, "Sign in again to continue."],
    ["that it isn't available, with the switch off", false, "isn't available right now"],
  ])("should tell an email account that can't send any more %s", (_what, later, text) => {
    s.later = later;
    mount({ email: true });
    expect(screen.getByRole("dialog")).toHaveTextContent(text);
    expect(said()).not.toMatch(/wallet/i);
  });
});

it.each([
  ["another contract", `0x${"0f".repeat(20)}`],
  ["another chain's registrar", "0x7518456ae93eb98f3e64571b689c626616bb7f30"],
])("should ask a wallet nothing for %s", async (_which, contract) => {
  const { wallet, onClose } = mount({ contract });
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(wallet.sent).toEqual([]);
});
