// @vitest-environment jsdom
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { decodeFunctionData, type Hex } from "viem";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import type { ShopWalletHost } from "@dcl/one-ui/apps/shop/session";
import { AttemptBusyError, AttemptEndedError, AttemptStaleError, AttemptsUnreadableError } from "@shop/checkout/chain/attempts";
import { setShopClient } from "@shop/api/document-client";
import { COLLECTION_V2_ABI, ERC721_ABI } from "@shop/market/lib/contracts";
import { BOOK } from "@shop/payment/fixtures";
import { nftRow } from "../fixtures";
import { payTheFee } from "./payFee.testing";
import { RpcError } from "../lib/rpc";
import { WalletAccountChangedError } from "../lib/tx";
import { fakeChain, fakeShop, fakeWallet, noWait } from "../testing";
import { resetConfirmedForTests } from "../lib/confirmed-sales";
import { TransferDialog } from "./TransferDialog";

const TO = `0x${"c3".repeat(20)}`;
const HASH = `0x${"1".padStart(64, "0")}`;
const all = { has: () => true } as unknown as Set<string>;

/** A NAME on Ethereum, which the wallet sends itself, or `item`, a Polygon collection's, which the relay sends; up to the last confirmation. */
async function ready({ chainId, network = {}, item = false, managed = false, guessed = false, wallet = fakeWallet({ chainId: chainId ?? (item ? 137 : 1) }) }: { wallet?: ReturnType<typeof fakeWallet>; chainId?: number; network?: Parameters<typeof fakeChain>[0]; item?: boolean; managed?: boolean; /** The host only guessed that a wallet signed in. */ guessed?: boolean } = {}) {
  onTestFinished(fakeChain(network));
  const token = item ? nftRow({ tokenId: "66", name: "Neon Jacket", owner: wallet.address }) : nftRow({ tokenId: "66", name: "pepin", category: "ens", owner: wallet.address });
  setShopClient(fakeShop([{ method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [token], total: 1 } }) }], { signer: wallet.address }).client);
  onTestFinished(() => setShopClient(null));
  const onClose = vi.fn();
  let [kind, from]: ["web3" | "managed", ReturnType<typeof fakeWallet>] = [managed ? "managed" : "web3", wallet];
  const host = (signer: string): ShopWalletHost => ({
    identity: { signer, ephemeral: { address: "0x0000000000000000000000000000000000000001", privateKey: `0x${"11".repeat(32)}` }, expiration: new Date(Date.now() + 3_600_000).toISOString(), authChain: [] },
    walletKind: kind,
    ...(guessed && kind === "web3" ? { web3Usable: false } : {}),
    provider: () => from,
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = (signer: string) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ShopWalletProvider host={host(signer)}>
          <TransferDialog contractAddress={item ? BOOK.collection : BOOK.registrar.contract} tokenId="66" onClose={onClose} wait={noWait} />
        </ShopWalletProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  const { rerender } = render(page(wallet.address));
  return {
    wallet,
    onClose,
    client,
    signInAs: (signer: string, as: "web3" | "managed" = kind) => {
      kind = as;
      rerender(page(signer));
    },
    /** The same account, by another wallet from now on. */
    answersFrom: (other: ReturnType<typeof fakeWallet>) => {
      from = other;
      rerender(page(wallet.address));
    },
  };
}
async function confirm(fee = "Your wallet pays the network fee on Ethereum.", to = TO) {
  fireEvent.change(await screen.findByPlaceholderText("0x..."), { target: { value: `  ${to.toUpperCase().replace("0X", "0x")} ` } });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  const review = await screen.findByTestId("shop-transfer-confirm");
  expect(review).toHaveTextContent(fee);
  const transfer = within(review).getByRole("button", { name: "Transfer" });
  await waitFor(() => expect(transfer).toBeEnabled());
  fireEvent.click(transfer);
}

/** What this tab keeps of what was sent from it. */
const kept = () => (JSON.parse(sessionStorage.getItem("dcl-shop-sent:v1") ?? "[]") as { tokenId: string; account: string }[]).map(({ tokenId, account }) => [tokenId, account]);

describe("TransferDialog", () => {
  beforeEach(() => {
    resetConfirmedForTests();
    sessionStorage.clear();
  });

  it("should have its pages ask who has the token once it went out, before it confirms", async () => {
    const { wallet } = await ready({ network: { pending: all } });
    await confirm();
    await screen.findByTestId("shop-transfer-pending");
    expect(kept()).toEqual([["66", wallet.address.toLowerCase()]]);
  });

  it("should have them ask too when nobody knows whether it went out, and not when it didn't", async () => {
    const { wallet } = await ready();
    const ask = wallet.request.bind(wallet);
    wallet.failNext("eth_sendTransaction", Object.assign(new Error("User rejected the request."), { code: 4001 }));
    await confirm();
    await screen.findByRole("alert");
    expect(kept()).toEqual([]);
    wallet.request = async (request: { method: string; params?: unknown }) => (request.method === "eth_sendTransaction" ? null : ask(request as never));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    const transfer = within(await screen.findByTestId("shop-transfer-confirm")).getByRole("button", { name: "Transfer" });
    await waitFor(() => expect(transfer).toBeEnabled());
    fireEvent.click(transfer);
    await screen.findByTestId("shop-transfer-unknown");
    expect(kept()).toEqual([["66", wallet.address.toLowerCase()]]);
  });

  it("should wait for the wallet, then for the network, and say where the NAME went", async () => {
    const { wallet, onClose } = await ready();
    let answer: (() => void) | null = null;
    const ask = wallet.request.bind(wallet);
    wallet.request = async (request: { method: string; params?: unknown }) => {
      if (request.method === "eth_sendTransaction") await new Promise<void>((done) => (answer = done));
      return ask(request as never);
    };
    await confirm();
    expect(await screen.findByRole("progressbar", { name: "Confirm the transfer in your wallet…" })).toBeInTheDocument();
    // Nothing leaves the dialog while the wallet asks.
    expect(screen.queryByRole("button", { name: /close/i })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(answer).not.toBeNull());
    answer!();
    const done = await screen.findByTestId("shop-transfer-done");
    expect(done).toHaveTextContent(/pepin\.dcl\.eth is on its way to 0xc3c3…c3c3/i);
    expect(within(done).getByRole("link", { name: /View transaction/ })).toHaveAttribute("href", expect.stringContaining(HASH));
    const call = decodeFunctionData({ abi: ERC721_ABI, data: wallet.sent[0]!.data as Hex });
    expect([wallet.sent[0]!.to.toLowerCase(), call.functionName, String(call.args![1]).toLowerCase(), call.args![2]]).toEqual([BOOK.registrar.contract.toLowerCase(), "safeTransferFrom", TO, 66n]);
  });

  it("should never offer to send again a transfer that is still confirming", async () => {
    const { wallet } = await ready({ network: { pending: all } });
    await confirm();
    const pending = await screen.findByTestId("shop-transfer-pending");
    expect(pending).toHaveTextContent("Check the transaction before you try again.");
    expect(within(pending).getByRole("link", { name: /View transaction/ })).toHaveAttribute("href", expect.stringContaining(HASH));
    expect(screen.queryByRole("button", { name: /try again|transfer/i })).toBeNull();
    expect(wallet.sent).toHaveLength(1);
  });

  it("should offer another try when the wallet declines, with the address still there", async () => {
    const { wallet } = await ready();
    wallet.failNext("eth_sendTransaction", Object.assign(new Error("User rejected the request."), { code: 4001 }));
    await confirm();
    expect(await screen.findByRole("alert")).toHaveTextContent("The request was cancelled. Nothing was sent.");
    expect(wallet.sent).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(within(await screen.findByTestId("shop-transfer-confirm")).getByTestId("shop-transfer-address").textContent!.toLowerCase()).toBe(TO);
  });

  it("should say where to check when the network rejects it: it may have moved from another tab", async () => {
    await ready({ network: { reverted: all } });
    await confirm();
    expect(await screen.findByRole("alert")).toHaveTextContent("The network rejected it. Check that pepin.dcl.eth is still in your items before you try again.");
  });

  it.each<[string, (wallet: ReturnType<typeof fakeWallet>) => void]>([
    ["its answer is lost", (wallet) => wallet.failNext("eth_sendTransaction", new Error("The message port closed before a response was received."))],
    ["it disconnects meanwhile", (wallet) => wallet.failNext("eth_sendTransaction", Object.assign(new Error("Disconnected"), { code: 4900 }))],
    [
      "it gives no hash",
      (wallet) => {
        const ask = wallet.request.bind(wallet);
        wallet.request = async (request: { method: string; params?: unknown }) => (request.method === "eth_sendTransaction" ? null : ask(request as never));
      },
    ],
  ])("should not say that it failed, nor offer another try, when the wallet was asked and %s", async (_when, arrange) => {
    const { wallet } = await ready();
    arrange(wallet);
    await confirm();
    expect(await screen.findByTestId("shop-transfer-unknown")).toHaveTextContent("We couldn't tell whether the transfer of pepin.dcl.eth went out. Check your wallet's activity, and whether it's still in My items, before you try again.");
    expect(screen.getByRole("dialog", { name: /^Check your wallet/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /try again|transfer/i })).toBeNull();
  });

  it("should say which coin is short for the fee, with nothing sent", async () => {
    const { wallet } = await ready();
    wallet.failNext("eth_sendTransaction", Object.assign(new Error("insufficient funds for gas * price + value"), { code: -32000 }));
    await confirm();
    expect(await screen.findByRole("alert")).toHaveTextContent("You don't have enough ETH for the network fee. Nothing was sent.");
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
  });

  it("should keep saying how a transfer may have ended when the account changes and comes back, and start over once it is closed or tried again", async () => {
    const { wallet, signInAs } = await ready();
    wallet.failNext("eth_sendTransaction", new Error("The message port closed before a response was received."));
    await confirm();
    await screen.findByTestId("shop-transfer-unknown");
    signInAs(BOOK.reseller);
    expect(screen.queryByTestId("shop-transfer-unknown")).toBeNull();
    expect(screen.getByTestId("shop-transfer-blocked")).toHaveTextContent("You don't own pepin.dcl.eth, so you can't transfer it.");
    signInAs(wallet.address);
    expect(screen.getByTestId("shop-transfer-unknown")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("0x...")).toBeNull();
  });

  it("should tell an email account that signs in meanwhile nothing of a wallet, nor of how the other one's transfer ended", async () => {
    const { wallet, signInAs } = await ready();
    let lost!: (e: Error) => void;
    const answer = wallet.request.bind(wallet);
    wallet.request = (args) => (args.method === "eth_sendTransaction" ? new Promise((_, reject) => (lost = reject)) : answer(args));
    await confirm();
    expect(await screen.findByRole("progressbar", { name: "Confirm the transfer in your wallet…" })).toBeInTheDocument();
    await waitFor(() => expect(lost).toBeDefined());
    signInAs(BOOK.reseller, "managed");
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("Finishing the last request…");
    expect(dialog).not.toHaveTextContent(/wallet/i);
    await act(async () => lost(new Error("The message port closed before a response was received.")));
    expect(await screen.findByTestId("shop-transfer-blocked")).toHaveTextContent("You don't own pepin.dcl.eth, so you can't transfer it.");
    expect(screen.getByRole("dialog")).not.toHaveTextContent(/wallet|couldn't tell/i);
    // It is still there for the one that sent it.
    signInAs(wallet.address, "web3");
    expect(screen.getByTestId("shop-transfer-unknown")).toHaveTextContent("Check your wallet's activity");
  });

  it("should tell the same address, signed in by email, nothing of the wallet that a guessed sign-in asked", async () => {
    const { wallet, signInAs } = await ready({ item: true, guessed: true });
    const posts: string[] = [];
    const before = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      if (String(url).endsWith("/transactions")) posts.push(String(url));
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    onTestFinished(() => void (globalThis.fetch = before));
    fireEvent.change(await screen.findByPlaceholderText("0x..."), { target: { value: TO } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    const transfer = within(await screen.findByTestId("shop-transfer-confirm")).getByRole("button", { name: "Transfer" });
    await waitFor(() => expect(transfer).toBeEnabled());
    // The read of the wallet's account that the press makes waits, and only that one.
    let name: ((accounts: string[]) => void) | undefined;
    const answer = wallet.request.bind(wallet);
    wallet.request = (args) => (args.method === "eth_accounts" && !name ? new Promise((resolve) => (name = resolve as typeof name)) : answer(args));
    fireEvent.click(transfer);
    await waitFor(() => expect(name).toBeDefined());

    signInAs(wallet.address, "managed");
    expect(screen.getByRole("dialog")).toHaveTextContent("Finishing the last request…");
    expect(screen.getByRole("dialog")).not.toHaveTextContent(/wallet/i);
    await act(async () => name!([BOOK.reseller]));
    // Its own first screen, with nothing of how the other one ended.
    expect(await screen.findByPlaceholderText("0x...")).toBeInTheDocument();
    expect(screen.getByRole("dialog")).not.toHaveTextContent(/wallet|switched/i);
    expect([wallet.signed.length, posts.length, wallet.sent.length]).toEqual([0, 0, 0]);
  });

  it.each([
    ["0x0000000000000000000000000000000000000000", "That address can't receive items."],
    ["0x000000000000000000000000000000000000dEaD", "That address can't receive items."],
    [fakeWallet().address, "That's your own address. Enter a different one."],
  ])("should not go on with %s", async (address, says) => {
    await ready();
    fireEvent.change(await screen.findByPlaceholderText("0x..."), { target: { value: address } });
    expect(screen.getByText(says)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
  });

  it("should say why the review can't go on, with the way out, when the token was put on sale meanwhile", async () => {
    const { wallet, client } = await ready();
    fireEvent.change(await screen.findByPlaceholderText("0x..."), { target: { value: TO } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await screen.findByTestId("shop-transfer-confirm");
    act(() => void client.setQueriesData({ queryKey: ["token"] }, (token: object) => ({ ...token, isOnSale: true })));
    const blocked = await screen.findByTestId("shop-transfer-blocked");
    expect(blocked).toHaveTextContent("pepin.dcl.eth is on sale. Remove the listing to transfer it.");
    expect(within(blocked).getByRole("button", { name: "Remove listing" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Transfer" })).toBeNull();
    expect(wallet.sent).toHaveLength(0);
  });

  it("should start over for another account while nothing was sent", async () => {
    const { signInAs } = await ready();
    fireEvent.change(await screen.findByPlaceholderText("0x..."), { target: { value: TO } });
    signInAs(BOOK.reseller);
    expect(await screen.findByTestId("shop-transfer-blocked")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("0x...")).toBeNull();
  });

  describe("when the relay sends a Polygon item", () => {
    const FREE = "We'll try it with no network fee first. If that isn't available, you can choose to pay one on Polygon.";
    const network = { contracts: { [BOOK.collection]: { abi: COLLECTION_V2_ABI, answer: () => 0n } } };
    const relay = (answer: () => Response | Promise<Response>) => {
      const before = globalThis.fetch;
      // The profiles of the page are asked through fetch too.
      globalThis.fetch = (async (url: string) => (String(url).endsWith("/transactions") ? answer() : new Response("{}", { status: 404 }))) as typeof fetch;
      onTestFinished(() => void (globalThis.fetch = before));
    };
    const refusal = () => new Response(JSON.stringify({ ok: false, message: "no", error: "quota_reached", not_sent: true }), { status: 429 });

    it("should ask before the wallet pays the fee once the relay says that it sent nothing", async () => {
      relay(refusal);
      const { wallet } = await ready({ item: true, network });
      await confirm(FREE);
      const pays = await screen.findByTestId("shop-transfer-pays");
      expect(pays).toHaveTextContent("You've used all the fee-free transactions this account gets in 24 hours. Try again later. Nothing was sent.");
      expect(within(pays).getByTestId("shop-transfer-address").textContent!.toLowerCase()).toBe(TO);
      expect(wallet.sent).toHaveLength(0);
      await payTheFee(pays);
      expect(await screen.findByTestId("shop-transfer-done")).toBeInTheDocument();
      expect(wallet.sent).toHaveLength(1);
    });

    it("should send it again only once its owner, warned that the last try may still go through, chooses to, and only to the same address", async () => {
      relay(refusal);
      const { wallet } = await ready({ item: true, network });
      const again = async (to = TO) => {
        cleanup();
        await ready({ item: true, network, wallet });
        await confirm(FREE, to);
      };
      await confirm(FREE);
      wallet.failNext("eth_sendTransaction", new Error("The message port closed before a response was received."));
      await payTheFee(await screen.findByTestId("shop-transfer-pays"));
      await screen.findByTestId("shop-transfer-unknown");
      const signed = wallet.signed.length;
      // Another address isn't what may still go through: nothing is asked, nor offered.
      await again(`0x${"d4".repeat(20)}`);
      expect(await screen.findByTestId("shop-transfer-unknown")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      await again();
      const warned = await screen.findByTestId("shop-transfer-warned");
      expect(within(warned).getByRole("alert")).toHaveTextContent(/^We couldn't confirm your last try\. It may still go through, so check My items before you try again\. If it's pending in your wallet, cancel it there first\.$/);
      expect(within(warned).getByTestId("shop-transfer-address").textContent!.toLowerCase()).toBe(TO);
      expect([wallet.signed.length, wallet.sent.length]).toEqual([signed, 0]);
      fireEvent.click(within(warned).getByRole("button", { name: "Try again" }));
      // The relay is asked first again, and paying is still a choice, which says what it may cost.
      const pays = await screen.findByTestId("shop-transfer-pays");
      expect(within(pays).getByRole("alert")).toHaveTextContent("Nothing new was sent. You can wait, or send it now from your wallet and pay the network fee. If your last try also goes through, you may pay the network fee twice.");
      expect([wallet.signed.length, wallet.sent.length]).toEqual([signed + 1, 0]);
      await payTheFee(pays);
      expect(await screen.findByTestId("shop-transfer-done")).toBeInTheDocument();
      expect(wallet.sent).toHaveLength(1);
    });

    describe("once its owner chose to try again", () => {
      /** Warned of a transfer whose wallet answer was lost, and about to try again. */
      async function warned() {
        relay(refusal);
        const first = await ready({ item: true, network });
        await confirm(FREE);
        first.wallet.failNext("eth_sendTransaction", new Error("The message port closed before a response was received."));
        await payTheFee(await screen.findByTestId("shop-transfer-pays"));
        await screen.findByTestId("shop-transfer-unknown");
        cleanup();
        const page = await ready({ item: true, network, wallet: first.wallet });
        await confirm(FREE);
        const again = within(await screen.findByTestId("shop-transfer-warned")).getByRole("button", { name: "Try again" });
        let posts = 0;
        relay(() => {
          posts++;
          return refusal();
        });
        first.wallet.signed.length = 0;
        return { ...page, again, posts: () => posts };
      }
      /** `wallet` holds its answer to `method` until `go`. */
      function holding(wallet: ReturnType<typeof fakeWallet>, method: string) {
        const answer = wallet.request.bind(wallet);
        let go: (() => void) | undefined;
        wallet.request = async (args) => {
          if (args.method === method && !go) await new Promise<void>((resolve) => (go = resolve));
          return answer(args);
        };
        return { held: () => waitFor(() => expect(go).toBeDefined()), go: () => act(async () => go!()) };
      }

      it.each<[string, string, number]>([
        ["before its wallet is asked", "eth_accounts", 0],
        ["while its wallet signs", "eth_signTypedData_v4", 1],
      ])("should send nothing when another wallet takes its place %s, even if the first one is back", async (_, method, signs) => {
        for (const back of [false, true]) {
          const { wallet, answersFrom, again, posts } = await warned();
          const wait = holding(wallet, method);
          fireEvent.click(again);
          await wait.held();
          const other = fakeWallet({ chainId: 137 });
          answersFrom(other);
          if (back) answersFrom(wallet);
          await wait.go();
          await waitFor(() => expect(screen.getByRole("dialog")).not.toHaveTextContent("Sending"));
          expect([wallet.signed.length, other.signed.length, posts(), wallet.sent.length, other.sent.length]).toEqual([signs, 0, 0, 0, 0]);
          cleanup();
          localStorage.clear();
        }
      });

      it("control: should send it when nothing changes meanwhile", async () => {
        const { wallet, again, posts } = await warned();
        const wait = holding(wallet, "eth_signTypedData_v4");
        fireEvent.click(again);
        await wait.held();
        await wait.go();
        await waitFor(() => expect(posts()).toBe(1));
      });
    });

    it("should not say that it failed when an earlier request has finished, as that one may have moved it", async () => {
      const { wallet } = await ready({ item: true, network });
      wallet.failNext("eth_signTypedData_v4", new AttemptEndedError());
      await confirm(FREE);
      expect(await screen.findByTestId("shop-transfer-unknown")).toHaveTextContent("We couldn't tell whether the transfer of Neon Jacket went out. Check whether it's still in My items before you try again.");
      expect(screen.getByRole("dialog", { name: /^Check your items/ })).not.toHaveTextContent(/wallet/i);
      expect(screen.queryByText(/didn't go through/)).toBeNull();
    });

    it.each([
      [new AttemptBusyError(), /^Another request for this is still open, here or in another tab\. Nothing new was sent\.$/],
      [new AttemptsUnreadableError("storage"), /^We can't check if an earlier request is still in progress, so nothing was sent\. Allow this site to store data in your browser and try again\.$/],
      [new AttemptStaleError(), /^The transfer didn't go through\. This changed since you opened it, so nothing was sent\. Review it and try again\.$/],
    ])("should say what stopped it, and go back to the review: %s", async (error, says) => {
      const { wallet } = await ready({ item: true, network });
      wallet.failNext("eth_signTypedData_v4", error);
      await confirm(FREE);
      expect((await screen.findByRole("alert")).textContent!.trim()).toMatch(says);
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(await screen.findByTestId("shop-transfer-confirm")).toBeInTheDocument();
    });

    it("should say that the network's fees are too high to cover", async () => {
      relay(() => new Response(JSON.stringify({ ok: false, message: "busy", code: "high_congestion", not_sent: true }), { status: 503 }));
      await ready({ item: true, network });
      await confirm(FREE);
      const pays = await screen.findByTestId("shop-transfer-pays");
      expect(pays).toHaveTextContent("Network fees on Polygon are very high right now, so we can't cover this one. Nothing was sent.");
      expect(within(pays).getByTestId("shop-transfer-pays-fee")).toHaveTextContent("POL for the network fee");
      expect(within(pays).getByRole("button", { name: "Try again later" })).toBeEnabled();
    });

    it("should say what the fee costs and what the wallet holds before its owner chooses", async () => {
      relay(refusal);
      await ready({ item: true, network: { ...network, fee: {} } });
      await confirm(FREE);
      const pays = await screen.findByTestId("shop-transfer-pays");
      await waitFor(() => expect(within(pays).getByTestId("shop-transfer-pays-fee")).toHaveTextContent("POL for the network feeAbout 0.01 POL · you have 1 Ready"));
      expect(within(pays).getByRole("button", { name: "Pay the fee yourself" })).toBeEnabled();
    });

    it("should leave only Close to a wallet short of POL", async () => {
      relay(refusal);
      const { wallet, onClose } = await ready({ item: true, network: { ...network, fee: { balance: 1n } } });
      await confirm(FREE);
      const pays = await screen.findByTestId("shop-transfer-pays");
      const close = await within(pays).findByRole("button", { name: "Close" });
      expect(within(pays).queryByRole("button", { name: /Pay the fee|Try again/ })).toBeNull();
      fireEvent.click(close);
      expect([onClose.mock.calls.length, wallet.sent.length]).toEqual([1, 0]);
    });

    it("should offer nothing to pay for a transfer that the network would reject", async () => {
      relay(refusal);
      const { wallet } = await ready({ item: true, network: { ...network, fee: { fails: true } } });
      await confirm(FREE);
      await screen.findByTestId("shop-transfer-pays");
      expect(await screen.findByText(/It can't be completed right now\. Nothing was sent\./, undefined, { timeout: 4_500 })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Pay the fee yourself" })).toBeNull();
      expect(wallet.sent).toHaveLength(0);
    });

    it("should move a wallet on another network to Polygon, and send it, once its owner chooses to pay", async () => {
      relay(refusal);
      const { wallet } = await ready({ item: true, network, chainId: 1 });
      const asked = vi.spyOn(wallet, "request");
      const switches = () => asked.mock.calls.filter(([{ method }]) => method === "wallet_switchEthereumChain").length;
      await confirm(FREE);
      const pays = await screen.findByTestId("shop-transfer-pays");
      expect(switches()).toBe(0);
      await payTheFee(pays);
      expect(await screen.findByTestId("shop-transfer-done")).toBeInTheDocument();
      expect([switches(), wallet.sent.length]).toEqual([1, 1]);
    });

    it("should send nothing, and leave both choices, when its owner refuses to change network", async () => {
      relay(refusal);
      const { wallet } = await ready({ item: true, network, chainId: 1 });
      await confirm(FREE);
      const pays = await screen.findByTestId("shop-transfer-pays");
      wallet.failNext("wallet_switchEthereumChain", Object.assign(new Error("User rejected the request."), { code: 4001 }));
      await payTheFee(pays);
      expect(await within(pays).findByTestId("shop-transfer-pays-network")).toHaveTextContent("Your wallet didn't switch to Polygon, so nothing was sent.");
      expect(within(pays).getByRole("button", { name: "Pay the fee yourself" })).toBeEnabled();
      expect(within(pays).getByRole("button", { name: "Try again later" })).toBeEnabled();
      expect(wallet.sent).toHaveLength(0);
    });

    it("should not offer to pay for a transfer that the relay says would fail", async () => {
      relay(() => new Response(JSON.stringify({ ok: false, message: "reverted", code: "invalid_transaction", not_sent: true }), { status: 400 }));
      const { wallet } = await ready({ item: true, network });
      await confirm(FREE);
      expect(await screen.findByRole("alert")).toHaveTextContent("The transfer didn't go through. It can't be completed right now. Nothing was sent.");
      expect(screen.queryByTestId("shop-transfer-pays")).toBeNull();
      expect(wallet.sent).toHaveLength(0);
    });

    it("should keep an email account's own words for a transfer that the relay says would fail", async () => {
      relay(() => new Response(JSON.stringify({ ok: false, message: "reverted", code: "invalid_transaction", not_sent: true }), { status: 400 }));
      await ready({ item: true, network, managed: true });
      await confirm("There is no network fee.");
      expect(await screen.findByRole("alert")).toHaveTextContent("The transfer didn't go through. A transfer with no network fee isn't available right now. Nothing was sent.");
    });

    it("should never ask an email account to pay, nor send it to a wallet it doesn't have", async () => {
      relay(refusal);
      const { wallet } = await ready({ item: true, network, managed: true });
      await confirm("There is no network fee.");
      expect(await screen.findByRole("alert")).toHaveTextContent("The transfer didn't go through.");
      expect(screen.queryByTestId("shop-transfer-pays")).toBeNull();
      relay(() => Promise.reject(new TypeError("Failed to fetch")));
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      const transfer = await screen.findByRole("button", { name: "Transfer" });
      await waitFor(() => expect(transfer).toBeEnabled());
      fireEvent.click(transfer);
      expect(await screen.findByTestId("shop-transfer-unknown")).toHaveTextContent("Check whether it's still in My items before you try again.");
      expect(screen.getByRole("dialog", { name: /^Check your items/ })).toBeInTheDocument();
      expect(wallet.sent).toHaveLength(0);
    });

    it.each<[string, Error, string]>([
      ["its sign-in ends", Object.assign(new Error("ended"), { code: 4100 }), "Nothing was sent. Try again in a moment."],
      ["it signs for another account", new WalletAccountChangedError(), "Your sign-in changed before this was sent, so it wasn't. Try again."],
    ])("should tell an email account nothing of a wallet when %s", async (_when, error, text) => {
      const { wallet } = await ready({ item: true, network, managed: true });
      wallet.failNext("eth_signTypedData_v4", error);
      await confirm("There is no network fee.");
      expect(await screen.findByRole("alert")).toHaveTextContent(text);
      expect(wallet.sent).toHaveLength(0);
    });

    it.each<[string, boolean]>([
      ["changes", false],
      ["changes and comes back", true],
    ])("should post nothing when the account %s while the wallet signs", async (_what, back) => {
      const posts = vi.fn(refusal);
      relay(posts);
      const { wallet, signInAs } = await ready({ item: true, network });
      let sign: (() => void) | null = null;
      const ask = wallet.request.bind(wallet);
      wallet.request = async (request: { method: string; params?: unknown }) => {
        if (request.method === "eth_signTypedData_v4") await new Promise<void>((done) => (sign = done));
        return ask(request as never);
      };
      await confirm(FREE);
      await waitFor(() => expect(sign).not.toBeNull());
      signInAs(BOOK.reseller);
      if (back) signInAs(wallet.address);
      expect(screen.getByRole("dialog")).toHaveTextContent(back ? "Confirm the transfer in your wallet…" : "Finishing the last request…");
      sign!();
      if (back) expect(await screen.findByRole("alert")).toHaveTextContent("The transfer didn't go through.");
      else expect(await screen.findByTestId("shop-transfer-blocked")).toBeInTheDocument();
      expect([posts.mock.calls.length, wallet.sent.length]).toEqual([0, 0]);
    });

    it.each<[string, () => Response | Promise<Response>]>([
      ["no answer", () => Promise.reject(new TypeError("Failed to fetch"))],
      ["a refusal that may have landed", () => new Response(JSON.stringify({ ok: false, error: "relay_unknown", message: "User rejected the request." }), { status: 409 })],
    ])("should say that it can't tell after %s, with no way to send it again", async (_what, answer) => {
      relay(answer);
      const { wallet } = await ready({ item: true, network });
      await confirm(FREE);
      expect(await screen.findByTestId("shop-transfer-unknown")).toHaveTextContent("We couldn't tell whether the transfer of Neon Jacket went out.");
      expect(screen.queryByRole("button", { name: /try again|transfer|fee/i })).toBeNull();
      expect(wallet.sent).toHaveLength(0);
    });
  });

  describe("what is at the address", () => {
    /** `elsewhere`: what is at the address on the other chain; null when that chain doesn't answer. */
    const at = (code: Hex, refuses = false, elsewhere?: Hex | null): Parameters<typeof fakeChain>[0] => ({
      chainId: 1,
      code: { [TO]: code },
      ...(elsewhere === null ? {} : { elsewhere: elsewhere ? { [TO]: elsewhere } : {} }),
      contracts: {
        [BOOK.registrar.contract]: {
          abi: ERC721_ABI,
          answer: (fn) => {
            if (refuses && fn === "safeTransferFrom") throw new RpcError("execution reverted", 3);
            return undefined;
          },
        },
      },
    });
    const review = async (value = TO) => {
      fireEvent.change(await screen.findByPlaceholderText("0x..."), { target: { value } });
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      return screen.findByTestId("shop-transfer-confirm");
    };
    const transfer = () => screen.getByRole("button", { name: "Transfer" });

    it("should say nothing of an account, and let it go on", async () => {
      await ready({ network: at("0x") });
      await review();
      await waitFor(() => expect(transfer()).toBeEnabled());
      expect(screen.queryByTestId("shop-transfer-contract")).toBeNull();
      expect(screen.queryByTestId("shop-transfer-refuses")).toBeNull();
      expect(screen.queryByTestId("shop-transfer-other-chain-unread")).toBeNull();
    });

    it("should say that it is a contract before it can be confirmed, and let it go on", async () => {
      const { wallet } = await ready({ network: at("0x6001") });
      await review();
      // Not before what is there is known.
      expect(transfer()).toBeDisabled();
      expect(await screen.findByTestId("shop-transfer-contract")).toHaveTextContent("This address is a smart contract. Only send it if you know who controls it.");
      await waitFor(() => expect(transfer()).toBeEnabled());
      fireEvent.click(transfer());
      await screen.findByTestId("shop-transfer-done");
      expect(wallet.sent).toHaveLength(1);
    });

    it("should say that a contract is at the address on the other chain alone, and let it go on", async () => {
      const { wallet } = await ready({ network: at("0x", false, "0x6001") });
      await review();
      expect(await screen.findByTestId("shop-transfer-other-chain")).toHaveTextContent("This address is a contract on Polygon, but not on Ethereum. What you send to it on Ethereum can be lost.");
      expect(screen.getByTestId("shop-transfer-other-chain")).toHaveAttribute("role", "alert");
      expect(screen.queryByTestId("shop-transfer-other-chain-unread")).toBeNull();
      expect(screen.queryByTestId("shop-transfer-contract")).toBeNull();
      await waitFor(() => expect(transfer()).toBeEnabled());
      fireEvent.click(transfer());
      await screen.findByTestId("shop-transfer-done");
      expect(wallet.sent).toHaveLength(1);
    });

    it("should say when the other chain couldn't be read for an address with nothing here, and let it go on", async () => {
      const { wallet } = await ready({ network: at("0x", false, null) });
      await review();
      // Nothing is said while the address is still being read.
      expect(transfer()).toBeDisabled();
      expect(screen.queryByTestId("shop-transfer-other-chain-unread")).toBeNull();
      const unread = await screen.findByTestId("shop-transfer-other-chain-unread");
      expect(unread).toHaveTextContent("We couldn't check whether this address is a contract on Polygon. If it is, what you send to it on Ethereum can be lost.");
      // It may show after the review is on screen, and nothing is known to be wrong: told, not alerted.
      expect(unread).toHaveAttribute("role", "status");
      expect(screen.queryByTestId("shop-transfer-other-chain")).toBeNull();
      await waitFor(() => expect(transfer()).toBeEnabled());
      fireEvent.click(transfer());
      await screen.findByTestId("shop-transfer-done");
      expect(wallet.sent).toHaveLength(1);
    });

    it("should say nothing of an unread other chain for a contract that is here", async () => {
      await ready({ network: at("0x6001", false, null) });
      await review();
      expect(await screen.findByTestId("shop-transfer-contract")).toBeInTheDocument();
      expect(screen.queryByTestId("shop-transfer-other-chain-unread")).toBeNull();
    });

    it("should say nothing of the other chain for a contract that is here too", async () => {
      await ready({ network: at("0x6001", false, "0x6001") });
      await review();
      expect(await screen.findByTestId("shop-transfer-contract")).toBeInTheDocument();
      expect(screen.queryByTestId("shop-transfer-other-chain")).toBeNull();
    });

    it("should not let it be confirmed for one that can't receive it, and ask again for another address", async () => {
      const { wallet } = await ready({ network: at("0x6001", true) });
      await review();
      expect(await screen.findByTestId("shop-transfer-refuses")).toHaveTextContent("This address can't receive pepin.dcl.eth. Go back and enter another one.");
      expect(screen.queryByTestId("shop-transfer-contract")).toBeNull();
      expect(transfer()).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: "Back" }));
      expect(await screen.findByPlaceholderText("0x...")).toHaveValue(TO);
      expect(wallet.sent).toHaveLength(0);
    });

    it("should say that nothing was sent when it turns out that it can't receive it only once confirmed", async () => {
      let refuses = false;
      const network = at("0x6001");
      network.contracts![BOOK.registrar.contract]!.answer = (fn) => {
        if (refuses && fn === "safeTransferFrom") throw new RpcError("execution reverted", 3);
        return undefined;
      };
      const { wallet } = await ready({ network });
      await review();
      await waitFor(() => expect(transfer()).toBeEnabled());
      refuses = true;
      fireEvent.click(transfer());
      expect(await screen.findByRole("alert")).toHaveTextContent("That address can't receive pepin.dcl.eth. Nothing was sent.");
      expect(wallet.sent).toHaveLength(0);
    });

    it("should still warn of a contract when the calls didn't answer, and let it go on", async () => {
      const network = at("0x6001");
      network.contracts![BOOK.registrar.contract]!.answer = (fn) => {
        if (fn === "safeTransferFrom" || fn === "transferFrom") throw new RpcError("RPC eth_call answered 502", 502);
        return undefined;
      };
      await ready({ network });
      await review();
      expect(await screen.findByTestId("shop-transfer-contract")).toBeInTheDocument();
      await waitFor(() => expect(transfer()).toBeEnabled());
    });

    it("should still refuse one that can't receive it when its code didn't answer", async () => {
      const network = at("0x6001", true);
      delete network.code;
      const { wallet } = await ready({ network });
      await review();
      expect(await screen.findByTestId("shop-transfer-refuses")).toBeInTheDocument();
      expect(transfer()).toBeDisabled();
      expect(wallet.sent).toHaveLength(0);
    });

    it("should say that nothing was sent when the wallet switched accounts while the address was read", async () => {
      const { wallet } = await ready({ network: at("0x") });
      await review();
      await waitFor(() => expect(transfer()).toBeEnabled());
      const ask = wallet.request.bind(wallet);
      let asked = 0;
      wallet.request = async (request: { method: string; params?: unknown }) => (request.method === "eth_accounts" && asked++ > 0 ? [`0x${"6f".repeat(20)}`] : ask(request as never));
      fireEvent.click(transfer());
      expect(await screen.findByRole("alert")).toHaveTextContent("Your wallet switched to another account, so nothing was sent. Switch back to the account that owns pepin.dcl.eth and try again.");
      expect(wallet.sent).toHaveLength(0);
    });

    it("should ask nobody to sign when the wallet answers another account from the transfer's first read", async () => {
      const { wallet } = await ready({ network: at("0x") });
      await review();
      await waitFor(() => expect(transfer()).toBeEnabled());
      const ask = wallet.request.bind(wallet);
      wallet.request = async (request: { method: string; params?: unknown }) => (request.method === "eth_accounts" ? [`0x${"6f".repeat(20)}`] : ask(request as never));
      fireEvent.click(transfer());
      expect(await screen.findByRole("alert")).toHaveTextContent("Your wallet switched to another account, so nothing was sent. Switch back to the account that owns pepin.dcl.eth and try again.");
      expect([wallet.sent, wallet.signed]).toEqual([[], []]);
    });

    it("should ask to check an address whose capitals don't add up", async () => {
      await ready();
      fireEvent.change(await screen.findByPlaceholderText("0x..."), { target: { value: "0x5aAeb6053F3E84C9b9A09f33669435E7Ef1BeAed" } });
      expect(screen.getByText("Check this address: one of its characters looks mistyped.")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    });
  });

  it("should ask for the token's network before the address", async () => {
    await ready({ chainId: 137 });
    const blocked = await screen.findByTestId("shop-transfer-blocked");
    expect(blocked).toHaveTextContent("Your wallet is on Polygon. Transferring pepin.dcl.eth runs on Ethereum.");
    expect(screen.queryByPlaceholderText("0x...")).toBeNull();
    expect(within(blocked).getByTestId("token-dialog-switch")).toBeEnabled();
  });
});
