// @vitest-environment jsdom
import { revisionNow } from "@dcl/one-ui/apps/shop/checkout/chain/attempts";
import { subjectOf } from "@shop/checkout/chain/attempts";
import "../../test-setup";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { signInNow, useSignInTurns } from "@dcl/one-ui/apps/shop/checkout/sign-in-turn";
import { CHAIN } from "@shop/model/chain";
import { MetaTransactionError } from "../lib/metaTx";
import { READ_TIMEOUT_MS } from "@web-core/bounded";
import { WALLET_FEE_DEADLINE_MS } from "../lib/feeReading";
import { RpcError, setRpcTransport } from "../lib/rpc";
import { fakeChain } from "../testing";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { GaslessUnavailableError } from "@shop/checkout/chain/metatx";
import { payingOnly } from "../lib/paidCall";
import { payOffer, PayFeeAlert, PayFeeBody } from "./payFee";
import { payTheFee, readyToPay } from "./payFee.testing";

vi.mock("@dcl/one-ui/apps/shop/wallet-account", async (original) => ({ ...(await original<object>()), useShopWallet: () => session.now() }));
vi.mock("./kit", async (original) => ({ ...(await original<object>()), useShopProvider: () => session.provider, web3ProviderOf: () => session.provider }));

type Asked = { method: string; params?: unknown };
/** The sign-in of these tests, as it is when asked. */
const session = vi.hoisted(() => {
  const state = { account: "", provider: null as { request: (asked: Asked) => Promise<unknown> } | null, now: (): object => ({ account: state.account, now: state.now }) };
  return state;
});
const wallet = (request: (asked: Asked) => Promise<unknown> = async ({ method }) => (method === "eth_chainId" ? "0x89" : null)) => ({ request: vi.fn(request) });

const call = { chainId: CHAIN.POLYGON, from: `0x${"b0".repeat(20)}`, to: `0x${"c0".repeat(20)}`, data: "0x12" as const };
const refused = (code: string) => payOffer(new MetaTransactionError("no", code, 503, true, { error: code }, true, undefined, call))!;
const LEARN_MORE = "https://docs.decentraland.org/blockchain-integration/blockchain-integration/transactions-in-polygon";
const learnMore = () => screen.getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href"), link.getAttribute("target")]);
let restore: () => void = () => {};
const onFails = vi.fn();
const [onEnds, send] = [vi.fn(), vi.fn()];
beforeEach(() => {
  for (const spy of [onFails, onEnds, send]) spy.mockClear();
  Object.assign(session, { account: call.from, provider: wallet() });
});
afterEach(() => {
  restore();
  focusManager.setFocused(undefined);
  vi.useRealTimers();
});

function open(code: string, fee?: { gas?: bigint; fails?: boolean; balance?: bigint }, Kind: "body" | "alert" = "body") {
  restore = fakeChain({ fee });
  const props = { testId: "pays", chainId: CHAIN.POLYGON, offer: refused(code), unavailable: "It isn't available right now, and nothing was sent.", onLater: () => {}, onFails, onEnds, send };
  const page = (offer = props.offer) => (
    <QueryClientProvider client={client}>
      {Kind === "body" ? <PayFeeBody {...props} offer={offer} after={<p>One step only.</p>}>an item</PayFeeBody> : <PayFeeAlert {...props} offer={offer} after="One step only." />}
    </QueryClientProvider>
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(page());
  return { offer: props.offer, again: (offer?: typeof props.offer) => view.rerender(page(offer)) };
}
const names = () => screen.getAllByRole("button").map((button) => button.textContent);

describe.each(["body", "alert"] as const)("the choice to pay the fee, in a %s", (kind) => {
  it("asks once the fee is read, and says it with the balance", async () => {
    open("high_congestion", {}, kind);
    expect(screen.getByRole("button", { name: "Pay the fee yourself" })).toBeDisabled();
    await waitFor(() => expect(screen.getByRole("button", { name: "Pay the fee yourself" })).toBeEnabled());
    expect(screen.getByTestId("pays-fee")).toHaveTextContent(kind === "body" ? "About 0.01 POL · you have 1" : "Network fee: about 0.01 POL · you have 1");
    expect(screen.getByText(/One step only\./)).toBeInTheDocument();
    expect(names()).toEqual(["Try again later", "Pay the fee yourself"]);
    expect(learnMore()).toEqual([[expect.stringMatching(/^Learn more/), LEARN_MORE, "_blank"]]);
    expect(screen.getByRole("alert")).toContainElement(screen.getByRole("link"));
  });

  it.each([
    ["high_congestion", "Network fees on Polygon are very high right now, so we can't cover this one. Nothing was sent. Try again later."],
    ["relay_disabled", "We can't cover the network fee right now, and nothing was sent. Try again later."],
    ["sale_price_too_low", "This is priced too low for us to cover the network fee. You need about 0.01 POL on Polygon."],
    ["relay_call_too_large", "This is too large for us to cover the network fee. You need about 0.01 POL on Polygon."],
  ])("offers nothing to pay to a wallet short of POL after %s", async (code, says) => {
    open(code, { balance: 5n * 10n ** 15n }, kind);
    await waitFor(() => expect(names()).toEqual(["Close"]));
    expect(screen.getByRole("alert")).toHaveTextContent(says);
    expect(screen.getByTestId("pays-fee")).toHaveTextContent(/about 0\.01 POL · you have 0\.005/i);
    expect(screen.queryByText(/One step only\./)).toBeNull();
    expect(learnMore()).toEqual([[expect.stringMatching(/^Learn more/), LEARN_MORE, "_blank"]]);
    // The button that paid is gone: the focus is on the one that is left.
    expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
  });

  it("still asks when the fee can't be told", async () => {
    open("high_congestion", undefined, kind);
    expect(await screen.findByText(/We couldn't work out the network fee/)).toBeInTheDocument();
    expect(names()).toEqual(["Try again later", "Pay the fee yourself"]);
    expect(screen.getByRole("button", { name: "Pay the fee yourself" })).toBeEnabled();
  });

  it.each<[string, string, unknown, number]>([
    ["moves to another account", "accountsChanged", [`0x${"e".repeat(40)}`], 1],
    ["locks", "accountsChanged", [], 1],
    ["disconnects", "disconnect", { code: 4900 }, 1],
    ["says the same account", "accountsChanged", [call.from.toUpperCase().replace("0X", "0x")], 0],
    ["reconnects on its own", "disconnect", { code: 1013 }, 0],
  ])("is put away once the wallet %s, even if it is back since", async (_what, event, says, ends) => {
    const listeners = new Map<string, (value: unknown) => void>();
    Object.assign(session, { provider: { ...wallet(), on: (name: string, listener: (value: unknown) => void) => void listeners.set(name, listener), removeListener: () => {} } });
    open("high_congestion", {}, kind);
    await readyToPay();
    act(() => listeners.get(event)!(says));
    act(() => listeners.get("accountsChanged")!([call.from]));
    expect(onEnds).toHaveBeenCalledTimes(ends);
    expect(screen.queryAllByRole("button", { name: "Pay the fee yourself" })).toHaveLength(1 - ends);
    expect(send).not.toHaveBeenCalled();
  });

  it("hands over a call that the network would reject, as the relay's word that it would", async () => {
    open("high_congestion", { fails: true }, kind);
    await waitFor(() => expect(onFails).toHaveBeenCalledTimes(1), { timeout: 4_500 });
    expect(onFails.mock.calls[0]![0]).toMatchObject({ code: "invalid_transaction", notSent: true });
    expect(payOffer(onFails.mock.calls[0]![0])).toBeNull();
    expect(screen.getByRole("button", { name: "Pay the fee yourself" })).toBeDisabled();
  });

  it("asks again by itself once the wallet has enough", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fee = { balance: 1n };
    open("high_congestion", fee, kind);
    await waitFor(() => expect(names()).toEqual(["Close"]));
    fee.balance = 10n ** 18n;
    await act(async () => vi.advanceTimersByTimeAsync(15_100));
    await waitFor(() => expect(names()).toEqual(["Try again later", "Pay the fee yourself"]));
  });

  it.each<[string, () => void]>([
    ["another account", () => void (session.account = `0x${"d0".repeat(20)}`)],
    ["another sign-in of the same account", () => void (session.provider = wallet())],
    ["no wallet, as an email account", () => void (session.provider = null)],
  ])("goes, and hands the action back, once there is %s", async (_, change) => {
    const { again } = open("high_congestion", {}, kind);
    await readyToPay();
    change();
    again();
    expect(onEnds).toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Pay the fee yourself" })).toBeNull();
  });

  it("says how to change network without the link, which doesn't help there", async () => {
    session.provider = wallet(async ({ method }) => {
      if (method === "wallet_switchEthereumChain") throw Object.assign(new Error("User rejected the request."), { code: 4001 });
      return method === "eth_chainId" ? "0x1" : null;
    });
    open("high_congestion", {}, kind);
    await payTheFee();
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Your wallet didn't switch to Polygon"));
    expect(screen.queryByRole("link")).toBeNull();
  });

  describe("while the wallet moves to Polygon", () => {
    async function switching(fee: { balance?: bigint; fails?: boolean } = {}) {
      let moved = () => {};
      let chain = "0x1";
      session.provider = wallet(async ({ method }) => {
        if (method === "wallet_switchEthereumChain") await new Promise<void>((done) => (moved = done)).then(() => (chain = "0x89"));
        return method === "eth_chainId" ? chain : null;
      });
      const page = open("high_congestion", fee, kind);
      await payTheFee();
      await screen.findByRole("button", { name: "Switching to Polygon…" });
      return { ...page, move: () => act(async () => moved()) };
    }

    it("sends once it is there", async () => {
      const { move } = await switching();
      await move();
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    });

    it("sends from that press though the page drew the same refusal again meanwhile", async () => {
      const { again, offer, move } = await switching();
      again({ ...offer });
      await move();
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    });

    it("sends nothing when another refusal took its place", async () => {
      const { again, offer, move } = await switching();
      again({ ...offer, call: { ...offer.call } });
      await move();
      expect(send).not.toHaveBeenCalled();
    });

    it("sends nothing when the same account signed in again", async () => {
      const { again, move } = await switching();
      session.provider = wallet();
      again();
      await move();
      expect(send).not.toHaveBeenCalled();
    });

    it("sends nothing when the balance fell short", async () => {
      const fee = { balance: 10n ** 18n };
      const { move } = await switching(fee);
      fee.balance = 1n;
      // The wallet's window took the focus, and gives it back.
      act(() => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await waitFor(() => expect(names()).toEqual(["Close"]));
      await move();
      expect(send).not.toHaveBeenCalled();
    });
  });
});

describe("a call the network rejects, read slowly", () => {
  it("is never one to pay for, though the reads outlast the fee's deadline", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let estimates = 0;
    restore = setRpcTransport(async (_chain, method) => {
      if (method === "eth_estimateGas") {
        // The first says no; the next ones never answer.
        if (++estimates > 1) return new Promise(() => {});
        throw new RpcError("execution reverted", 3);
      }
      return { eth_blockNumber: "0x64", eth_getCode: "0x", eth_getBalance: "0xde0b6b3a7640000", eth_feeHistory: { baseFeePerGas: ["0x1"] }, eth_maxPriorityFeePerGas: "0x1" }[method];
    });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <PayFeeBody testId="pays" chainId={CHAIN.POLYGON} offer={refused("high_congestion")} unavailable="" onLater={() => {}} onFails={onFails} onEnds={onEnds} send={send}>
          an item
        </PayFeeBody>
      </QueryClientProvider>,
    );
    await act(() => vi.advanceTimersByTimeAsync(WALLET_FEE_DEADLINE_MS + 1_000));
    expect(screen.getByRole("button", { name: "Pay the fee yourself" })).toBeDisabled();
    await act(() => vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS + 1_000));
    expect(screen.getByRole("button", { name: "Pay the fee yourself" })).toBeDisabled();
    expect(onFails).toHaveBeenCalledTimes(1);
  });
});

describe("another sign-in than the one that asked", () => {
  const offered = (signIn: number) => ({ ...refused("high_congestion"), call: { ...call, signIn } });
  const choice = (signIn: number) => {
    restore = fakeChain({ fee: {} });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><PayFeeBody testId="pays" chainId={CHAIN.POLYGON} offer={offered(signIn)} unavailable="No." onLater={() => {}} onFails={onFails} onEnds={onEnds} send={send}>an item</PayFeeBody></QueryClientProvider>);
  };
  function SignIn({ provider }: { provider: object }) {
    useSignInTurns(call.from, provider);
    return null;
  }

  it("never gets the choice, though the same account is back", async () => {
    const [first, second] = [{}, {}];
    const view = render(<SignIn provider={first} />);
    const asked = signInNow();
    view.rerender(<SignIn provider={second} />);
    view.rerender(<SignIn provider={first} />);
    choice(asked);
    expect(onEnds).toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("sends nothing when the sign-in goes and comes back while the wallet switches", async () => {
    const [first, second] = [{}, {}];
    const view = render(<SignIn provider={first} />);
    let chain = "0x1";
    let moved = () => {};
    session.provider = wallet(async ({ method }) => {
      if (method === "eth_chainId") return chain;
      await new Promise<void>((done) => (moved = done));
      chain = "0x89";
      return null;
    });
    choice(signInNow());
    await payTheFee();
    view.rerender(<SignIn provider={second} />);
    view.rerender(<SignIn provider={first} />);
    await act(async () => moved());
    expect(send).not.toHaveBeenCalled();
  });
});

describe("another request for the same thing since the refusal", () => {
  const subject = `dcl-shop-attempt-revision:v1:${subjectOf(call)}`;
  const choice = () => {
    restore = fakeChain({ fee: {} });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><PayFeeBody testId="pays" chainId={CHAIN.POLYGON} offer={{ ...refused("high_congestion"), call: { ...call, revision: revisionNow(call) } }} unavailable="No." onLater={() => {}} onFails={onFails} onEnds={onEnds} send={send}>an item</PayFeeBody></QueryClientProvider>);
  };

  it("puts the choice away on the press, before the wallet is asked for its network", async () => {
    const provider = wallet(async ({ method }) => (method === "eth_chainId" ? "0x1" : null));
    session.provider = provider;
    choice();
    const pay = await screen.findByRole("button", { name: "Pay the fee yourself" });
    await waitFor(() => expect(pay).toBeEnabled());
    localStorage.setItem(subject, "other");
    await act(async () => fireEvent.click(pay));
    expect(onEnds).toHaveBeenCalled();
    expect(provider.request.mock.calls.map(([{ method }]) => method)).not.toContain("wallet_switchEthereumChain");
    expect(send).not.toHaveBeenCalled();
  });

  it("sends nothing when it was made while the wallet switched", async () => {
    let chain = "0x1";
    let moved = () => {};
    let asked = false;
    session.provider = wallet(async ({ method }) => {
      if (method === "eth_chainId") return chain;
      asked = true;
      await new Promise<void>((done) => (moved = done));
      chain = "0x89";
      return null;
    });
    choice();
    await payTheFee();
    await waitFor(() => expect(asked).toBe(true));
    localStorage.setItem(subject, "other");
    await act(async () => moved());
    await waitFor(() => expect(onEnds).toHaveBeenCalled());
    expect(send).not.toHaveBeenCalled();
  });
});

describe("the wallet that pays", () => {
  const tx = { from: call.from, to: call.to, data: call.data };
  const ask = (provider: Eip1193Provider, over: object = {}) => provider.request({ method: "eth_sendTransaction", params: [{ ...tx, ...over }] });

  it("sends the call that was turned down, and no other", async () => {
    const provider = wallet();
    const paying = payingOnly(provider, call, () => true);
    for (const over of [{ data: "0x13" }, { to: call.from }, { from: call.to }, { value: "0x1" }]) await expect(ask(paying, over)).rejects.toThrow("This can't be done right now, and nothing was sent. Try again later.");
    expect(provider.request.mock.calls.map(([{ method }]) => method)).not.toContain("eth_sendTransaction");
    await ask(paying);
    expect(provider.request).toHaveBeenLastCalledWith({ method: "eth_sendTransaction", params: [tx] });
  });

  it("sends nothing on another network, nor under another sign-in", async () => {
    const elsewhere = wallet(async () => "0x1");
    await expect(ask(payingOnly(elsewhere, call, () => true))).rejects.toThrow("nothing was sent");
    const provider = wallet();
    const paying = payingOnly(provider, call, () => false);
    await expect(ask(paying)).rejects.toThrow("Your sign-in changed before this was sent, so it wasn't. Try again.");
    // What was sent is still looked up.
    await paying.request({ method: "eth_getTransactionByHash", params: ["0x1"] });
    expect([elsewhere, provider].flatMap(({ request }) => request.mock.calls.map(([{ method }]) => method))).not.toContain("eth_sendTransaction");
  });
});

describe("what the shared relay client turned down", () => {
  const refusedAs = (reason: GaslessUnavailableError["reason"], detail?: string) => Object.assign(new GaslessUnavailableError("no", reason, { error: "invalid_transaction" }), { call, detail });

  it("isn't paid for when the relay was never asked", () => {
    for (const reason of ["disabled", "contract-account", "signing-failed"] as const) expect(payOffer(refusedAs(reason))).toBeNull();
  });

  it("is paid for when only the signed nonce went stale, not when the call would fail", () => {
    expect(payOffer(refusedAs("relayer-rejected", "stale_meta_transaction_nonce"))).toMatchObject({ call });
    expect(payOffer(refusedAs("relayer-rejected"))).toBeNull();
  });
});

it.each(["body", "alert"] as const)("says that paying may cost twice, inside the notice, over a try that may still go through: %s", async (kind) => {
  const { offer, again } = open("high_congestion", { gas: 21_000n, balance: 10n ** 18n }, kind);
  expect(screen.getByRole("alert")).toHaveTextContent("Nothing was sent.");
  again({ ...offer, call: { ...offer.call, exit: { call: "0x1", open: ["1"], revision: "r" } } });
  const notice = await screen.findByRole("alert");
  expect(notice).toHaveTextContent(/so we can't cover this one\. Nothing new was sent\. .* If your last try also goes through, you may pay the network fee twice\./);
  expect(notice).toContainElement(screen.getByRole("link", { name: /^Learn more/ }));
});
