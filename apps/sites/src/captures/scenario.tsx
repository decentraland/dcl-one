// One buy flow's world: the real Shop route in the web Shop frame, over the checkout's in-memory stand-ins (createDemo)
// and the catalogue fixtures, for one buyer. The page and the checkout share it: one router, one buyer, asset, chain,
// balances, offer and flags. Gates hold the wallet's prompts and the relay's answers until a step releases them, so the
// screens between are captured; what the flow sent, signed and got back is read from the stand-ins' own records.
import type { ReactNode } from "react";
import { decodeFunctionData, type Hex } from "viem";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setShopClient } from "@shop/api/document-client";
import { createShopClient } from "@shop/api/shop";
import type { ShopTransport } from "@shop/api/signer";
import { DEFAULT_LIST_ID } from "@shop/market/lib/favorites";
import { resetShopQueries } from "@shop/discovery/queryCache";
import type { OfferSource } from "@shop/checkout/offer-source";
import { BOOK } from "@shop/payment/fixtures";
import {
  COLLECTION_STORE_ABI,
  CREDITS_MANAGER_ABI,
  ERC20_ABI,
  ERC721_ABI,
  MARKETPLACE_ABI,
  NATIVE_META_TX_ABI,
  OFFCHAIN_META_TX_ABI,
} from "@shop/checkout/chain/abi";
import { primeRemoteFlags } from "@dcl/one-ui/apps/shop/remote-flags";
import type { ShopWalletHost } from "@dcl/one-ui/apps/shop/session";
import type { HostShopFlags } from "@dcl/one-ui/apps/shop/flags";
import { setShopChainReader } from "@/data/lib/shop/checkout/chain/rpc";
import type { OfferFetcher } from "@shop/cart/revalidate";
import { setRpcTransport } from "@/features/shop/market/lib/rpc";
import { LEGACY_MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { ShopProviders, ShopTopBar } from "@/routes/shop/host";
import ShopChromeHost from "@/routes/shop/frames/ShopChrome";
import { ItemDetailRoute } from "@/features/shop/detail/ItemDetail";
import { createDemo, type DemoScenario } from "@/features/shop/checkout/demo";
import { catalogTransport, type CatalogAnswers, type SessionKind } from "@/features/shop/discovery/fixtures";

export type BuyScenario = {
  session: SessionKind;
  /** The page the flow opens: an item (`/shop/item/<contract>/<item>`) or a token (`/shop/token/<contract>/<token>`). */
  entry: string;
  /** What the server quotes for the asset, as the page and the checkout ask it. */
  offers: OfferSource;
  /** What it quotes when the checkout asks again, if not the same (a price changed meanwhile, the item sold). */
  checked?: OfferSource;
  /** Catalogue answers over the fixtures' defaults. */
  catalog?: CatalogAnswers;
  /** MANA the buyer holds, by chain. */
  mana?: Partial<Record<137 | 1, bigint>>;
  /** The checkout's stand-ins: Credits balance, card switch, authorization, relay, receipts, the wallet's chain. */
  checkout?: Omit<DemoScenario, "session" | "lines" | "path" | "storage">;
  /** Gates held until a step releases them: each wallet prompt (signature or transaction), each relay answer. */
  holds?: ("wallet" | "relay")[];
  /** The `dapps` rollout flags the page reads as on (`dapps-shop-credits-mana-split`); every other one is off. */
  flags?: string[];
  /** What the host declares over the flags file (`window.__SHOP_FLAGS__`): the Marketplace's switch. */
  declared?: HostShopFlags;
  /** How each transaction the wallet sends itself ends on chain, in order (the relay's are `checkout.confirm`): mined, unless said. */
  mined?: ("success" | "reverted")[];
  /** The wallet refuses its first prompt, as a buyer pressing Reject. */
  declines?: boolean;
};

/**
 * A fake's transport that says so when it has no answer: the capture runner fails the step on a console error, so a read
 * the scenario forgot never passes as the page's own failure state.
 */
function loud(transport: ShopTransport, fake: string): ShopTransport {
  return async (request) => {
    const answer = await transport(request);
    // The fakes' own words for a request they have no answer for, as opposed to an answer a scenario gives (a 404 the
    // node means).
    if (/no fixture for|no fake for|not a Shop route/.test(answer.body)) {
      const { pathname } = new URL(request.url, "http://fake.invalid");
      console.error(`${fake} has no answer for ${request.method} ${pathname}`);
    }
    return answer;
  };
}

/** What the catalogue answers beyond the fixtures: nobody has saved the item, and the buyer has saved nothing. */
const PAGE_READS: CatalogAnswers = {
  "/v1/picks/stats": [],
  [`/v1/lists/${DEFAULT_LIST_ID}/picks`]: { results: [], total: 0 },
};

/** A gate: the n-th wait passes once the gate is released n times. */
function gate() {
  let released = 0;
  const waiting: { n: number; go: () => void }[] = [];
  let asked = 0;
  return {
    wait: () =>
      new Promise<void>((go) => {
        const n = ++asked;
        if (released >= n) go();
        else waiting.push({ n, go });
      }),
    release: () => {
      released++;
      for (const w of waiting.splice(0)) (w.n <= released ? w.go : () => waiting.push(w))();
    },
  };
}

const SIGNING = new Set(["eth_sendTransaction", "eth_signTypedData_v4", "personal_sign"]);

const CALLS = [LEGACY_MARKETPLACE_ABI, MARKETPLACE_ABI, CREDITS_MANAGER_ABI, COLLECTION_STORE_ABI, OFFCHAIN_META_TX_ABI, NATIVE_META_TX_ABI, ERC20_ABI, ERC721_ABI];
const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`.toLowerCase();

/**
 * Names a call as a reader of the effects knows it, through the meta-transaction and the Credits' external call to the
 * sale itself: `useCredits → buy 0x0000…c011 #7`, `approve 0x5701…`.
 */
function callName(data: string | undefined): string {
  if (!data || data === "0x") return "none";
  for (const abi of CALLS) {
    let call: { functionName: string; args?: readonly unknown[] };
    try {
      call = decodeFunctionData({ abi, data: data as Hex });
    } catch {
      continue;
    }
    const args = call.args ?? [];
    switch (call.functionName) {
      case "executeMetaTransaction":
        return callName(args[1] as string);
      case "useCredits": {
        const external = (args[0] as { externalCall: { selector: Hex; data: Hex } }).externalCall;
        return `useCredits → ${callName(external.selector + external.data.slice(2))}`;
      }
      case "executeOrder":
        return `executeOrder ${short(args[0] as string)} #${String(args[1])}`;
      case "buy":
        return (args[0] as { collection: string; ids: readonly bigint[] }[]).map((item) => `buy ${short(item.collection)} #${item.ids.join(",")}`).join(", ");
      case "accept":
      case "acceptWithCoupon":
        return `${call.functionName} ${(args[0] as { id?: string }[]).length} trade`;
      case "approve":
        return `approve ${short(args[0] as string)}`;
      default:
        return call.functionName;
    }
  }
  return data.slice(0, 10);
}

function Elsewhere() {
  const location = useLocation();
  return <p data-capture-elsewhere>{location.pathname}</p>;
}

/** Sets up `scenario` and gives the tree to mount, the gates, the host callbacks it called and what it did. */
export function buyWorld(scenario: BuyScenario) {
  resetShopQueries();
  primeRemoteFlags(Object.fromEntries((scenario.flags ?? []).map((flag) => [flag, true])));
  window.__SHOP_FLAGS__ = scenario.declared;
  const catalog = loud(catalogTransport("ok", { ...PAGE_READS, ...scenario.catalog }), "The catalogue");
  setShopClient(createShopClient({ base: "http://shop.test", mode: "canonical", transport: catalog, signer: null }));
  const demo = createDemo({ session: scenario.session, ...scenario.checkout });
  // The checkout's node, as createDemo builds it, over a transport that says what it has no answer for.
  const node = createShopClient({
    base: "https://node.test",
    mode: "canonical",
    transport: loud(demo.shop.transport, "The node"),
    signer: { address: BOOK.buyer, sign: async () => ({ "x-identity-auth-chain-0": "fake" }) },
  });
  setShopChainReader(demo.chain);
  for (const [chainId, wei] of Object.entries(scenario.mana ?? {}))
    demo.chain.manaBalances.set(`${chainId}:${BOOK.buyer.toLowerCase()}`, wei);

  const handoffs: string[] = [];
  const gates = { wallet: gate(), relay: gate() };
  const holds = new Set(scenario.holds ?? []);
  // The wallet's prompts are recorded and held where the stand-in answers them, so the page keeps the wallet it was given.
  const wallet = demo.wallet;
  const answer = wallet.request.bind(wallet);
  const prompted: string[] = [];
  if (scenario.declines) wallet.next = "reject";
  wallet.request = async (args) => {
    if (args.method === "wallet_switchEthereumChain") prompted.push(`switch to ${Number.parseInt((args.params?.[0] as { chainId: string }).chainId, 16)}`);
    if (!SIGNING.has(args.method)) return answer(args);
    const tx = args.params?.[0] as { to?: string; data?: Hex } | undefined;
    const chainId = wallet.chainId;
    prompted.push(args.method === "eth_sendTransaction" ? `send ${callName(tx?.data)} on ${chainId}` : `sign on ${chainId}`);
    if (holds.has("wallet")) await gates.wallet.wait();
    const result = await answer(args);
    if (args.method === "eth_sendTransaction" && tx?.data) mine(chainId, result as string, tx.data);
    return result;
  };
  // A transaction the wallet sent, as the chain mines it: its receipt, and an approval's allowance read back after it.
  let sends = 0;
  const mine = (chainId: number, hash: string, data: Hex) => {
    const status = scenario.mined?.[sends++] ?? "success";
    demo.chain.receipts.set(hash.toLowerCase(), status);
    if (status !== "success" || data.slice(0, 10) !== "0x095ea7b3") return;
    const { args } = decodeFunctionData({ abi: ERC20_ABI, data });
    demo.chain.allowances.set(`${chainId}:${wallet.account.toLowerCase()}:${String(args[0]).toLowerCase()}`, args[1] as bigint);
  };
  // The market's own reads (an order's allowance, its receipts) go to the same chain, never a public RPC.
  setRpcTransport(async (chainId, method, params) => {
    if (method === "eth_call") {
      const [{ to, data }] = params as [{ to: string; data: Hex }];
      try {
        return await demo.chain.call(chainId, to, data);
      } catch (error) {
        console.error(`The chain has no answer for ${data.slice(0, 10)} on ${to} (${chainId})`);
        throw error;
      }
    }
    if (method === "eth_getTransactionReceipt") {
      const receipt = await demo.chain.receipt(chainId, (params as [string])[0]);
      return receipt && { status: receipt.status === "success" ? "0x1" : "0x0", transactionHash: receipt.transactionHash };
    }
    console.error(`The chain has no answer for ${method} on ${chainId}`);
    throw new Error(`unsupported ${method}`);
  });
  const relayed = demo.services.fetchImpl!;
  const host: ShopWalletHost = {
    ...demo.host,
    onSignIn: () => void handoffs.push("host:sign-in"),
    onConnectWallet: () => void handoffs.push("host:connect-wallet"),
    onSwitchAccount: () => void handoffs.push("host:switch-account"),
  };
  const services = {
    ...demo.services,
    client: node,
    offerSource: scenario.offers,
    // The checkout prices the line with the same offers the page shows.
    fetchOffers: ((lines, signal) =>
      (scenario.checked ?? scenario.offers)(lines.map((line) => ({ key: line.id, asset: line.asset, listing: line.listing })), demo.session, signal)) satisfies OfferFetcher,
    fetchImpl: (async (url: string, init?: RequestInit) => {
      if (holds.has("relay")) await gates.relay.wait();
      return relayed(url, init);
    }) as typeof fetch,
    openExternal: (url: string) => {
      const parsed = new URL(url);
      handoffs.push(`${parsed.origin}${parsed.pathname}`);
    },
  };
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });

  const tree: ReactNode = (
    <QueryClientProvider client={queries}>
      <MemoryRouter initialEntries={[scenario.entry]}>
        <ShopProviders host={host} services={services as never}>
          <ShopChromeHost topbar={<ShopTopBar />}>
            <Routes>
              <Route path="/shop/item/:contractAddress/:itemId" element={<ItemDetailRoute />} />
              <Route path="/shop/token/:contractAddress/:tokenId" element={<ItemDetailRoute />} />
              <Route path="*" element={<Elsewhere />} />
            </Routes>
          </ShopChromeHost>
        </ShopProviders>
      </MemoryRouter>
    </QueryClientProvider>
  );

  return {
    node: tree,
    release: (name: string) => {
      if (name !== "wallet" && name !== "relay") throw new Error(`No gate ${name}`);
      gates[name].release();
    },
    handoffs: () => [...handoffs],
    /**
     * What the flow did, in order: what the wallet was asked to sign or send (and on which chain), what the relay was
     * given to send, the receipts the chain gave, and what the node was told (its writes; reads change nothing).
     */
    effects: () => ({
      wallet: prompted,
      relayed: demo.relay.posts.map((post) => callName((post as { transactionData?: { params?: [string, string] } })?.transactionData?.params?.[1])),
      receipts: [...demo.chain.receipts.values()],
      node: demo.shop.log.filter((request) => request.req.method !== "GET").map((request) => request.name),
    }),
  };
}
