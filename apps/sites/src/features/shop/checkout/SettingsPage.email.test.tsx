// @vitest-environment jsdom
// An email account turning off the Marketplace's permission to sell a collection, from the settings page, with its real
// in-app signers: the thirdweb session's proxy and Magic's client. Only the chain, the relay, the proxy, Magic's frame and
// the collection factories are stand-ins.
import "../test-setup";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { decodeFunctionData, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const magic = vi.hoisted(() => ({ isLoggedIn: vi.fn(), request: vi.fn() }));
vi.mock("magic-sdk", () => ({
  Magic: class {
    user = { isLoggedIn: magic.isLoggedIn };
    rpcProvider = { request: magic.request };
  },
}));
vi.mock("@magic-ext/oauth2", () => ({ OAuthExtension: class {} }));

import { markMagicSession } from "@/data/lib/auth/magic-session";
import { managedTypedDataCheck } from "@/data/lib/auth/managed-typed-data";
import { managedShopProvider } from "@/data/lib/auth/shop-wallet";
import { recordSignIn } from "@/data/lib/auth/signin-kind";
import { setThirdwebSession } from "@/data/lib/auth/thirdweb";
import { WalletError } from "@/data/lib/auth/wallet";
import { decodeExecuteMetaTransaction } from "@shop/checkout/chain/metatx";
import { ERC721_ABI } from "@shop/checkout/chain/abi";
import { deployedOffChainMarketplaces, latestOffChainMarketplace } from "@shop/market/lib/contracts";
import { CHAIN } from "@shop/model/chain";
import { BOOK } from "@shop/payment/fixtures";
import { primeRemoteFlags } from "@dcl/one-ui/apps/shop/remote-flags";
import { relayedApproval } from "@dcl/one-ui/apps/shop/checkout/fakes";
import { createDemo, DemoShell, type DemoScenario } from "./demo";
import SettingsPage from "./SettingsPage";

const ACCOUNT = BOOK.buyer.toLowerCase();
const HELD = BOOK.collection.toLowerCase();
const SOLD = `0x${"5e".repeat(20)}`;
const MARKET = latestOffChainMarketplace(CHAIN.POLYGON).address.toLowerCase();
const SIGNATURE = `0x${"ab".repeat(64)}1b`;
const approvalKey = (contract: string, operator = MARKET, chain: number = CHAIN.POLYGON) => `${chain}:${contract}:${ACCOUNT}:${operator}`;

/** How many times each in-app signer signed, and what runs inside it before it answers. */
let signed: number;
let duringSignature: () => void;

beforeEach(() => {
  localStorage.clear();
  Object.assign(window, { __DCL_PUBLIC__: { magicApiKey: "pk_test" } });
  signed = 0;
  duringSignature = () => undefined;
  vi.stubGlobal("fetch", vi.fn(async (url: unknown) => {
    if (!String(url).endsWith("/internal/thirdweb-sign")) throw new Error(`unexpected fetch ${String(url)}`);
    signed += 1;
    duringSignature();
    return new Response(JSON.stringify({ signature: SIGNATURE }));
  }));
  magic.isLoggedIn.mockResolvedValue(true);
  magic.request.mockImplementation(async ({ method }: { method: string }) => {
    if (method === "eth_accounts") return [ACCOUNT];
    if (method !== "eth_signTypedData_v4") throw new Error(`unexpected ${method}`);
    signed += 1;
    duringSignature();
    return SIGNATURE;
  });
});

afterEach(() => {
  setThirdwebSession(null);
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  delete (window as { __DCL_PUBLIC__?: unknown }).__DCL_PUBLIC__;
});

let sessions = 0;
const withThirdweb = () => {
  recordSignIn(ACCOUNT, "managed");
  setThirdwebSession({ token: `example-session-${++sessions}`, address: ACCOUNT });
};
const withMagic = () => {
  recordSignIn(ACCOUNT, "managed");
  markMagicSession();
};
const signOut = () => {
  setThirdwebSession(null);
  localStorage.removeItem("dcl:auth:magic-session");
};

const sale = (contractAddress: string, type: string, network = "MATIC") => ({ id: `${type}-1`, itemId: "1", contractAddress, buyer: BOOK.creator, seller: ACCOUNT, price: "1", timestamp: 1, type, network, tokenId: "1", chainId: network === "MATIC" ? 137 : 1, txHash: "0x1" });

/** Counts the calls of what it watches, and the most there were at once. */
function busy() {
  let running = 0;
  const seen = {
    count: 0,
    most: 0,
    watch: <A extends unknown[], R>(ask: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
      seen.count += 1;
      seen.most = Math.max(seen.most, ++running);
      try {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return await ask(...args);
      } finally {
        running -= 1;
      }
    },
  };
  return seen;
}

/** The settings page of an email account that holds `HELD` and gave the Marketplace its permission over each of `granted`. */
function settings(opts: Partial<DemoScenario> & { granted?: string[]; onChain?: (chain: ReturnType<typeof createDemo>["chain"]) => void; before?: (demo: ReturnType<typeof createDemo>) => void; duringCheck?: () => void } = {}) {
  const { granted = [HELD], onChain, before, duringCheck, ...scenario } = opts;
  const demo = createDemo({
    session: "web2",
    ...scenario,
    handlers: { nfts: () => ({ data: [{ nft: { contractAddress: HELD, chainId: 137 } }], total: 1 }), sales: () => ({ data: [], total: 0 }), ...scenario.handlers },
  });
  for (const contract of granted) demo.chain.approvals.set(approvalKey(contract), true);
  onChain?.(demo.chain);
  before?.(demo);
  // Every collection asked about is one a Decentraland factory deployed.
  const check = managedTypedDataCheck(() => async () => `0x${"0".repeat(63)}1`);
  const provider = managedShopProvider(ACCOUNT, undefined, async (typed) => {
    duringCheck?.();
    await check(typed);
  });
  const methods: string[] = [];
  const signer = { gone: false };
  const signInAgain = vi.fn();
  const asked = { request: (r: Parameters<typeof provider.request>[0]) => (methods.push(r.method), provider.request(r)) };
  const relay = demo.services.fetchImpl!;
  // The relay's transaction takes effect: the permission is off once it is mined.
  demo.services.fetchImpl = (async (...args: Parameters<typeof fetch>) => {
    const res = await relay(...args);
    if (demo.relay.state.mode !== "refuse" && demo.relay.state.mode !== "down" && demo.relay.state.confirm === "success") for (const c of revoked(demo.relay.posts.filter((post) => !relayedApproval(post)))) demo.chain.approvals.set(approvalKey(c.contract, c.operator), c.approved);
    return res;
  }) as typeof fetch;
  const page = (
    <DemoShell demo={{ ...demo, host: { ...demo.host, provider: () => (signer.gone ? null : asked), onSwitchAccount: signInAgain } }} path="/shop/settings">
      <SettingsPage />
    </DemoShell>
  );
  const view = render(page);
  return { ...demo, methods, signer, signInAgain, view };
}

/** The permission each relayed call sets. */
function revoked(posts: unknown[]) {
  return posts.map((post) => {
    const [to, data] = (post as { transactionData: { params: [string, Hex] } }).transactionData.params;
    const call = decodeExecuteMetaTransaction("functionSignature", data)!;
    const { functionName, args } = decodeFunctionData({ abi: ERC721_ABI, data: call.functionData });
    return { contract: to.toLowerCase(), functionName, operator: String(args![0]).toLowerCase(), approved: args![1] as boolean };
  });
}

const sellingButton = (contract = HELD) => screen.findByRole("button", { name: new RegExp(`^Turn off All your items in ${contract.slice(0, 6)}.*Marketplace`, "i") });
const press = async (contract?: string) => {
  const toggle = await sellingButton(contract);
  await act(async () => fireEvent.click(toggle));
};
const gone = () => waitFor(() => expect(screen.queryByRole("heading", { name: "Your items" })).toBeNull());

describe.each([
  ["thirdweb", withThirdweb],
  ["Magic", withMagic],
])("the settings page of an email account signed in through %s", (_name, signIn) => {
  it("turns off exactly the permission pressed, through the relay, with the trading switch off", async () => {
    signIn();
    primeRemoteFlags({ "dapps-shop-email-trading": false });
    const demo = settings();
    await press();
    await gone();
    expect(revoked(demo.relay.posts)).toEqual([{ contract: HELD, functionName: "setApprovalForAll", operator: MARKET, approved: false }]);
    expect(signed).toBe(1);
    expect(demo.methods).not.toContain("eth_sendTransaction");
  });

  it.each([
    ["a sign-out", signOut, 0],
    // A revocation is signed on a plain request, which isn't held to the press: the new sign-in may sign it, for nothing.
    ["a new sign-in of the same account", signIn, 1],
  ])("hands the relay nothing after %s while the collection is checked", async (_case, change, signatures) => {
    signIn();
    const demo = settings({ duringCheck: change });
    await press();
    expect(await screen.findByRole("alert")).toHaveTextContent("Sign in again to turn this off. It's still on.");
    expect([signed, demo.relay.posts.length]).toEqual([signatures, 0]);
  });

  it.each([
    ["a sign-out", signOut],
    ["a new sign-in of the same account", signIn],
  ])("hands the relay nothing after %s while it is signed", async (_case, change) => {
    signIn();
    const demo = settings();
    duringSignature = change;
    await press();
    expect(await screen.findByRole("alert")).toHaveTextContent("Sign in again to turn this off. It's still on.");
    expect([signed, demo.relay.posts.length]).toEqual([1, 0]);
  });
});

describe("the settings page of an email account", () => {
  beforeEach(withThirdweb);

  it("asks to sign in again when Magic's session ended, though this browser still holds its sign-in", async () => {
    setThirdwebSession(null);
    withMagic();
    magic.isLoggedIn.mockResolvedValue(false);
    const demo = settings();
    await press();
    expect(await screen.findByRole("alert")).toHaveTextContent("Sign in again to turn this off. It's still on.");
    expect([signed, demo.relay.posts.length]).toEqual([0, 0]);
  });

  it("offers to sign in beside the reason, and turns nothing off by itself", async () => {
    const demo = settings();
    demo.signer.gone = true;
    await press();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Sign in again to turn this off. It's still on.");
    fireEvent.click(within(alert).getByRole("button", { name: "Sign in" }));
    expect(demo.signInAgain).toHaveBeenCalledTimes(1);
    expect([signed, demo.relay.posts.length]).toEqual([0, 0]);
  });

  it("doesn't blame the sign-in when the in-app wallet refuses the collection", async () => {
    const demo = settings({
      duringCheck: () => {
        throw new WalletError("not a collection", 4100);
      },
    });
    await press();
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't turn this off right now. Try again later. It's still on.");
    expect([signed, demo.relay.posts.length]).toEqual([0, 0]);
  });

  it("reads its sales one request at a time, so the server refuses none", async () => {
    const all = [...Array.from({ length: 650 }, () => sale(HELD, "order")), sale(SOLD, "order")];
    const reads = busy();
    settings({
      granted: [SOLD],
      handlers: {
        nfts: () => ({ data: [], total: 0 }),
        sales: ({ query }) => ({ data: all.slice(Number(query.get("skip") ?? 0), Number(query.get("skip") ?? 0) + 100), total: all.length }),
      },
      before: ({ services }) => {
        const market = services.client!.market;
        market.sales = reads.watch(market.sales.bind(market)) as typeof market.sales;
      },
    });
    expect(await sellingButton(SOLD)).not.toHaveAttribute("aria-disabled");
    expect([reads.count, reads.most]).toEqual([14, 1]);
  });

  it("asks the chain about many collections a few at a time", async () => {
    const collections = Array.from({ length: 60 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, "0")}`);
    const calls = busy();
    settings({
      granted: [SOLD],
      handlers: { nfts: () => ({ data: [...collections, SOLD].map((contractAddress) => ({ nft: { contractAddress, chainId: 137 } })), total: 61 }) },
      before: ({ services }) => {
        const reader = services.reader!;
        reader.call = calls.watch(reader.call.bind(reader));
      },
    });
    expect(await sellingButton(SOLD)).not.toHaveAttribute("aria-disabled");
    expect(calls.count).toBeGreaterThan(60);
    // The page's own few permissions are asked beside them.
    expect(calls.most).toBeLessThan(30);
  });

  it("can turn off everything on Polygon, and nothing on Ethereum, which it says", async () => {
    settings({
      handlers: { nfts: () => ({ data: [{ nft: { contractAddress: HELD, chainId: 137 } }, { nft: { contractAddress: SOLD, chainId: 1 } }], total: 2 }) },
      onChain: (chain) => {
        chain.approvals.set(approvalKey(SOLD, latestOffChainMarketplace(CHAIN.ETHEREUM).address.toLowerCase(), 1), true);
        chain.allowances.set(`137:${ACCOUNT}:${MARKET}`, 10n ** 18n);
      },
    });
    await waitFor(() => expect(screen.getAllByTestId("authorization")).toHaveLength(3));
    expect(screen.getAllByRole("button", { name: /^Turn off/ }).map((b) => b.getAttribute("aria-label")!.replace(/^Turn off /, "").split(",")[0])).toEqual(["Up to 1 MANA", expect.stringMatching(/^All your items in/)]);
    const ethereum = screen.getAllByTestId("authorization").find((row) => /on Ethereum/.test(row.textContent!))!;
    expect(ethereum).toHaveTextContent("An email account can't turn this off here.");
    expect(ethereum).not.toHaveTextContent(/network fee|If you turn it off/);
    expect(screen.getByText(/Turning one off on Polygon is free\.$/)).toBeInTheDocument();
    expect(screen.getByText(/can't be bought, but their listings aren't removed/)).toBeInTheDocument();
  });

  it("turns off the Marketplace's MANA through the relay", async () => {
    const demo = settings({ granted: [], onChain: (chain) => chain.allowances.set(`137:${ACCOUNT}:${MARKET}`, 10n ** 30n) });
    const button = await screen.findByRole("button", { name: /^Turn off Unlimited MANA, Decentraland Marketplace V3 on Polygon/i });
    await act(async () => fireEvent.click(button));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Your MANA" })).toBeNull());
    expect(demo.relay.posts.map(relayedApproval)).toEqual([{ owner: ACCOUNT, spender: MARKET, amount: 0n }]);
    expect(signed).toBe(1);
    expect(demo.methods).not.toContain("eth_sendTransaction");
  });

  it("lists the permission of a collection it sold from and no longer holds, and turns it off", async () => {
    const demo = settings({ granted: [SOLD], handlers: { nfts: () => ({ data: [], total: 0 }), sales: ({ query }) => (query.get("type") === "bid" ? { data: [sale(SOLD, "bid")], total: 1 } : { data: [], total: 0 }) } });
    await press(SOLD);
    await gone();
    expect(revoked(demo.relay.posts)).toEqual([expect.objectContaining({ contract: SOLD, approved: false })]);
    expect(demo.shop.log.filter((r) => r.name === "sales").map((r) => [r.query.get("seller"), r.query.get("type")]).sort()).toEqual([[ACCOUNT, "bid"], [ACCOUNT, "order"]]);
  });

  it.each([
    ["the items it holds", "nfts"],
    ["its sales", "sales"],
  ] as const)("finds a permission past the first 100 rows of %s, which is all the server gives at once", async (_rows, route) => {
    const other = { nfts: { nft: { contractAddress: HELD, chainId: 137 } }, sales: sale(HELD, "order") }[route];
    const last = { nfts: { nft: { contractAddress: SOLD, chainId: 137 } }, sales: sale(SOLD, "order") }[route];
    const all = [...Array.from({ length: 650 }, () => other), last];
    const paged = ({ query }: { query: URLSearchParams }) => {
      const skip = Number(query.get("skip") ?? 0);
      return { data: all.slice(skip, skip + Math.min(100, Number(query.get("first")))), total: all.length };
    };
    const demo = settings({ granted: [SOLD], handlers: { nfts: () => ({ data: [], total: 0 }), [route]: paged } });
    await press(SOLD);
    await gone();
    expect(revoked(demo.relay.posts)).toEqual([expect.objectContaining({ contract: SOLD, approved: false })]);
    expect(screen.queryByText(/may be missing here/)).toBeNull();
  });

  it("lists a collection it holds and sold from once, for each marketplace that has its permission", async () => {
    const older = deployedOffChainMarketplaces(CHAIN.POLYGON).find((m) => m.address.toLowerCase() !== MARKET)!.address.toLowerCase();
    settings({ handlers: { sales: ({ query }) => ({ data: [sale(HELD, query.get("type")!)], total: 1 }) }, onChain: (chain) => chain.approvals.set(approvalKey(HELD, older), true) });
    await waitFor(() => expect(screen.getAllByTestId("authorization")).toHaveLength(2));
  });

  it.each([
    ["its sales can't be read", { sales: () => ({ status: 503, body: { error: "down" } }) }, /We couldn\'t check all your permissions/],
    ["it holds more than the page reads", { nfts: () => ({ data: [{ nft: { contractAddress: HELD, chainId: 137 } }], total: 5000 }) }, /more items or sales than this page checks/],
    ["it sold more than the page reads", { sales: () => ({ data: [sale(SOLD, "order")], total: 5000 }) }, /more items or sales than this page checks/],
  ] as [string, DemoScenario["handlers"], RegExp][])("says that a permission may be missing when %s, and still lists the rest", async (_case, handlers, text) => {
    settings({ handlers });
    expect(await sellingButton()).not.toHaveAttribute("aria-disabled");
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it("doesn't say so when it read them all", async () => {
    settings();
    await sellingButton();
    expect(screen.queryByText(/may be missing here/)).toBeNull();
  });

  it("says it is still on when the relay refused and sent nothing, and asks again on the next press", async () => {
    const demo = settings({ relay: "refuse" });
    await press();
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't turn this off right now. Try again later. It's still on.");
    expect(screen.queryByText(/^Turned off/)).toBeNull();
    demo.relay.state.mode = "ok";
    await press();
    await gone();
    expect(demo.methods).not.toContain("eth_sendTransaction");
  });

  it("signs and sends nothing with the relay off, and says it is still on", async () => {
    vi.stubEnv("VITE_SHOP_GASLESS", "false");
    onTestFinished(() => void vi.unstubAllEnvs());
    const demo = settings();
    await press();
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't turn this off right now. Try again later. It's still on.");
    expect([signed, demo.relay.posts.length]).toEqual([0, 0]);
    // The in-app wallet isn't asked for anything, a transaction of its own included.
    expect(demo.methods).toEqual([]);
  });

  it("says when it is limited", async () => {
    const demo = settings({ relay: "refuse" });
    demo.relay.state.refuseBody = { code: "rate_limited" };
    demo.relay.state.refuseStatus = 429;
    await press();
    expect(await screen.findByRole("alert")).toHaveTextContent("Too many fee-free requests. Try again later. It's still on.");
  });

  it.each(["down", "unconfirmed", "limited"] as const)("doesn't claim either way when the relay may have sent it (%s)", async (how) => {
    const demo = settings({ relay: how === "down" ? "down" : how === "limited" ? "refuse" : "ok", confirm: how === "unconfirmed" ? "none" : "success" });
    if (how === "limited") Object.assign(demo.relay.state, { refuseEvidence: false, refuseStatus: 429, refuseBody: { code: "rate_limited" } });
    await press();
    await waitFor(() => expect(demo.relay.posts).toHaveLength(1));
    // The wait for its receipt runs out.
    if (how === "unconfirmed") vi.setSystemTime(Date.now() + 600_000);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("We couldn't tell whether this was turned off. Wait a few minutes, then reload this page to check.");
    expect(alert).not.toHaveTextContent("still on");
    expect(demo.methods).not.toContain("eth_sendTransaction");
    // One whose hash is known is looked for again before another is sent.
    expect((await sellingButton()).getAttribute("aria-disabled")).toBe(how === "unconfirmed" ? "true" : null);
    expect(screen.queryAllByRole("link", { name: /^View transaction/ })).toHaveLength(how === "unconfirmed" ? 1 : 0);
  });

  it("says it is still on when the network rejected it and the chain still has it, though it may land later", async () => {
    const demo = settings({ confirm: "reverted" });
    await press();
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't turn this off right now. Try again later. It's still on.");
    expect(demo.relay.posts).toHaveLength(1);
    // Its signature can still run: a later press that stops early doesn't say how it ended.
    demo.signer.gone = true;
    await press();
    expect(await screen.findByText(/We couldn't tell whether this was turned off\./)).toBeInTheDocument();
  });

  it("doesn't claim either way when the network rejected it and the chain can't be read", async () => {
    const demo = settings({
      confirm: "reverted",
      before: ({ services, relay }) => {
        const reader = services.reader!;
        const call = reader.call.bind(reader);
        reader.call = async (...args) => {
          if (relay.posts.length) throw new Error("down");
          return call(...args);
        };
      },
    });
    await press();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("We couldn't tell whether this was turned off. Wait a few minutes, then reload this page to check.");
    expect(alert).not.toHaveTextContent("still on");
    expect(demo.relay.posts).toHaveLength(1);
  });

  it("says nothing of a permission that is off though the network rejected this press, as when another one got there first", async () => {
    const demo = settings({ confirm: "reverted", before: ({ chain }) => (duringSignature = () => void chain.approvals.set(approvalKey(HELD), false)) });
    await press();
    await gone();
    expect(demo.relay.posts).toHaveLength(1);
    expect(screen.queryByText(/still on/)).toBeNull();
  });

  it("asks the chain after the relay didn't take what was signed, and drops the row of one that is off by then", async () => {
    const demo = settings({
      relay: "down",
      before: ({ chain }) => {
        duringSignature = () => void chain.approvals.set(approvalKey(HELD), false);
      },
    });
    await press();
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Turn off/ })).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
    expect([signed, demo.relay.posts.length]).toEqual([1, 1]);
  });

  it("drops the row of a permission the chain said is off, says nothing, and doesn't ask a second time", async () => {
    const IS_APPROVED_FOR_ALL = "0xe985e9c5";
    let reads = 0;
    const demo = settings({
      confirm: "reverted",
      before: ({ services, relay, chain }) => {
        duringSignature = () => void chain.approvals.set(approvalKey(HELD), false);
        const reader = services.reader!;
        const call = reader.call.bind(reader);
        reader.call = async (...args) => {
          if (relay.posts.length && JSON.stringify(args).includes(IS_APPROVED_FOR_ALL)) reads++;
          return call(...args);
        };
      },
    });
    await press();
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Turn off/ })).toBeNull());
    await act(async () => new Promise((done) => setTimeout(done, 100)));
    // A node behind the first answer would say it is on again.
    expect(reads).toBe(1);
    expect(screen.queryByRole("button", { name: /^Turn off/ })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(demo.relay.posts).toHaveLength(1);
  });

  it.each([
    ["the sign-in ended", () => setThirdwebSession(null)],
    ["the page has no in-app wallet", (demo: ReturnType<typeof settings>) => void (demo.signer.gone = true)],
  ])("doesn't say it is still on when an earlier press may yet turn it off and then %s", async (_case, end) => {
    const demo = settings({ relay: "down" });
    await press();
    const unknown = "We couldn't tell whether this was turned off. Wait a few minutes, then reload this page to check.";
    expect(await screen.findByRole("alert")).toHaveTextContent(unknown);
    // The next press stops before anything is signed.
    end(demo);
    await press();
    await waitFor(() => expect(screen.getByRole("button", { name: new RegExp(`^Turn off All your items in ${HELD.slice(0, 6)}`, "i") })).not.toHaveAttribute("aria-disabled"));
    expect(await screen.findByRole("alert")).toHaveTextContent(unknown);
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
    expect([signed, demo.relay.posts.length]).toEqual([1, 1]);
  });

  it("asks to sign in again when thirdweb no longer takes the session this browser holds", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "invalid session" }), { status: 401 })));
    const demo = settings();
    await press();
    expect(await screen.findByRole("alert")).toHaveTextContent("Sign in again to turn this off. It's still on.");
    expect(demo.relay.posts).toHaveLength(0);
  });

  describe("while it looks for permissions", () => {
    const LOOKING = "Checking your permissions…";
    const NOTHING = "Nothing is on for your MANA or the items you have.";
    const none = { nfts: () => ({ data: [], total: 0 }) };

    it("says it is checking, shows what it found, and doesn't say nothing is on", async () => {
      let end = () => {};
      const held = new Promise<void>((resolve) => (end = resolve));
      settings({
        granted: [SOLD],
        handlers: { ...none, sales: () => ({ data: [sale(SOLD, "order")], total: 1 }) },
        before: ({ services }) => {
          const market = services.client!.market;
          const nfts = market.nfts.bind(market);
          market.nfts = (async (...args: Parameters<typeof nfts>) => (await held, nfts(...args))) as typeof market.nfts;
        },
      });
      expect(screen.getByText(LOOKING)).toHaveAttribute("role", "status");
      expect(screen.queryByText(NOTHING)).toBeNull();
      expect(await sellingButton(SOLD)).not.toHaveAttribute("aria-disabled");
      expect(screen.getByText(LOOKING)).toBeInTheDocument();
      await act(async () => end());
      await waitFor(() => expect(screen.queryByText(LOOKING)).toBeNull());
      expect(screen.queryByText(NOTHING)).toBeNull();
    });

    it("says nothing is on once it checked them all and found nothing", async () => {
      settings({ granted: [] });
      expect(await screen.findByText(NOTHING)).toBeInTheDocument();
      expect(screen.queryByText(LOOKING)).toBeNull();
      expect(screen.queryByText(/may be missing here/)).toBeNull();
    });

    it("says only that it couldn't check them all when it ended so", async () => {
      settings({ granted: [], handlers: { ...none, sales: () => ({ status: 500, body: {} }) } });
      expect(await screen.findByText(/We couldn't check all your permissions/)).toBeInTheDocument();
      expect(screen.queryByText(LOOKING)).toBeNull();
      expect(screen.queryByText(NOTHING)).toBeNull();
    });
  });

  it("drops the row when the chain says it is off, though the relay's answer was lost", async () => {
    const demo = settings();
    demo.relay.state.mode = "fail-after-send";
    await press();
    await gone();
    expect(demo.relay.posts).toHaveLength(1);
  });
});
