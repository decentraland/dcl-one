// @vitest-environment jsdom
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { decodeFunctionData, type Hex } from "viem";
import { MemoryRouter } from "react-router";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import type { ShopWalletHost } from "@dcl/one-ui/apps/shop/session";
import { setShopClient } from "@shop/api/document-client";
import { ERC721_ABI } from "@shop/market/lib/contracts";
import { BOOK } from "@shop/payment/fixtures";
import { nftRow } from "../fixtures";
import { fakeChain, fakeShop, fakeWallet, noWait } from "../testing";
import { TransferDialog } from "./TransferDialog";

const TO = `0x${"c3".repeat(20)}`;
const HASH = `0x${"1".padStart(64, "0")}`;
const all = { has: () => true } as unknown as Set<string>;

/** A NAME on Ethereum, which the wallet sends itself, up to the last confirmation. */
async function ready({ chainId = 1, network = {} }: { chainId?: number; network?: Parameters<typeof fakeChain>[0] } = {}) {
  const wallet = fakeWallet({ chainId });
  onTestFinished(fakeChain(network));
  const token = nftRow({ tokenId: "66", name: "pepin", category: "ens", owner: wallet.address });
  setShopClient(fakeShop([{ method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [token], total: 1 } }) }], { signer: wallet.address }).client);
  onTestFinished(() => setShopClient(null));
  const onClose = vi.fn();
  const host: ShopWalletHost = {
    identity: { signer: wallet.address, ephemeral: { address: "0x0000000000000000000000000000000000000001", privateKey: `0x${"11".repeat(32)}` }, expiration: new Date(Date.now() + 3_600_000).toISOString(), authChain: [] },
    walletKind: "web3",
    provider: () => wallet,
  };
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <ShopWalletProvider host={host}>
          <TransferDialog contractAddress={BOOK.registrar.contract} tokenId="66" onClose={onClose} wait={noWait} />
        </ShopWalletProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { wallet, onClose };
}
async function confirm() {
  fireEvent.change(await screen.findByPlaceholderText("0x..."), { target: { value: `  ${TO.toUpperCase().replace("0X", "0x")} ` } });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  const review = await screen.findByTestId("shop-transfer-confirm");
  expect(review).toHaveTextContent("Your wallet pays the network fee on Ethereum.");
  fireEvent.click(within(review).getByRole("button", { name: "Transfer" }));
}

describe("TransferDialog", () => {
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
    expect([wallet.sent[0]!.to.toLowerCase(), call.functionName, String(call.args![1]).toLowerCase(), call.args![2]]).toEqual([BOOK.registrar.contract.toLowerCase(), "transferFrom", TO, 66n]);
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
    expect(await screen.findByRole("alert")).toHaveTextContent("You cancelled the request in your wallet. Nothing was sent.");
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
    expect(await screen.findByTestId("shop-transfer-unknown")).toHaveTextContent("We couldn't tell whether the transfer of pepin.dcl.eth went out.");
    expect(screen.queryByRole("button", { name: /try again|transfer/i })).toBeNull();
  });

  it("should say which coin is short for the fee, with nothing sent", async () => {
    const { wallet } = await ready();
    wallet.failNext("eth_sendTransaction", Object.assign(new Error("insufficient funds for gas * price + value"), { code: -32000 }));
    await confirm();
    expect(await screen.findByRole("alert")).toHaveTextContent("You don't have enough ETH for the network fee. Nothing was sent.");
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
  });

  it("should ask for the token's network before the address", async () => {
    await ready({ chainId: 137 });
    const blocked = await screen.findByTestId("shop-transfer-blocked");
    expect(blocked).toHaveTextContent("Your wallet is on Polygon. Transferring pepin.dcl.eth runs on Ethereum.");
    expect(screen.queryByPlaceholderText("0x...")).toBeNull();
    expect(within(blocked).getByTestId("token-dialog-switch")).toBeEnabled();
  });
});
