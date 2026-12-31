// @vitest-environment jsdom
// What the settings page sends, and when: a permission turned off once, whichever tab, row or node answers.
import "../test-setup";
import { focusManager, onlineManager, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { CHAIN } from "@shop/model/chain";
import { BOOK } from "@shop/payment/fixtures";
import { requireContracts } from "@/data/lib/shop/checkout/chain/contracts";
import { encodeFunctionData } from "viem";
import { inTurn } from "@dcl/one-ui/apps/shop/checkout/chain/attempts";
import { freshReview } from "@dcl/one-ui/apps/shop/checkout/fresh-review";
import { deployedOffChainMarketplaces, ERC20_ABI, manaToken } from "@shop/market/lib/contracts";
import { permissionKeys } from "@/data/lib/shop/checkout/permissions";
import { keepSentPermission, sentPermission } from "@/data/lib/shop/checkout/permissionSends";
import { relayedApproval } from "@dcl/one-ui/apps/shop/checkout/fakes";
import { createDemo, demoIdentity, DemoShell, type DemoScenario } from "./demo";
import { readyToPay } from "../market/components/payFee.testing";
import SettingsPage from "./SettingsPage";
import { fakeChain } from "../market/testing";

type Demo = ReturnType<typeof createDemo>;

const BIDS = requireContracts(CHAIN.ETHEREUM).bids!.address;
const RENTALS = requireContracts(CHAIN.ETHEREUM).rentals!.address;
const MARKET = "0xe38ef22abe871513555cba89adfe45ab4f548ada";
const STORE = requireContracts(CHAIN.POLYGON).collectionStore!.address;
const OLDER_MARKET = deployedOffChainMarketplaces(CHAIN.POLYGON).find(({ address }) => address.toLowerCase() !== MARKET)!.address;
const OFFERS = /Decentraland Offers on Ethereum/;
const V3 = /Marketplace V3 on Polygon/i;
const UNKNOWN = "We couldn't tell whether this was turned off. Wait a few minutes, then reload this page to check.";
const ANOTHER = "Another permission is still being turned off. Wait a few minutes, then try again.";
const RETRY = "That didn't go through. Try again.";
const NOTHING = "Nothing is on for your MANA or the items you have.";
const PAY = /^Pay the fee yourself$/;
const HASH = `0x${"ab".repeat(32)}`;
const id = (chain: number, spender: string) => `mana:${chain}:${spender.toLowerCase()}`;

const allow = (demo: Demo, chain: number, spender: string, amount = 10n ** 30n) => demo.chain.allowances.set(`${chain}:${BOOK.buyer}:${spender.toLowerCase()}`, amount);
/** A permission over a collection: the demo's relay turns a MANA one off as soon as it is asked, whatever its receipt says. */
const COLLECTION = `items:137:${BOOK.collection.toLowerCase()}:${MARKET}`;
const HOLDS = { nfts: () => ({ data: [{ nft: { contractAddress: BOOK.collection, chainId: 137 } }], total: 1 }), sales: () => ({ data: [], total: 0 }) };
const approve = (demo: Demo) => demo.chain.approvals.set(`137:${BOOK.collection.toLowerCase()}:${BOOK.buyer}:${MARKET}`, true);
const page = (demo: Demo, first?: ReactNode) => render(<DemoShell demo={demo} path="/shop/settings">{first}<SettingsPage /></DemoShell>);
const button = (name: RegExp) => screen.findByRole("button", { name });
const press = async (target: HTMLElement) => act(async () => fireEvent.click(target));
const checked = () => waitFor(() => expect(screen.queryByText("Checking your permissions…")).toBeNull());
const later = (ms = 100) => act(async () => new Promise((done) => setTimeout(done, ms)));
const prompts = (demo: Demo) => demo.wallet.requests.filter(({ method }) => /sign|send/i.test(method)).length;
const lastSent = (demo: Demo) => [...demo.chain.transactions.keys()].at(-1)!;

function open(scenario: Partial<DemoScenario>, before: (demo: Demo) => void, first?: ReactNode) {
  const demo = createDemo({ session: "web3", handlers: { nfts: () => ({ data: [], total: 0 }), sales: () => ({ data: [], total: 0 }) }, ...scenario });
  // Unless a test says otherwise, the chain knows what was sent and nothing took its place.
  demo.chain.transactionSender = async () => ({ from: BOOK.buyer, nonce: 7n, chainId: 1 });
  demo.chain.minedTransactionCount = async () => 7n;
  before(demo);
  return { ...demo, view: page(demo, first) };
}

/** The site's queries are read again when the window gets the focus; the demo's aren't. */
function FocusRefetches() {
  const client = useQueryClient();
  client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, refetchOnWindowFocus: true } });
  return null;
}
const backInTheWindow = () =>
  act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });

afterEach(() => {
  focusManager.setFocused(undefined);
  vi.useRealTimers();
  localStorage.clear();
});

// What turning one off from the wallet costs is read from the Shop's own node, which the demo isn't.
let restoreChain: () => void;
beforeEach(() => void (restoreChain = fakeChain({ fee: {} })));
afterEach(() => restoreChain());

describe("one at a time", () => {
  it("asks the wallet in one tab: another tab waits for it, and sends nothing once it is off", async () => {
    const demo = open({ walletChainId: 1 }, (d) => allow(d, 1, BIDS));
    page(demo);
    const tabs = await waitFor(() => {
      const found = screen.getAllByRole("button", { name: OFFERS });
      expect(found).toHaveLength(2);
      return found;
    });
    demo.wallet.next = "hold";
    await press(tabs[0]!);
    await waitFor(() => expect(prompts(demo)).toBe(1));
    await press(tabs[1]!);
    await later();
    expect(prompts(demo)).toBe(1);
    expect(screen.getAllByText("Confirm it in your wallet")).toHaveLength(1);
    expect(screen.getAllByText("Turning it off…")).toHaveLength(1);
    await act(async () => demo.wallet.release());
    allow(demo, 1, BIDS, 0n);
    demo.chain.receipts.set(lastSent(demo), "success");
    await waitFor(() => expect(screen.getAllByText(NOTHING)).toHaveLength(2));
    expect(demo.wallet.sent).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("asks in another tab once the first one is declined", async () => {
    const demo = open({ walletChainId: 1 }, (d) => allow(d, 1, BIDS));
    page(demo);
    await waitFor(() => expect(screen.getAllByRole("button", { name: OFFERS })).toHaveLength(2));
    const tabs = screen.getAllByRole("button", { name: OFFERS });
    const request = demo.wallet.request.bind(demo.wallet);
    let decline: (() => void) | null = null;
    demo.wallet.request = (asked) =>
      asked.method === "eth_sendTransaction" && !decline
        ? new Promise((_, reject) => (decline = () => reject(Object.assign(new Error("User rejected the request."), { code: 4001 }))))
        : request(asked);
    await press(tabs[0]!);
    await waitFor(() => expect(decline).not.toBeNull());
    await press(tabs[1]!);
    await later();
    expect(demo.wallet.sent).toHaveLength(0);
    await act(async () => decline!());
    await waitFor(() => expect(demo.wallet.sent).toHaveLength(1));
    expect(await screen.findByText("You declined it in your wallet. It's still on.")).toBeInTheDocument();
  });

  it("asks for nothing when the page goes while it waits for another tab", async () => {
    const demo = open({ walletChainId: 1 }, (d) => allow(d, 1, BIDS));
    let release = () => {};
    const turn = `dcl:shop:permission-off:${BOOK.buyer.toLowerCase()}:${id(1, BIDS)}`;
    void demo.services.locks!.request(turn, () => new Promise<void>((done) => (release = done)));
    await press(await button(OFFERS));
    await later();
    cleanup();
    release();
    await later();
    expect(prompts(demo)).toBe(0);
  });

  it.each(["web3", "web2"] as const)("reads it again after its wait, and signs nothing for one that went off meanwhile (%s)", async (session) => {
    const demo = open({ session }, (d) => allow(d, 137, MARKET));
    let release = () => {};
    const turn = `dcl:shop:permission-off:${BOOK.buyer.toLowerCase()}:${requireContracts(CHAIN.POLYGON).mana.address.toLowerCase()}`;
    void demo.services.locks!.request(turn, () => new Promise<void>((done) => (release = done)));
    await press(await button(V3));
    await later();
    allow(demo, 137, MARKET, 0n);
    release();
    expect(await screen.findByText(NOTHING)).toBeInTheDocument();
    expect([prompts(demo), demo.relay.posts]).toEqual([0, []]);
  });

  it("signs a token's permissions on Polygon in order, for the relay runs one signature of them at a time", async () => {
    const demo = open({}, (d) => [MARKET, STORE].forEach((spender) => allow(d, 137, spender)));
    const [first, second] = [await button(V3), await button(/Decentraland Store on Polygon|Collection Store on Polygon/i)];
    demo.wallet.next = "hold";
    await press(first);
    await waitFor(() => expect(prompts(demo)).toBe(1));
    await press(second);
    await later();
    expect(prompts(demo)).toBe(1);
    await act(async () => demo.wallet.release());
    expect(await screen.findByText(NOTHING)).toBeInTheDocument();
    expect(demo.relay.posts.map((post) => relayedApproval(post)?.spender)).toEqual([MARKET, STORE.toLowerCase()]);
  });

  it("doesn't hold one on Ethereum back for another: the wallet orders its own", async () => {
    const demo = open({ walletChainId: 1 }, (d) => [BIDS, RENTALS].forEach((spender) => allow(d, 1, spender)));
    const [first, second] = [await button(OFFERS), await button(/Decentraland Rentals on Ethereum/)];
    demo.wallet.next = "hold";
    await press(first);
    await waitFor(() => expect(prompts(demo)).toBe(1));
    await press(second);
    await waitFor(() => expect(demo.wallet.sent).toHaveLength(1));
    expect(prompts(demo)).toBe(2);
  });

  it("still turns one off in a browser without Web Locks", async () => {
    const demo = open({}, (d) => (allow(d, 137, MARKET), (d.services.locks = null)));
    await press(await button(V3));
    expect(await screen.findByText(NOTHING)).toBeInTheDocument();
    expect(demo.relay.posts).toHaveLength(1);
  });
});

describe("a node that is behind", () => {
  /** Mined, and the node that answers has that block only after `behind` reads: until then "latest" there says it is on. */
  async function mined(behind: number) {
    const demo = open({ walletChainId: 1 }, (d) => {
      allow(d, 1, BIDS);
      const callAt = d.chain.callAt!.bind(d.chain);
      d.chain.callAt = async (...args) => {
        if (behind-- > 0) throw new Error("header not found");
        allow(d, 1, BIDS, 0n);
        return callAt(...args);
      };
    });
    await press(await button(OFFERS));
    await waitFor(() => expect(demo.wallet.sent).toHaveLength(1));
    demo.chain.receipts.set(lastSent(demo), "success");
    return demo;
  }

  it("is asked again until it has the block, and the row goes", async () => {
    const demo = await mined(2);
    expect(await screen.findByText(NOTHING)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(demo.wallet.sent).toHaveLength(1);
  });

  it("never makes it look still on: while it can't answer, the transaction is linked and no other is sent", async () => {
    const demo = await mined(Number.POSITIVE_INFINITY);
    expect(await screen.findByRole("alert")).toHaveTextContent(UNKNOWN);
    expect(screen.getByRole("link", { name: /^View transaction/ })).toHaveAttribute("href", expect.stringContaining(lastSent(demo)));
    expect(await button(OFFERS)).toHaveAttribute("aria-disabled", "true");
  });
});

/** What the node answers as of a block is off once the first one is mined; "latest" there still says it is on. */
function lagging(scenario: Partial<DemoScenario>, chain: number, spender: string) {
  const state = { mined: false, head: 1n, next: 1n };
  const demo = open(scenario, (d) => {
    allow(d, chain, spender);
    const callAt = d.chain.callAt!.bind(d.chain);
    d.chain.blockNumber = async () => state.head;
    d.chain.callAt = async (...args) => {
      allow(d, chain, spender, state.mined ? 0n : 10n ** 30n);
      const answer = await callAt(...args);
      allow(d, chain, spender);
      if (state.mined) state.head = state.next;
      return answer;
    };
  });
  return { ...demo, state };
}

describe("a tab that waited, once the first one turned it off, with a node that is behind", () => {
  /** Both tabs pressed, the first one's prompt open. */
  async function pressBoth(demo: Demo, name: RegExp) {
    page(demo);
    await waitFor(() => expect(screen.getAllByRole("button", { name })).toHaveLength(2));
    const tabs = screen.getAllByRole("button", { name });
    demo.wallet.next = "hold";
    await press(tabs[0]!);
    await waitFor(() => expect(prompts(demo)).toBe(1));
    await press(tabs[1]!);
    await later();
  }

  it("asks for nothing: it never reads the permission as it was before that block", async () => {
    const demo = lagging({ walletChainId: 1 }, 1, BIDS);
    await pressBoth(demo, OFFERS);
    demo.state.mined = true;
    await act(async () => demo.wallet.release());
    demo.chain.receipts.set(lastSent(demo), "success");
    await waitFor(() => expect(screen.getAllByText(NOTHING)).toHaveLength(2));
    expect([prompts(demo), demo.wallet.sent.length]).toEqual([1, 1]);
  });

  it("asks for nothing when no node gets to that block, and doesn't say it is still on", async () => {
    const demo = lagging({ walletChainId: 1 }, 1, BIDS);
    await pressBoth(demo, OFFERS);
    // The node the second tab asks is behind the one the first tab read it off from.
    Object.assign(demo.state, { mined: true, next: 0n });
    await act(async () => demo.wallet.release());
    demo.chain.receipts.set(lastSent(demo), "success");
    const alert = await screen.findByRole("alert", undefined, { timeout: 8_000 });
    expect(alert).toHaveTextContent(RETRY);
    expect(alert).not.toHaveTextContent(/still on/);
    expect(prompts(demo)).toBe(1);
  }, 20_000);
});

describe("a tab that still shows it on, pressed once another one is done", () => {
  it.each(["web3", "web2"] as const)("reads it first, at the block where that one ended, and signs nothing (%s)", async (session) => {
    const demo = lagging({ session }, 137, MARKET);
    page(demo);
    await waitFor(() => expect(screen.getAllByRole("button", { name: V3 })).toHaveLength(2));
    const tabs = screen.getAllByRole("button", { name: V3 });
    demo.state.mined = true;
    await press(tabs[0]!);
    expect(await screen.findByText(NOTHING)).toBeInTheDocument();
    await later();
    expect([sentPermission(BOOK.buyer, id(137, MARKET)), demo.relay.posts.length]).toEqual([null, 1]);
    const asked = prompts(demo);
    await press(tabs[1]!);
    await waitFor(() => expect(screen.getAllByText(NOTHING)).toHaveLength(2));
    expect([prompts(demo), demo.relay.posts.length, demo.wallet.sent]).toEqual([asked, 1, []]);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("a transaction the network rejected because another one had turned it off", () => {
  /** Off as of the block of the rejected one, and the node that answers "latest" doesn't have that block yet. */
  const offSince = (off: (demo: Demo) => void) => (d: Demo) => {
    const callAt = d.chain.callAt!.bind(d.chain);
    const before = d.chain.allowances.get(`1:${BOOK.buyer}:${BIDS}`);
    d.chain.callAt = async (...args) => {
      off(d);
      const answer = await callAt(...args);
      approve(d);
      if (before) allow(d, 1, BIDS);
      return answer;
    };
  };
  /** Every alert the page showed, however briefly. */
  function alerts() {
    const seen: string[] = [];
    const watch = new MutationObserver(() => document.querySelectorAll("[role=alert]").forEach((alert) => seen.push(alert.textContent!)));
    watch.observe(document.body, { childList: true, subtree: true, characterData: true });
    onTestFinished(() => watch.disconnect());
    return seen;
  }
  const collectionOff = (d: Demo) => void d.chain.approvals.clear();

  it("doesn't ask the wallet to pay for another one", async () => {
    const demo = open({ confirm: "reverted", handlers: HOLDS }, (d) => (approve(d), offSince(collectionOff)(d)));
    const seen = alerts();
    await press(await button(V3));
    expect(await screen.findByText(NOTHING)).toBeInTheDocument();
    expect([prompts(demo), demo.wallet.sent, demo.relay.posts.length, seen]).toEqual([1, [], 1, []]);
  });

  it("goes without a word about a failure from an email account", async () => {
    const demo = open({ session: "web2", confirm: "reverted", handlers: HOLDS }, (d) => (approve(d), offSince(collectionOff)(d)));
    const seen = alerts();
    await press(await button(V3));
    expect(await screen.findByText(NOTHING)).toBeInTheDocument();
    expect([demo.relay.posts.length, seen]).toEqual([1, []]);
  });

  it("goes without a word about a failure when the wallet had sent it", async () => {
    const demo = open({ walletChainId: 1 }, (d) => (allow(d, 1, BIDS), offSince((off) => allow(off, 1, BIDS, 0n))(d)));
    const seen = alerts();
    await press(await button(OFFERS));
    await waitFor(() => expect(demo.wallet.sent).toHaveLength(1));
    demo.chain.receipts.set(lastSent(demo), "reverted");
    expect(await screen.findByText(NOTHING)).toBeInTheDocument();
    expect(seen).toEqual([]);
  });
});

describe("what the relay sent", () => {
  it.each(["web3", "web2"] as const)("is found again after a reload, before its confirmation arrives (%s)", async (session) => {
    const demo = open({ session, confirm: "none", handlers: HOLDS }, approve);
    await press(await button(V3));
    await waitFor(() => expect(sentPermission(BOOK.buyer, COLLECTION)).not.toBeNull());
    cleanup();
    page(demo);
    expect(await screen.findByRole("alert")).toHaveTextContent(UNKNOWN);
    expect(screen.getByRole("link", { name: /^View transaction/ })).toHaveAttribute("href", expect.stringContaining(sentPermission(BOOK.buyer, COLLECTION)!.hash));
    const off = await button(V3);
    expect(off).toHaveAttribute("aria-disabled", "true");
    // Disabled in full, it would lose the focus.
    expect(off).not.toHaveAttribute("disabled");
    await press(off);
    await later();
    expect(demo.relay.posts).toHaveLength(1);
  });

  it.each(["web3", "web2"] as const)("holds back the token's other permissions after a reload, until the chain says how it ended (%s)", async (session) => {
    const demo = open({ session }, (d) => {
      [MARKET, STORE].forEach((spender) => allow(d, 137, spender));
      keepSentPermission(BOOK.buyer, id(137, STORE), HASH);
    });
    await press(await button(V3));
    // Nothing failed: it waits its turn, and isn't announced as an error.
    expect((await screen.findByText(ANOTHER)).closest("[role]")).toHaveAttribute("role", "status");
    expect([prompts(demo), demo.relay.posts, demo.wallet.sent]).toEqual([0, [], []]);
    allow(demo, 137, STORE, 0n);
    demo.chain.receipts.set(HASH, "success");
    await press(await button(V3));
    expect(await screen.findByText(NOTHING)).toBeInTheDocument();
    expect(demo.relay.posts.map((post) => relayedApproval(post)?.spender)).toEqual([MARKET]);
  });

  it("still can't say how an earlier press ended while another permission holds it back", async () => {
    const demo = open({ relay: "refuse" }, (d) => {
      [MARKET, STORE].forEach((spender) => allow(d, 137, spender));
      Object.assign(d.relay.state, { refuseEvidence: false, refuseStatus: 429, refuseBody: { code: "rate_limited" } });
    });
    await press(await button(V3));
    expect(await screen.findByRole("alert")).toHaveTextContent(UNKNOWN);
    keepSentPermission(BOOK.buyer, id(137, STORE), HASH);
    await waitFor(async () => expect(await button(V3)).not.toHaveAttribute("aria-disabled"));
    await press(await button(V3));
    // Its own row and the other's.
    await waitFor(() => expect(screen.getAllByText(UNKNOWN)).toHaveLength(2));
    expect([screen.queryByText(ANOTHER), prompts(demo), demo.relay.posts.length]).toEqual([null, 1, 1]);
  });

  it("goes on when the other permission's row goes while it is checked, for that one is off", async () => {
    let client!: QueryClient;
    const Client = () => ((client = useQueryClient()), null);
    const demo = open({}, (d) => {
      [MARKET, STORE].forEach((spender) => allow(d, 137, spender));
      keepSentPermission(BOOK.buyer, id(137, STORE), HASH);
      const receipt = d.chain.receipt.bind(d.chain);
      d.chain.receipt = (chain, hash, ...rest) => (hash === HASH ? new Promise(() => {}) : receipt(chain, hash, ...rest));
    }, <Client />);
    await press(await button(V3));
    expect(await screen.findByText("Turning it off…")).toBeInTheDocument();
    allow(demo, 137, STORE, 0n);
    await act(async () => void (await client.invalidateQueries({ queryKey: permissionKeys.state(BOOK.buyer, id(137, STORE)) })));
    expect(await screen.findByText(NOTHING)).toBeInTheDocument();
    expect(demo.relay.posts.map((post) => relayedApproval(post)?.spender)).toEqual([MARKET]);
  });

  it("isn't held back by another permission's transaction that the wallet sent itself, which takes no place in the relay's order", async () => {
    const demo = open({}, (d) => {
      [MARKET, STORE].forEach((spender) => allow(d, 137, spender));
      keepSentPermission(BOOK.buyer, id(137, STORE), HASH, true);
    });
    await press(await button(V3));
    await waitFor(() => expect(demo.relay.posts.map((post) => relayedApproval(post)?.spender)).toEqual([MARKET]));
    expect(screen.queryByText(ANOTHER)).toBeNull();
  });

  it.each([
    ["the relay sent it", { confirm: "none" }, undefined],
  ] as const)("keeps what the relay sent as the relay's (%s)", async (_when, scenario, fromWallet) => {
    open({ ...scenario, handlers: HOLDS }, approve);
    await press(await button(V3));
    await waitFor(() => expect(sentPermission(BOOK.buyer, COLLECTION)).not.toBeNull());
    expect(sentPermission(BOOK.buyer, COLLECTION)?.fromWallet).toBe(fromWallet);
  });

  it("holds back no other permission on Ethereum, where the wallet orders its own", async () => {
    const demo = open({ walletChainId: 1 }, (d) => {
      [BIDS, RENTALS].forEach((spender) => allow(d, 1, spender));
      keepSentPermission(BOOK.buyer, id(1, RENTALS), HASH);
    });
    await press(await button(OFFERS));
    await waitFor(() => expect(demo.wallet.sent).toHaveLength(1));
  });

  it("keeps what the wallet sent as its own, once its owner chose to pay the fee", async () => {
    open({ relay: "refuse", confirm: "none", handlers: HOLDS }, (d) => (approve(d), (d.relay.state.refuseBody = { error: "high_congestion" })));
    await press(await button(V3));
    await press(await readyToPay());
    await waitFor(() => expect(sentPermission(BOOK.buyer, COLLECTION)?.fromWallet).toBe(true));
  });

  it("never offers to pay for it once the network rejected the relay's", async () => {
    const demo = open({ confirm: "reverted", handlers: HOLDS }, approve);
    await press(await button(V3));
    expect(await screen.findByText(UNKNOWN)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: PAY })).toBeNull();
    expect([demo.relay.posts.length, demo.wallet.sent.length]).toEqual([1, 0]);
  });

  it("never offers to pay for it when the relay's answer was lost, nor once a later press is refused", async () => {
    const demo = open({ relay: "down", handlers: HOLDS }, approve);
    await press(await button(V3));
    expect(await screen.findByText(UNKNOWN)).toBeInTheDocument();
    demo.relay.state.mode = "refuse";
    demo.relay.state.refuseBody = { error: "high_congestion" };
    await press(await button(V3));
    await waitFor(() => expect(demo.relay.posts).toHaveLength(2));
    expect(await screen.findByText(UNKNOWN)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: PAY })).toBeNull();
    expect(demo.wallet.sent).toHaveLength(0);
  });

  it("is said to be on its way once signed: the wallet is asked for nothing by then", async () => {
    const demo = open({ confirm: "none", handlers: HOLDS }, approve);
    demo.wallet.next = "hold";
    await press(await button(V3));
    expect(await screen.findByText("Confirm it in your wallet")).toHaveAttribute("role", "status");
    await act(async () => demo.wallet.release());
    expect(await screen.findByText("Turning it off…")).toHaveAttribute("role", "status");
    expect(screen.queryByText("Confirm it in your wallet")).toBeNull();
  });

  it("isn't said to be declined in the wallet when the relay refused it in words of its own", async () => {
    // On another network the wallet can't send it instead, so the relay's refusal is what the row tells.
    const demo = open({ relay: "refuse", walletChainId: 137 }, (d) => allow(d, 137, MARKET));
    Object.assign(demo.relay.state, { refuseStatus: 400, refuseBody: { message: "Transaction canceled: it would fail" } });
    const chainNow = demo.wallet.request.bind(demo.wallet);
    demo.wallet.request = async (asked) => (asked.method === "eth_chainId" && demo.relay.posts.length ? "0x1" : chainNow(asked));
    await press(await button(V3));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(RETRY);
    expect(alert).not.toHaveTextContent(/declined|cancelled/);
    expect(demo.wallet.sent).toHaveLength(0);
  });

  it.each([
    ["network fees are very high", { error: "high_congestion" }, "Network fees on Polygon are very high right now, so we can't cover this one. Nothing was sent."],
    ["the relay is off", { error: "relay_disabled" }, "Turning this off with no network fee isn't available right now, and nothing was sent."],
    ["the account's fee-free quota is spent", { error: "quota_reached", quota: 30 }, "You've used all 30 fee-free transactions this account gets in 24 hours. Try again later. Nothing was sent."],
    ["the relay's shared limit is", { error: "relay_budget_spent" }, "The shared fee-free limit for this operation has been reached. Try again later. Nothing was sent."],
    ["the account gets no fee-free transactions", { error: "quota_reached", quota: 0 }, "Fee-free transactions are currently unavailable for this account. Nothing was sent."],
  ])("asks before the wallet pays the fee when %s, and moves it to Polygon first", async (_, refusal, said) => {
    const demo = open({ relay: "refuse", walletChainId: 1 }, (d) => (allow(d, 137, MARKET), (d.relay.state.refuseBody = refusal)));
    await press(await button(V3));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(`${said} You can wait, or send it now from your wallet and pay the network fee in POL.`);
    expect(demo.wallet.sent).toHaveLength(0);
    await press(await readyToPay());
    await waitFor(() => expect(demo.wallet.sent).toHaveLength(1));
    expect(demo.wallet.requests.map(({ method }) => method)).toContain("wallet_switchEthereumChain");
    expect(demo.relay.posts).toHaveLength(1);
  });

  it("says that it can't be completed once the network would reject it, and offers no fee to pay", async () => {
    restoreChain();
    restoreChain = fakeChain({ fee: { fails: true } });
    const demo = open({ relay: "refuse", walletChainId: 1 }, (d) => (allow(d, 137, MARKET), (d.relay.state.refuseBody = { error: "high_congestion" })));
    await press(await button(V3));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("That didn't go through. It can't be completed right now. Nothing was sent."), { timeout: 4_500 });
    expect(screen.queryByRole("button", { name: PAY })).toBeNull();
    expect(demo.wallet.sent).toHaveLength(0);
  });

  it("sends nothing when its owner tries again later, or the wallet doesn't move to Polygon", async () => {
    const demo = open({ relay: "refuse", walletChainId: 1 }, (d) => (allow(d, 137, MARKET), (d.relay.state.refuseBody = { error: "high_congestion" })));
    const answer = demo.wallet.request.bind(demo.wallet);
    demo.wallet.request = async (asked) => {
      if (asked.method === "wallet_switchEthereumChain") throw Object.assign(new Error("User rejected the request."), { code: 4001 });
      return answer(asked);
    };
    await press(await button(V3));
    await press(await readyToPay());
    expect(await screen.findByText(/Your wallet didn't switch to Polygon, so nothing was sent\./)).toBeInTheDocument();
    await press(await button(/^Try again later$/));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(demo.wallet.sent).toHaveLength(0);
  });

  it("puts the choice in the button's place, and gives it back with the focus once it closes", async () => {
    open({ relay: "refuse", walletChainId: 1 }, (d) => (allow(d, 137, MARKET), (d.relay.state.refuseBody = { error: "high_congestion" })));
    const turnOff = await button(V3);
    turnOff.focus();
    await press(turnOff);
    const later = await button(/^Try again later$/);
    expect(screen.queryByRole("button", { name: V3 })).toBeNull();
    // Never on a button of the choice: a second Enter would pick it.
    expect(document.activeElement).toBe(later.closest("li"));
    later.focus();
    await press(later);
    expect(await button(V3)).toHaveFocus();
  });

  it.each([
    ["a phone", true, ["Pay the fee yourself", "Try again later"]],
    ["a wider screen", false, ["Try again later", "Pay the fee yourself"]],
  ])("orders the two buttons on %s as the dialogs do", async (_, phone, order) => {
    vi.stubGlobal("matchMedia", (media: string) => ({ media, matches: phone && media === "(max-width: 767px)", addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null }));
    onTestFinished(() => void vi.unstubAllGlobals());
    open({ relay: "refuse", walletChainId: 1 }, (d) => (allow(d, 137, MARKET), (d.relay.state.refuseBody = { error: "high_congestion" })));
    await press(await button(V3));
    expect(within(await screen.findByRole("alert")).getAllByRole("button").map((b) => b.textContent)).toEqual(order);
  });

  it("offers no fee to pay when the wallet's signature failed, or the relay is off here", async () => {
    const demo = open({ walletChainId: 137 }, (d) => allow(d, 137, MARKET));
    demo.wallet.next = "fail";
    await press(await button(V3));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: PAY })).toBeNull();
    expect([demo.wallet.sent.length, demo.relay.posts.length]).toEqual([0, 0]);
  });

  it("offers it when only the signature's turn had passed", async () => {
    open({ relay: "refuse", walletChainId: 1 }, (d) => (allow(d, 137, MARKET), (d.relay.state.refuseBody = { error: "invalid_transaction", reason: "stale_meta_transaction_nonce" })));
    await press(await button(V3));
    expect(await button(PAY)).toBeInTheDocument();
  });

  it("never offers an email account to pay the fee", async () => {
    const demo = open({ session: "web2", relay: "refuse" }, (d) => (allow(d, 137, MARKET), (d.relay.state.refuseBody = { error: "high_congestion" })));
    await press(await button(V3));
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't turn this off right now. Try again later. It's still on.");
    expect(screen.queryByRole("button", { name: PAY })).toBeNull();
    expect(demo.wallet.sent).toHaveLength(0);
  });

  it("only says to wait when the relay asked for that", async () => {
    const demo = open({ relay: "refuse", walletChainId: 1 }, (d) => (allow(d, 137, MARKET), (d.relay.state.refuseBody = { error: "rate_limited" })));
    await press(await button(V3));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/^Too many fee-free requests/);
    expect(within(alert).queryByRole("button")).toBeNull();
    expect(demo.wallet.sent).toEqual([]);
  });
});

describe("a transaction the wallet replaced", () => {
  it("lets it be turned off again though the chain forgot the first one, once it knew who sent it", async () => {
    const demo = open({ walletChainId: 1 }, (d) => allow(d, 1, BIDS));
    await press(await button(OFFERS));
    await waitFor(() => expect(demo.wallet.sent).toHaveLength(1));
    cleanup();
    page(demo);
    await waitFor(() => expect(sentPermission(BOOK.buyer, id(1, BIDS))?.by).toEqual({ from: BOOK.buyer, nonce: "7" }));
    expect(await button(OFFERS)).toHaveAttribute("aria-disabled", "true");
    // Cancelled in the wallet.
    demo.chain.transactionSender = async () => null;
    demo.chain.minedTransactionCount = async () => 8n;
    cleanup();
    page(demo);
    await waitFor(async () => expect(await button(OFFERS)).not.toHaveAttribute("aria-disabled"));
    expect(sentPermission(BOOK.buyer, id(1, BIDS))).toBeNull();
  });

  it("isn't kept again when its wait runs out after the permission was found off", async () => {
    const demo = open({ walletChainId: 1 }, (d) => allow(d, 1, BIDS), <FocusRefetches />);
    await press(await button(OFFERS));
    await waitFor(() => expect(sentPermission(BOOK.buyer, id(1, BIDS))).not.toBeNull());
    allow(demo, 1, BIDS, 0n);
    await backInTheWindow();
    expect(await screen.findByText(NOTHING)).toBeInTheDocument();
    expect(sentPermission(BOOK.buyer, id(1, BIDS))).toBeNull();
    vi.setSystemTime(Date.now() + 600_000);
    await later(700);
    expect(sentPermission(BOOK.buyer, id(1, BIDS))).toBeNull();
  });
});

describe("what the wallet took without saying whether it sent it", () => {
  it("stops a press that was waiting in another tab, which can ask again with a new one", async () => {
    const demo = open({ walletChainId: 1 }, (d) => allow(d, 1, BIDS));
    page(demo);
    await waitFor(() => expect(screen.getAllByRole("button", { name: OFFERS })).toHaveLength(2));
    const tabs = screen.getAllByRole("button", { name: OFFERS });
    const request = demo.wallet.request.bind(demo.wallet);
    let lose: (() => void) | null = null;
    demo.wallet.request = (asked) => (asked.method === "eth_sendTransaction" && !lose ? new Promise((_, reject) => (lose = () => reject(new Error("The wallet was disconnected")))) : request(asked));
    await press(tabs[0]!);
    await waitFor(() => expect(lose).not.toBeNull());
    await press(tabs[1]!);
    await later();
    await act(async () => lose!());
    await waitFor(() => expect(screen.getAllByText(UNKNOWN)).toHaveLength(2));
    await waitFor(() => expect(screen.queryByText("Turning it off…")).toBeNull());
    expect(demo.wallet.sent).toHaveLength(0);
    await press(tabs[1]!);
    await waitFor(() => expect(demo.wallet.sent).toHaveLength(1));
  });
});

describe("without a connection, or the page", () => {
  const LATER = `0x${"ab".repeat(32)}`;

  it.each(["web3", "web2"] as const)("asks for nothing by itself when the connection it lost while it waited is back (%s)", async (session) => {
    onTestFinished(() => onlineManager.setOnline(true));
    const demo = open({ session }, (d) => allow(d, 137, MARKET));
    let release = () => {};
    const turn = `dcl:shop:permission-off:${BOOK.buyer.toLowerCase()}:${requireContracts(CHAIN.POLYGON).mana.address.toLowerCase()}`;
    void demo.services.locks!.request(turn, () => new Promise<void>((done) => (release = done)));
    await press(await button(V3));
    await later();
    onlineManager.setOnline(false);
    release();
    expect(await screen.findByRole("alert")).toHaveTextContent(RETRY);
    await act(async () => onlineManager.setOnline(true));
    await later();
    expect([prompts(demo), demo.relay.posts]).toEqual([0, []]);
  });

  it.each(["web3", "web2"] as const)("asks for nothing by itself when the connection went and came back during its wait (%s)", async (session) => {
    onTestFinished(() => onlineManager.setOnline(true));
    const demo = open({ session }, (d) => allow(d, 137, MARKET));
    let release = () => {};
    const turn = `dcl:shop:permission-off:${BOOK.buyer.toLowerCase()}:${requireContracts(CHAIN.POLYGON).mana.address.toLowerCase()}`;
    void demo.services.locks!.request(turn, () => new Promise<void>((done) => (release = done)));
    await press(await button(V3));
    await later();
    await act(async () => onlineManager.setOnline(false));
    await act(async () => onlineManager.setOnline(true));
    release();
    expect(await screen.findByRole("alert")).toHaveTextContent(RETRY);
    expect([prompts(demo), demo.relay.posts]).toEqual([0, []]);
  });

  it.each([
    ["web3", "right after the press"],
    ["web3", "after a wait"],
    ["web2", "right after the press"],
    ["web2", "after a wait"],
  ] as const)("signs nothing when the permission can't be read, and can be tried again (%s, %s)", async (session, when) => {
    const demo = open({ session }, (d) => allow(d, 137, MARKET));
    const target = await button(V3);
    await checked();
    let release = () => {};
    const turn = `dcl:shop:permission-off:${BOOK.buyer.toLowerCase()}:${requireContracts(CHAIN.POLYGON).mana.address.toLowerCase()}`;
    if (when === "after a wait") void demo.services.locks!.request(turn, () => new Promise<void>((done) => (release = done)));
    const reader = demo.services.reader!;
    const call = reader.call;
    reader.call = async () => Promise.reject(new Error("down"));
    await press(target);
    release();
    expect(await screen.findByRole("alert")).toHaveTextContent(RETRY);
    expect([prompts(demo), demo.relay.posts]).toEqual([0, []]);
    reader.call = call;
    await waitFor(() => expect(screen.queryByText("Turning it off…")).toBeNull());
    await press(target);
    expect(await screen.findByText(NOTHING)).toBeInTheDocument();
    expect(demo.relay.posts).toHaveLength(1);
  });

  it.each(["web3", "web2"] as const)("sends nothing when it goes while the one another tab sent is checked (%s)", async (session) => {
    onTestFinished(() => onlineManager.setOnline(true));
    const demo = open({ session }, (d) => allow(d, 137, MARKET));
    const target = await button(V3);
    await checked();
    keepSentPermission(BOOK.buyer, id(137, MARKET), LATER);
    demo.chain.receipts.set(LATER, "reverted");
    const callAt = demo.chain.callAt!.bind(demo.chain);
    demo.chain.callAt = async (...args) => (onlineManager.setOnline(false), callAt(...args));
    await press(target);
    expect(await screen.findByRole("alert")).toHaveTextContent(RETRY);
    expect([prompts(demo), demo.relay.posts]).toEqual([0, []]);
  });

  it.each(["web3", "web2"] as const)("asks for nothing by itself when the connection it lost while it checked the token's others is back (%s)", async (session) => {
    onTestFinished(() => onlineManager.setOnline(true));
    const demo = open({ session }, (d) => [MARKET, STORE, OLDER_MARKET].forEach((spender) => allow(d, 137, spender)));
    const target = await button(V3);
    await checked();
    // Another tab turned both off meanwhile.
    [STORE, OLDER_MARKET].forEach((spender, i) => {
      const hash = `0x${`${i + 1}f`.repeat(32)}`;
      keepSentPermission(BOOK.buyer, id(137, spender), hash);
      demo.chain.receipts.set(hash, "success");
      allow(demo, 137, spender, 0n);
    });
    const receipt = demo.chain.receipt.bind(demo.chain);
    // The connection goes during the first one's check.
    demo.chain.receipt = async (...args) => (onlineManager.setOnline(false), receipt(...args));
    await press(target);
    await later();
    demo.chain.receipt = receipt;
    await act(async () => onlineManager.setOnline(true));
    await later();
    expect([prompts(demo), demo.relay.posts]).toEqual([0, []]);
    expect(await screen.findByRole("alert")).toHaveTextContent(RETRY);
  });

  it.each([
    ["web3", RETRY],
    ["web2", "We couldn't turn this off right now. Try again later. It's still on."],
  ] as const)("asks for nothing by itself when the connection goes and comes back while the signature is prepared (%s)", async (session, said) => {
    onTestFinished(() => onlineManager.setOnline(true));
    const demo = open({ session }, (d) => allow(d, 137, MARKET));
    const target = await button(V3);
    await checked();
    const code = demo.chain.code.bind(demo.chain);
    demo.chain.code = async (...args) => (onlineManager.setOnline(false), onlineManager.setOnline(true), code(...args));
    await press(target);
    expect(await screen.findByRole("alert")).toHaveTextContent(said);
    expect([prompts(demo), demo.relay.posts]).toEqual([0, []]);
  });

  it("doesn't say it didn't go through when pressed offline after one that may have", async () => {
    onTestFinished(() => onlineManager.setOnline(true));
    const demo = open({ walletChainId: 1 }, (d) => allow(d, 1, BIDS));
    demo.wallet.next = "lost";
    await press(await button(OFFERS));
    expect(await screen.findByRole("alert")).toHaveTextContent(UNKNOWN);
    await waitFor(async () => expect(await button(OFFERS)).not.toHaveAttribute("aria-disabled"));
    onlineManager.setOnline(false);
    await press(await button(OFFERS));
    expect(await screen.findByRole("alert")).toHaveTextContent(UNKNOWN);
  });

  it("doesn't offer to switch networks, as if nothing were sent, after one that may have been", async () => {
    const demo = open({ walletChainId: 1 }, (d) => allow(d, 1, BIDS));
    demo.wallet.next = "lost";
    await press(await button(OFFERS));
    expect(await screen.findByRole("alert")).toHaveTextContent(UNKNOWN);
    await act(async () => void (await demo.wallet.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x89" }] })));
    await waitFor(async () => expect(await button(OFFERS)).not.toHaveAttribute("aria-disabled"));
    await press(await button(OFFERS));
    await later();
    expect(screen.getByRole("alert")).toHaveTextContent(UNKNOWN);
    expect(screen.queryByRole("button", { name: /^Switch to/ })).toBeNull();
  });

  it("asks for nothing when the page goes while the permission is read right before the wallet", async () => {
    const demo = open({ walletChainId: 1 }, (d) => allow(d, 1, BIDS));
    const target = await button(OFFERS);
    await checked();
    const reader = demo.services.reader!;
    const call = reader.call.bind(reader);
    let answer: (() => void) | null = null;
    reader.call = async (...args) => (await new Promise<void>((done) => (answer = done)), call(...args));
    await press(target);
    await waitFor(() => expect(answer).not.toBeNull());
    cleanup();
    answer!();
    await later();
    expect(prompts(demo)).toBe(0);
  });
});

describe("a row that goes", () => {
  const SAID = /^Turned off: Unlimited MANA, Decentraland Offers on Ethereum\.$/;

  it("is said to be turned off however the page found out, and leaves the focus where the user is", async () => {
    const demo = open({ walletChainId: 1 }, (d) => allow(d, 1, BIDS), <FocusRefetches />);
    await button(OFFERS);
    await checked();
    const elsewhere = screen.getByRole("button", { name: "Copy address" });
    elsewhere.focus();
    allow(demo, 1, BIDS, 0n);
    await backInTheWindow();
    expect(await screen.findByText(SAID)).toHaveAttribute("role", "status");
    expect(document.activeElement).toBe(elsewhere);
  });

  it("leaves the page where it is when nothing had the focus and nobody pressed it", async () => {
    const demo = open({ walletChainId: 1 }, (d) => allow(d, 1, BIDS), <FocusRefetches />);
    await button(OFFERS);
    await checked();
    allow(demo, 1, BIDS, 0n);
    await backInTheWindow();
    expect(await screen.findByText(SAID)).toBeInTheDocument();
    expect(document.activeElement).toBe(document.body);
  });

  it("leaves the page where it is when a press before had failed", async () => {
    const demo = open({ walletChainId: 1 }, (d) => allow(d, 1, BIDS), <FocusRefetches />);
    demo.wallet.next = "reject";
    await press(await button(OFFERS));
    await screen.findByText("You declined it in your wallet. It's still on.");
    allow(demo, 1, BIDS, 0n);
    await backInTheWindow();
    expect(await screen.findByText(SAID)).toBeInTheDocument();
    expect(document.activeElement).toBe(document.body);
  });

  it("gives the page the focus a press in it left nowhere", async () => {
    // As in Safari, where a click doesn't focus the button.
    const demo = open({}, (d) => allow(d, 137, MARKET));
    await press(await button(V3));
    expect(await screen.findByText(NOTHING)).toBeInTheDocument();
    expect(demo.relay.posts).toHaveLength(1);
    expect(document.activeElement).toHaveTextContent(/^You gave these permissions/);
  });

  it("gives the focus it had to the page", async () => {
    const demo = open({ walletChainId: 1 }, (d) => allow(d, 1, BIDS), <FocusRefetches />);
    (await button(OFFERS)).focus();
    await checked();
    allow(demo, 1, BIDS, 0n);
    await backInTheWindow();
    expect(await screen.findByText(SAID)).toBeInTheDocument();
    expect(document.activeElement).toHaveTextContent(/^You gave these permissions/);
  });

  it("is never said to be turned off because another account is shown", async () => {
    const demo = open({ walletChainId: 1 }, (d) => allow(d, 1, BIDS));
    const as = (account: string) => demo.view.rerender(<DemoShell demo={{ ...demo, host: { ...demo.host, identity: demoIdentity(account) } }} path="/shop/settings"><SettingsPage /></DemoShell>);
    // The other one's is known to be off by the time it is shown again.
    as(BOOK.creator);
    expect(await screen.findByText(NOTHING)).toBeInTheDocument();
    as(BOOK.buyer);
    await button(OFFERS);
    as(BOOK.creator);
    expect(await screen.findByText(NOTHING)).toBeInTheDocument();
    expect(screen.queryByText(/^Turned off/)).toBeNull();
  });
});

describe("the same account, signed in by email while its wallet was asked", () => {
  it.each(["answered", "failed"])("isn't told of that wallet, nor of how it %s", async (end) => {
    const demo = open({ relay: "refuse" }, (d) => (allow(d, 137, MARKET), (d.relay.state.refuseBody = { error: "high_congestion" })));
    await press(await button(V3));
    const asked = demo.wallet.request.bind(demo.wallet);
    let settle = () => {};
    demo.wallet.request = (what) =>
      what.method === "eth_sendTransaction"
        ? new Promise((done, fail) => (settle = () => (end === "failed" ? fail(new Error("insufficient funds for gas")) : done(HASH))))
        : asked(what);
    await press(await readyToPay());
    expect(await screen.findByText("Confirm it in your wallet")).toBeInTheDocument();
    demo.view.rerender(<DemoShell demo={{ ...demo, host: { ...demo.host, walletKind: "managed" } }} path="/shop/settings"><SettingsPage /></DemoShell>);
    await waitFor(() => expect(screen.queryByText("Confirm it in your wallet")).toBeNull());
    await act(async () => settle());
    await later();
    expect(document.body.textContent).not.toMatch(/your wallet|network fee|POL\b/);
  });
});

describe("an earlier request to turn it on that may still go through", () => {
  const MANA = manaToken(CHAIN.POLYGON).address;
  const NONCE = `${MANA.toLowerCase()}:${BOOK.buyer.toLowerCase()}`;
  const COMES_BACK = /^An earlier request to turn this on may still go through\. If you turn it off now, it could come back on/;
  const OFF = /^It's off now, but an earlier request to turn it on may still go through/;
  /** Asked for before, here or in another tab, and never answered: by the relay at the owner's first nonce, or by the wallet. */
  const earlier = (route: "relay" | "wallet" = "relay") =>
    inTurn(
      { chainId: CHAIN.POLYGON, from: BOOK.buyer, to: MANA, data: encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [MARKET, 5n] }) },
      route,
      { review: freshReview(), reads: { nonce: async () => 0n, over: async () => false } },
      async (turn) => void turn.open(route === "relay" ? 0n : undefined),
    );

  it("is said on its row before anything is pressed, and it is still turned off", async () => {
    await earlier("wallet");
    const demo = open({}, (d) => allow(d, 137, MARKET));
    expect(await screen.findByText(COMES_BACK)).toBeInTheDocument();
    expect(demo.relay.posts).toHaveLength(0);
    await press(await button(V3));
    // Off by now, it stays listed: the earlier one can turn it on again.
    expect(await screen.findByText(OFF)).toBeInTheDocument();
    expect(demo.relay.posts.map((post) => relayedApproval(post)?.amount)).toEqual([0n]);
    expect(screen.queryByText(NOTHING)).toBeNull();
    expect(screen.queryByRole("button", { name: V3 })).toBeNull();
  });

  it("found only on the press sends nothing, says it, and waits for another press", async () => {
    const demo = open({}, (d) => allow(d, 137, MARKET));
    await button(V3);
    await earlier("wallet");
    await press(await button(V3));
    expect(await screen.findByText(COMES_BACK)).toBeInTheDocument();
    expect([prompts(demo), demo.relay.posts.length]).toEqual([0, 0]);
    await press(await button(V3));
    await waitFor(() => expect(demo.relay.posts).toHaveLength(1));
  });

  it("that lands after it was turned off, even across a reload, shows it on again and signs nothing by itself", async () => {
    await earlier("wallet");
    const demo = open({}, (d) => allow(d, 137, MARKET), <FocusRefetches />);
    await press(await button(V3));
    expect(await screen.findByText(OFF)).toBeInTheDocument();
    cleanup();
    page(demo, <FocusRefetches />);
    expect(await screen.findByText(OFF)).toBeInTheDocument();
    const asked = prompts(demo);
    allow(demo, 137, MARKET, 5n);
    await backInTheWindow();
    expect(await button(V3)).toBeInTheDocument();
    expect([prompts(demo), demo.relay.posts.length]).toEqual([asked, 1]);
  });

  it("that can no longer run leaves nothing listed once it is off", async () => {
    await earlier();
    const demo = open({}, (d) => allow(d, 137, MARKET));
    await press(await button(V3));
    // Turning it off spent the nonce the earlier one signed.
    expect(demo.chain.nonces.get(NONCE)).toBe(1n);
    expect(await screen.findByText(NOTHING)).toBeInTheDocument();
  });

  it("offers no fee to pay while it is open", async () => {
    await earlier("wallet");
    const demo = open({ relay: "refuse", walletChainId: 1 }, (d) => (allow(d, 137, MARKET), (d.relay.state.refuseBody = { error: "high_congestion" })));
    await screen.findByText(COMES_BACK);
    await press(await button(V3));
    await waitFor(() => expect(demo.relay.posts.length).toBeGreaterThan(0));
    await later();
    expect(screen.queryByRole("button", { name: PAY })).toBeNull();
    expect(demo.wallet.sent).toHaveLength(0);
  });

  it("never mentions a wallet to an email account", async () => {
    await earlier();
    open({ session: "web2" }, (d) => allow(d, 137, MARKET));
    await screen.findByText(COMES_BACK);
    expect(document.body.textContent).not.toMatch(/wallet/i);
  });
});
