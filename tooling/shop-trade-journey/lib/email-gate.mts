// The Shop builds a transaction for the email wallet and broadcasts the signed result itself.
// Check both requests. Only the exact bytes returned for one approved call can go to the configured node.
import { setTimeout as sleep } from "node:timers/promises";
import { readJson } from "./response.mts";
import { TransactionReceiptNotFoundError, erc20Abi, parseEther, verifyTypedData, decodeFunctionData, encodeFunctionData, isAddress, keccak256, parseGwei, parseTransaction, recoverTransactionAddress, serializeTransaction, toHex, type Hex } from "viem";
import type { APIResponse, BrowserContext, Page, Request, Route } from "playwright-core";
import { CLAIM, RENT, cancellation, listingPrices, listsRent, offerBudget, payableEmail, leftForPayment, nextCall, paymentGas, receiptCost } from "./email-budget.mts";
import { offerTerms, rentalTerms, saleTerms } from "./email-offer.mts";
import { dayRented, type RentalRun } from "./email-rental.mts";
import { askedOfWallet } from "./email.mts";
import type { EmailAudit } from "./email-funds.mts";
import type { ChainClient } from "./funding.mts";
import { CALLS } from "./asked.mts";
import { gweiLimit } from "./fees.mts";
import { SEPOLIA } from "./places.mts";
import { cappedGas, DEFAULT_RPC, READS, type TestnetWallet } from "./wallet.mts";
import { initiate, complete, loginExchange } from "./email-login.mts";
import { guarded } from "./browser.mts";

export const PREVIEW = "https://wearable-preview.decentraland.zone";

type Fields = Record<string, unknown>;
function fields(value: unknown): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
const only = (body: Fields, keys: string[]) => Object.keys(body).length === keys.length && keys.every(k => Object.hasOwn(body, k));
function quantity(value: unknown) {
  if (typeof value !== "string" || !/^0x[0-9a-f]{1,64}$/i.test(value) || toHex(BigInt(value)) !== value) throw new Error("invalid transaction quantity");
  return BigInt(value);
}
function bytes(value: unknown): Hex {
  if (typeof value !== "string" || !/^0x([0-9a-f]{2})+$/i.test(value)) throw new Error("invalid transaction bytes");
  return value as Hex;
}

export function checkedTransaction(body: unknown, nonce: number, budget: bigint) {
  if (!fields(body) || !only(body, ["transactionPayload"])) throw new Error("unknown signer request");
  const t = body.transactionPayload;
  if (!fields(t) || !only(t, ["type", "to", "chainId", "data", "gas", "nonce", "value", "maxFeePerGas", "maxPriorityFeePerGas"]) ||
      t.type !== 2 || t.chainId !== toHex(SEPOLIA.chain.id) || typeof t.to !== "string" || !isAddress(t.to) ||
      quantity(t.nonce) !== BigInt(nonce) || quantity(t.value) !== 0n) throw new Error("unexpected transaction fields");
  const gas = cappedGas(quantity(t.gas));
  const maxFeePerGas = quantity(t.maxFeePerGas);
  const maxPriorityFeePerGas = quantity(t.maxPriorityFeePerGas);
  if (!gas || !maxFeePerGas || maxFeePerGas > parseGwei(String(gweiLimit(SEPOLIA.chain.id))) ||
      maxPriorityFeePerGas > maxFeePerGas || gas * maxFeePerGas > budget) throw new Error("outside the gas budget");
  const data = bytes(t.data);
  const call = decodeFunctionData({ abi: CALLS, data });
  if (encodeFunctionData({ abi: CALLS, ...call } as never) !== data.toLowerCase()) throw new Error("unexpected call bytes");
  return { type: "eip1559" as const, to: t.to, chainId: SEPOLIA.chain.id, nonce, value: 0n, data, gas, maxFeePerGas, maxPriorityFeePerGas };
}

type Approval = ReturnType<typeof checkedTransaction>;
async function checkSignature(raw: Hex, tx: Approval, address: Hex) {
  const parsed = parseTransaction(raw);
  if (parsed.type !== "eip1559" || !parsed.r || !parsed.s || parsed.yParity === undefined ||
      serializeTransaction(tx, { r: parsed.r, s: parsed.s, yParity: parsed.yParity }) !== raw.toLowerCase() ||
      (await recoverTransactionAddress({ serializedTransaction: raw as never })).toLowerCase() !== address.toLowerCase())
    throw new Error("the signature does not match the approved transaction and sender");
}

export type EmailLimits = { audit?: EmailAudit; /** The rent of UC-30c, or its claim. */ rental?: RentalRun; caseId?: string; land?: string; mainnets?(): Promise<void>; chain?: ChainClient; clear?(): boolean; nonce: number; budget: bigint; pending(): Promise<number>; lag?: { ms: number; every: number } };
const oneDay: typeof rentalTerms = (body, address, land, price) => rentalTerms(body, address, land, price, ["1"]);
const listingTerms = (id = "") => id === RENT ? oneDay : listsRent(id) ? rentalTerms : saleTerms;
export function guardEmail(wallet: TestnetWallet, limits: EmailLimits) {
  let { nonce, budget } = limits;
  const prices = listingPrices(limits.caseId ?? "");
  const offer = limits.caseId === "UC-43h" || limits.caseId === "UC-27c" || !!prices;
  /** The listings of this run whose cancellation the chain has confirmed. */
  let ended = 0;
  const cancelMethod = listsRent(limits.caseId ?? "") ? "bumpAssetIndex" : "cancelSignature";
  const cancels = () => (prices?.length ?? 1) - ended;
  let busy = false;
  let closed = false;
  let signing = false;
  let trading = false;
  let cancelling = false;
  /** The calls sent in this run, in order. */
  const calls: string[] = [];
  let trade: { terms: ReturnType<typeof offerTerms> | ReturnType<typeof rentalTerms>; step: TestnetWallet["allows"]; signature: Hex; posted: boolean } | undefined;
  const reservations: { hash: Hex; cost: bigint; gas?: bigint }[] = limits.audit?.attempts ?? [];
  const ready = () => !closed && !signing && !trading && limits.clear?.() !== false;
  /** A node may be a block behind the one that answered the page. Only that is waited for, and never for long. */
  const { ms, every } = limits.lag ?? { ms: 20_000, every: 1_000 };
  async function receiptOf(chain: ChainClient, hash: Hex) {
    for (const until = Date.now() + ms;;) {
      try { return await chain.getTransactionReceipt({ hash }); }
      catch (error) { if (!(error instanceof TransactionReceiptNotFoundError) || Date.now() >= until) throw error; }
      await sleep(every);
    }
  }
  async function nonceMoved() {
    for (const until = Date.now() + ms;;) {
      const now = await limits.pending();
      if (now >= nonce || Date.now() >= until) return now !== nonce;
      await sleep(every);
    }
  }
  /** The account's own read may be a block behind the receipt that it waited for, or fail because another node is. */
  async function cancelledSale({ terms }: NonNullable<typeof trade>) {
    for (const until = Date.now() + ms;;) {
      const now = await terms.ended(limits.chain!).catch((error: Error) => {
        if (error.message === "email-sale-owner" || Date.now() >= until) throw error;
      });
      if (now === "bought" || now === "rented") throw new Error("email-listing-" + now);
      if (now === "cancelled") return;
      if (Date.now() >= until) throw new Error("email-offer-still-open");
      await sleep(every);
    }
  }
  /** B has sent its rent and nothing was taken down: the run ends with that rental, and no other. */
  async function rentedToB(rental: RentalRun, land: string) {
    const hash = rental.hash();
    if (!limits.chain || !trade?.posted || !hash || !rental.tenant) throw new Error("email-rent-unresolved");
    for (const until = Date.now() + ms;;) {
      try { return await dayRented(limits.chain, { hash, lessor: wallet.address, tenant: rental.tenant, land }); }
      catch (error) { if ((error as Error).message.startsWith("email-rent-") || Date.now() >= until) throw error; }
      await sleep(every);
    }
  }
  async function settled() {
    if (wallet.lost || reservations.length !== wallet.sent.length || wallet.submissions !== reservations.length) throw new Error("email-submission-missing");
    for (const [i, { hash, cost }] of reservations.entries()) {
      if (!limits.chain || hash !== wallet.sent[i]) throw new Error("email-submission-mismatch");
      receiptCost(await receiptOf(limits.chain, hash), hash, wallet.address, cost);
    }
  }
  let approved: { hash: Hex; tx: Approval; step: TestnetWallet["allows"] } | undefined;
  return {
    async finish() {
      closed = true;
      if (busy || signing || trading || approved) throw new Error("email-unresolved-signature");
      await settled();
      if (limits.caseId === RENT && limits.rental?.submitted() && !cancelling) {
        await rentedToB(limits.rental, limits.land!);
        if (limits.audit) delete limits.audit.listing;
      } else if (trade) {
        if (!limits.chain || !trade.posted || !cancelling) throw new Error("email-cancellation-missing");
        if (prices) await cancelledSale(trade);
        else if ("cancelled" in trade.terms) await trade.terms.cancelled(limits.chain, trade.signature);
        else throw new Error("email-cancellation-missing");
        if (limits.audit) { delete limits.audit.expires; delete limits.audit.listing; }
      }
    },
    /** Whether the run has sent the removal of its rental listing `id`, or the claim of that rental, which the page then asks about until it shows as closed. */
    removed: (id: string | undefined) => limits.caseId === CLAIM ? !!id && id === limits.rental?.listing && calls.includes("claim") :
      !!id && id === limits.audit?.listing?.id && !!trade?.posted && calls.includes("bumpAssetIndex"),
    async offer(body: Fields, sign: () => Promise<Hex>) {
      const step = wallet.allows;
      const chain = limits.chain;
      const again = prices && trade?.posted && cancelling && ended + 1 < prices.length;
      if (!offer || !step || busy || !ready() || approved || (trade && !again) || !chain ||
          wallet.holds || wallet.chainId() !== SEPOLIA.chain.id) throw new Error("email-offer-unexpected");
      busy = true;
      try {
        if (trade) {
          await settled();
          await cancelledSale(trade);
          if (limits.audit) delete limits.audit.listing;
          trade = undefined;
          cancelling = false;
          ended++;
        }
        const reserve = BigInt(cancels()) * cancellation;
        if (budget < reserve) throw new Error("email-offer-unexpected");
        const terms = prices ? listingTerms(limits.caseId)(body, wallet.address, limits.land, prices[ended]!) : offerTerms(body, wallet.address, limits.caseId!);
        const expected = JSON.stringify(body);
        await settled();
        if (!ready() || wallet.allows !== step) throw new Error("email-step-changed");
        await wallet.request(askedOfWallet(body), undefined, async () => {
          // The wallet has checked the exact asset and price and just reread the owner.
          if (!limits.mainnets) throw new Error("email-mainnets-required");
          await Promise.all([terms.current(chain), limits.mainnets()]);
          await offerBudget(chain, budget, "offer", undefined, limits.caseId, cancels());
          if (!ready() || wallet.allows !== step || wallet.holds || wallet.chainId() !== SEPOLIA.chain.id ||
              budget < reserve || JSON.stringify(body) !== expected) throw new Error("email-step-changed");
          trading = true;
          const { expires } = terms;
          if (limits.audit && prices) limits.audit.listing = { price: terms.price, expires, ...(terms.rent ? { rent: true as const } : {}), state: () => terms.ended(chain) };
          else if (limits.audit) limits.audit.expires = expires;
          const signature = bytes(await sign());
          if (!await verifyTypedData({ ...terms.data, signature, address: wallet.address } as never)) throw new Error("email-offer-invalid");
          trade = { signature, terms, step, posted: false };
          trading = false;
          return signature;
        });
        if (!trade || wallet.allows !== step || !ready()) throw new Error("email-step-changed");
      } finally { busy = false; }
    },
    publish(body: Fields) {
      if (busy || !ready() || wallet.holds || !trade || trade.posted || trade.step !== wallet.allows) throw new Error("email-offer-unexpected");
      trade.terms.publication(body, trade.signature);
      trade.posted = true;
    },
    async sign(body: unknown, sign: () => Promise<Hex>) {
      if (!ready() || busy || approved || !wallet.allows || wallet.chainId() !== SEPOLIA.chain.id) throw new Error("unexpected signature");
      busy = true;
      const step = wallet.allows;
      try {
        const cancel = offer && !!trade;
        const tx = checkedTransaction(body, nonce, budget - (offer && !wallet.holds ? BigInt(cancels() - Number(cancel)) * cancellation : 0n));
        if (!wallet.holds && limits.caseId) {
          const method = decodeFunctionData({ abi: CALLS, data: tx.data }).functionName;
          if (!payableEmail(limits.caseId) || cancelling || (cancel ? method !== cancelMethod :
              (offer ? reservations.length || method !== (prices ? "setApprovalForAll" : "approve") : reservations.length !== calls.length || !nextCall(limits.caseId, calls, method))))
            throw new Error("email-call-unexpected");
          // A permission is given only if its payment still fits: a case that stops between the two uses up its one try.
          const left = offer ? 0n : leftForPayment(limits.caseId, method, tx.maxFeePerGas);
          if (budget - tx.gas * tx.maxFeePerGas < left) throw new Error("email-payment-budget");
          if ((calls.length || method === "claim") && !offer && tx.gas > paymentGas(method)) throw new Error("email-payment-gas");
          await settled();
        }
        if (await nonceMoved() || wallet.allows !== step) throw new Error("the nonce or the step changed");
        await wallet.request({ method: "eth_sendTransaction", params: [{ ...tx, from: wallet.address }] }, undefined, async () => {
          if (limits.caseId) {
            if (!limits.mainnets) throw new Error("email-mainnets-required");
            await limits.mainnets();
            if (offer) {
              if (!limits.chain) throw new Error("email-chain-required");
              await offerBudget(limits.chain, budget, cancel ? "cancel" : "approve", tx, limits.caseId, cancels());
            }
            if (await nonceMoved()) throw new Error("email-nonce-changed");
          }
          if (!ready() || wallet.holds || wallet.allows !== step || wallet.chainId() !== SEPOLIA.chain.id) throw new Error("signing is disabled");
          signing = true;
          budget -= tx.gas * tx.maxFeePerGas;
          cancelling = cancel;
          const raw = bytes(await sign());
          await checkSignature(raw, tx, wallet.address);
          approved = { hash: keccak256(raw), tx, step };
          signing = false;
          return raw;
        });
      } finally {
        busy = false;
      }
    },
    async release(raw: Hex, submit: (raw: Hex) => Promise<unknown>) {
      const expected = approved;
      if (!ready() || busy || wallet.holds || !expected || expected.hash !== keccak256(raw)) throw new Error("no transaction approved");
      busy = true;
      try {
        await checkSignature(raw, expected.tx, wallet.address);
        if (await nonceMoved() || expected.step !== wallet.allows) throw new Error("the nonce or the step changed");
        if (!ready() || wallet.holds || wallet.chainId() !== SEPOLIA.chain.id) throw new Error("email-release-refused");
        approved = undefined;
        wallet.onDispatched?.(expected.hash, "wallet");
        reservations.push({ hash: expected.hash, cost: expected.tx.gas * expected.tx.maxFeePerGas, gas: expected.tx.gas });
        calls.push(decodeFunctionData({ abi: CALLS, data: expected.tx.data }).functionName);
        wallet.submissions++;
        nonce++;
        try {
          if (await submit(raw) !== expected.hash) throw new Error();
          wallet.sent.push(expected.hash);
          return expected.hash;
        } catch {
          wallet.lost++;
          throw new Error("the node did not confirm the submission");
        }
      } finally {
        busy = false;
      }
    },
  };
}

const ENCLAVE = "https://embedded-wallet.thirdweb.com/api/";
const ACCOUNTS = ENCLAVE + "2024-05-05/accounts";
const TRANSACTION = ENCLAVE + "v1/enclave-wallet/sign-transaction";
const FRAME = "https://embedded-wallet.thirdweb.com/sdk/2022-08-12/embedded-wallet";
const FACES = "/shop-api/v1/profiles/faces";

export async function sdkFrame(req: Request, page: Page, origin: string): Promise<boolean> {
  if (new URL(page.url()).origin !== origin || !req.isNavigationRequest() || req.resourceType() !== "document" ||
      req.frame().parentFrame() !== page.mainFrame()) return false;
  const clientId = await page.evaluate(() => (window as Window & { __DCL_PUBLIC__?: { thirdwebClientId?: string } }).__DCL_PUBLIC__?.thirdwebClientId);
  return typeof clientId === "string" && !!clientId.trim() && req.url() === FRAME + "?" + new URLSearchParams({ clientId });
}

class NeedsFrame extends Error {}
export function checkedAccount(body: unknown, address: Hex) {
  const first = fields(body) && Array.isArray(body.wallets) && body.wallets[0];
  if (fields(first) && first.type !== "enclave") throw new NeedsFrame("this account requires the blocked signing iframe");
  if (!fields(first) || first.type !== "enclave" || typeof first.address !== "string" || first.address.toLowerCase() !== address.toLowerCase())
    throw new Error("A is not the selected enclave wallet");
}
export function noRedirect(status: number) {
  if (status >= 300 && status < 400) throw new Error("the request was redirected");
}
function rpc(value: unknown): value is Fields & { method: string; params: unknown[] } {
  return fields(value) && only(value, ["id", "jsonrpc", "method", "params"]) && value.jsonrpc === "2.0" &&
    typeof value.method === "string" && Array.isArray(value.params);
}
// The Shop client uses /shop-api/v1. The item and profile lookups use the content API.
const OFFERS = ["UC-43h", "UC-27c", "UC-27e"];
const SALES = ["UC-26d", "UC-26e"];
const RENTALS = ["UC-28d", "UC-28e", "UC-30c", RENT];
const QUOTES = [CLAIM, ...OFFERS, ...SALES, ...RENTALS, "UC-25k", "UC-25j", "UC-27d", "UC-29f", "UC-31c"];
const documentPath = /^\/(?:shop(?:\/|$)|auth\/(?:login|quick-setup)$)/;
const reads = [
  /^\/(?:assets|fonts|images|locales|static)\/[\w./@-]+$/,
  /^\/(?:favicon\.ico|manifest\.webmanifest|__manifest|shop\.data|auth\/(?:login|quick-setup)\.data)$/,
  /^\/shop-api\/v[12]\/(?:accounts|assets|bids|categories|collections|contracts|creators|favorites|items|land|lists|nfts|orders|prices|profiles|rankings|rentals-listings|sales|stats|store|stores|tags|tokens|trades|wearables)(?:\/[\w.,:@-]+)*$/,
  /^\/(?:content\/(?:contents|entities)|lambdas\/(?:profiles|collections)|profiles|api\/(?:profiles|balances)|notifications\/notifications|credits\/credits|feature-flags|flags|v2\/(?:parcels|contracts|estates))(?:\/[\w.,:@-]+)*$/,
];
const shopReads = [
  /^\/shop-api\/v3\/catalog\/(?:item-listings|related|token-resale|items|creators|suggested)$/,
  /^\/shop-api\/v1\/(?:campaigns\/active|outfits|trades-mirror|picks\/stats)$/,
  /^\/shop-api\/v1\/reported-tokens\/\d+\/0x[\da-fA-F]{40}\/\d+$/,
  /^\/shop-api\/v1\/users\/0x[\da-fA-F]{40}\/credits$/,
  /^\/lambdas\/profile\/0x[\da-fA-F]{40}$/,
  /^\/v1\/tiles$/,
];
const shopImages = [
  /^\/profile-images\/entities\/[a-zA-Z0-9]{32,100}\/(?:face|body)\.png$/,
  /^\/api\/v1\/parcels\/-?\d+\/-?\d+\/map\.png$/,
];
const thumbnail = /^https:\/\/peer\.decentraland\.zone\/lambdas\/collections\/contents\/[a-zA-Z0-9]{32,100}\/thumbnail$/;
const rpcPaths = ["/rpc/sepolia", "/rpc/amoy", "/rpc/ethereum", "/rpc/polygon"];
export function requestKind(url: URL, origin: string, method: string, body: unknown, id = "", resource = "", dry = false) {
  if (url.pathname === FACES) {
    return url.href === origin + FACES && method === "POST" && fields(body) && only(body, ["ids"]) &&
      Array.isArray(body.ids) && body.ids.length > 0 && body.ids.length <= 100 &&
      body.ids.every(id => typeof id === "string" && isAddress(id, { strict: false })) ? "read" : "deny";
  }
  const login = id === "login";
  if (url.username || url.password || url.hash) return "deny";
  if (login && (url.href === initiate || url.href === complete)) return method === "OPTIONS" ? "preflight" : method === "POST" ? "auth" : "deny";
  if (!login && (url.href === ACCOUNTS || url.href === TRANSACTION)) {
    if (method === "OPTIONS") return "preflight";
    if (url.href === ACCOUNTS && method === "GET") return "account";
    if (url.href === TRANSACTION && method === "POST") return "sign";
    return "deny";
  }
  const same = url.origin === origin;
  const node = (same && !url.search && rpcPaths.includes(url.pathname)) || Object.values(DEFAULT_RPC).includes(url.href) || url.href === "https://ethereum-sepolia-rpc.publicnode.com/";
  if (method === "OPTIONS") return node ? "preflight" : "deny";
  if (method === "GET" || method === "HEAD") {
    if (method === "GET" && resource === "image" && thumbnail.test(url.href)) return "public";
    if (!same) return "deny";
    if (id === "amoy-relay" && method === "GET" &&
        (url.pathname === "/shop-api/v3/catalog/unified" || url.pathname === "/shop-api/v1/owners")) return "public";
    if (method === "GET" && (shopReads.some(r => r.test(url.pathname)) ||
        (resource === "image" && shopImages.some(r => r.test(url.pathname))))) return "public";
    if (documentPath.test(url.pathname) && method === "GET") return "page";
    return reads.some(r => r.test(url.pathname)) ? "public" : "deny";
  }
  if (login && url.href === origin + "/internal/thirdweb-sign" && method === "POST") return "challenge";
  if (!login && method === "PATCH" && (listsRent(id) || id === CLAIM) && refreshed(url, origin)) return "refresh";
  if (method !== "POST") return "deny";
  const batch = Array.isArray(body) ? body : [body];
  if (node && batch.length && batch.every(q => rpc(q) && [...READS, "eth_chainId", "net_version"].includes(q.method))) return "read";
  if (!login && node && rpc(body) && body.method === "eth_sendRawTransaction" && body.params.length === 1 && SEPOLIA.rpc.test(url.origin + url.pathname)) return "broadcast";
  if (same && url.href === origin + url.pathname && fields(body) && !("method" in body) && !("jsonrpc" in body)) {
    const quotes = id === "amoy-relay" || QUOTES.includes(id) || (dry && ["UC-33d", "UC-43f"].includes(id));
    if ((login || quotes) && url.pathname === "/content/entities/active" && Array.isArray(body.pointers)) return "read";
    if (quotes && url.pathname === "/shop-api/v1/purchase-offers" && Array.isArray(body.lines)) return "read";
    if ((OFFERS.includes(id) || SALES.includes(id)) && url.pathname === "/shop-api/v1/trades") return "trade";
    if (RENTALS.includes(id) && url.pathname === "/shop-api/v1/rentals-listings") return "rental";
  }
  if ([...OFFERS, ...SALES, ...RENTALS].includes(id) && url.href === origin + "/internal/thirdweb-sign" && fields(body) && body.kind === "typedData" && body.chainId === SEPOLIA.chain.id) return "typed";
  return "deny";
}

function forward(route: Route, body?: unknown) {
  return route.fetch({ maxRedirects: 0, maxRetries: 0, ...(body === undefined ? {} : { postData: JSON.stringify(body) }) });
}

async function fetchOnce(route: Route, body?: unknown): Promise<APIResponse> {
  const response = await forward(route, body);
  noRedirect(response.status());
  return response;
}
async function session(request: Request) {
  const headers = await request.allHeaders();
  const client = headers["x-client-id"];
  const auth = headers.authorization;
  if (!client || !auth?.startsWith("Bearer embedded-wallet-token:") || (headers["x-thirdweb-client-id"] ?? client) !== client) throw new Error("unknown wallet session");
  return JSON.stringify([client, auth]);
}

const mainnetNodes = new Set(["https://rpc.decentraland.org/mainnet", "https://rpc.decentraland.org/polygon", "https://ethereum-rpc.publicnode.com/"]);
/** The rental listing that the page asks the Shop to read from the chain again, by its ID. */
const refreshed = (url: URL, origin: string) =>
  url.href === origin + url.pathname ? /^\/shop-api\/v1\/rentals-listings\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/.exec(url.pathname)?.[1] : undefined;

export function refusedReadOnly(url: URL, method: string, body: unknown) {
  if (method === "GET" || method === "HEAD") {
    return !/(^|\.)(thirdweb\.(com|io)|magic\.link|magic\.auth)$/.test(url.hostname) &&
      !/(sign|send|transaction|wallet|relay|broadcast)/i.test(url.hostname + decodeURIComponent(url.pathname));
  }
  if (method !== "POST" || !mainnetNodes.has(url.href)) return false;
  const calls = Array.isArray(body) ? body : [body];
  return calls.length > 0 && calls.every(q => rpc(q) && [...READS, "eth_chainId", "net_version"].includes(q.method));
}

const simulated = new WeakSet<TestnetWallet>();
export function simulateOfferAllowance(wallet: TestnetWallet, gas: boolean) {
  if (gas || !wallet.holds || wallet.chainId() !== SEPOLIA.chain.id) throw new Error("email-simulation-refused");
  simulated.add(wallet);
}

// Answer only an already permitted RPC read by the main Shop page.
export function offerAllowance(wallet: TestnetWallet, caseId: string, query: unknown) {
  if (!simulated.has(wallet) || !wallet.holds || !["UC-43h", "UC-27c"].includes(caseId) ||
      !rpc(query) || query.method !== "eth_call") return;
  const [call] = query.params;
  const expected = encodeFunctionData({ abi: erc20Abi, functionName: "allowance", args: [wallet.address, SEPOLIA.marketplace] });
  if (!fields(call) || typeof call.to !== "string" || call.to.toLowerCase() !== SEPOLIA.mana.toLowerCase() ||
      typeof call.data !== "string" || call.data.toLowerCase() !== expected.toLowerCase()) return;
  return { jsonrpc: "2.0", id: query.id, result: toHex(parseEther("1"), { size: 32 }) };
}

export function emailDiagnostics() {
  return { aborted: [] as ("sdk-frame" | "avatar-preview" | "analytics" | "socket")[], denied: [] as string[], refused: [] as ReturnType<typeof refusedRead>[] };
}
type Diagnostics = ReturnType<typeof emailDiagnostics> & { /** What the login service answered last, or 0. */ loginStatus?: number };

// Arbitrary labels can themselves be credentials. Retain only public route words and known hosts.
const routeWords = new Set(("shop shop-api auth login quick-setup internal thirdweb-sign rpc ethereum polygon amoy sepolia " +
  "api sdk embedded-wallet enclave-wallet sign-transaction sign-message accounts event initiate complete " +
  "assets images fonts static locales manifest catalog unified collections contracts items nfts store stores " +
  "balances prices credits land orders bids sales trades purchase-offers rentals-listings tags profiles faces " +
  "notifications flags feature-flags settings preferences favorites lists wearables content contents entities " +
  "thumbnail picks campaigns suggested related token-resale item-listings outfits trades-mirror users reported-tokens mainnet tiles profile profile-images face.png body.png map.png " +
  "lambdas active tokens parcels estates status config account wallet wallets chain chains health version").split(" "));
export function refusedRead(url: URL, origin: string, method: string) {
  const known = ["api.thirdweb.com", "embedded-wallet.thirdweb.com", "c.thirdweb.com", "ethereum-sepolia-rpc.publicnode.com",
    ...Array.from(mainnetNodes, node => new URL(node).hostname), ...Object.values(DEFAULT_RPC).map(node => new URL(node).hostname)];
  const host = url.origin === origin ? "shop" : known.includes(url.hostname) ? url.hostname : "other";
  const path = "/" + url.pathname.split("/").filter(Boolean).slice(0, 10).map(word => routeWords.has(word) ? word : "…").join("/");
  return { method: ["GET", "HEAD", "OPTIONS", "POST", "PUT", "DELETE", "PATCH"].includes(method) ? method : "other", host, path };
}

export function emailHandlers() {
  const pending = new Set<Promise<void>>();
  return {
    async track(work: Promise<void>) {
      pending.add(work);
      try { await work; } finally { pending.delete(work); }
    },
    async drain() {
      while (pending.size) await Promise.all([...pending]);
    },
  };
}

export type EmailGuard = EmailLimits & { dry?: boolean; rpc: string; caseId: string; login?: string; beforeLogin?: (account: Hex, token: string) => Promise<void>; diagnostics?: Diagnostics };
export async function protectEmail(context: BrowserContext, page: Page, sites: string, wallet: TestnetWallet, cut: string[], limits: EmailGuard) {
  if (!wallet.holds && (!limits.mainnets || !limits.chain || !payableEmail(limits.caseId))) throw new Error("email-case-not-payable");
  const dry = limits.dry === true && wallet.holds;
  const gate = guardEmail(wallet, { ...limits, clear: () => !closing && !cut.length });
  const origin = new URL(sites).origin;
  let active: string | undefined;
  let framesOk = Promise.resolve(true);
  if (origin !== sites || !origin.startsWith("https://")) throw new Error("email-origin-invalid");
  const login = limits.login ? loginExchange(page, origin, wallet, limits.login, limits.beforeLogin) : undefined;
  const handlers = emailHandlers();
  let closed = false, closing = false;
  const handle = guarded(async route => {
    const req = route.request();
    const url = new URL(req.url());
    const method = req.method();
    const aborted = (code: Diagnostics["aborted"][number]) => {
      limits.diagnostics?.aborted.push(code);
      return route.abort();
    };
    let kind = "unknown";
    try {
      let body: unknown;
      if (method === "POST") {
        try { body = JSON.parse(req.postData() ?? "null"); } catch { body = null; }
      }
      kind = requestKind(url, origin, method, body, limits.caseId, req.resourceType(), dry);
      // Connection analytics are optional. Never forward the event or its preflight.
      if (req.url() === "https://c.thirdweb.com/event" && (method === "POST" || method === "OPTIONS") &&
          !req.isNavigationRequest() && req.resourceType() !== "document" &&
          req.frame() === page.mainFrame() && new URL(page.url()).origin === origin) return aborted("analytics");
      // The SDK starts a frame even for an enclave account. Never load it, and finish checking it before signing.
      if (method === "GET" && url.origin + url.pathname === FRAME) {
        const check = sdkFrame(req, page, origin).catch(() => false);
        framesOk = Promise.all([framesOk, check]).then(([prior, current]) => prior && current);
        if (await check) return aborted("sdk-frame");
        throw new Error();
      }
      // The 3D preview, and the one that the page falls back to without it. Neither ever loads.
      if (url.origin === PREVIEW || url.pathname === "/avatar-preview/") {
        const top = new URL(page.url());
        if (closed || method !== "GET" || (url.origin !== origin && url.origin !== PREVIEW) || url.username || url.password ||
            top.origin !== origin || !/^\/shop(?:\/|$)/.test(top.pathname) || req.resourceType() !== "document" ||
            !req.isNavigationRequest() || req.frame() === page.mainFrame() || req.frame().parentFrame() !== page.mainFrame()) throw new Error();
        if (dry) limits.diagnostics?.aborted.push("avatar-preview");
        return route.abort();
      }
      if (req.frame() !== page.mainFrame() || closed) throw new Error();
      const navigation = req.isNavigationRequest();
      if ((navigation || req.resourceType() === "document") && (kind !== "page" || !navigation)) throw new Error();
      if (page.url() === "about:blank" ? !navigation || url.href !== origin + "/shop/overview" : new URL(page.url()).origin !== origin) throw new Error();
      if (kind === "deny" && !navigation && refusedReadOnly(url, method, body)) {
        if (dry) limits.diagnostics?.refused.push(refusedRead(url, origin, method));
        return route.abort();
      }
      if (kind === "deny" || cut.length || !await framesOk) throw new Error();
      if (kind === "read" && SEPOLIA.rpc.test(url.origin + url.pathname)) {
        const answer = offerAllowance(wallet, limits.caseId, body);
        if (answer) return route.fulfill({ json: answer, headers: { "access-control-allow-origin": origin } });
      }
      if (kind === "page") {
        const response = await forward(route).catch(() => null);
        if (!response) {
          if (closing) return route.abort();
          throw new Error();
        }
        noRedirect(response.status());
        if (!response.ok()) throw new Error();
        try { await route.fulfill({ response }); }
        catch (error) { if (!closing) throw error; }
        return;
      }
      if (kind === "refresh" && (req.postData() !== null || !gate.removed(refreshed(url, origin)))) throw new Error();
      if (kind === "public" || kind === "preflight" || kind === "read" || kind === "refresh") {
        // Only a transport failure on an authorized read can end quietly. Redirects still cut.
        const response = await forward(route, body ?? undefined).catch(() => null);
        if (!response) return route.abort();
        noRedirect(response.status());
        return route.fulfill({ response });
      }
      // Await sensitive replies here so a lost response reaches the policy check before teardown.
      if (login && fields(body) && (kind === "auth" || kind === "challenge")) {
        let response: APIResponse | undefined;
        const send = async () => {
          if (cut.length || closed) throw new Error();
          if (kind === "auth" && limits.diagnostics) limits.diagnostics.loginStatus = 0;
          response = await fetchOnce(route, body);
          if (kind === "auth" && limits.diagnostics) limits.diagnostics.loginStatus = response.status();
          if (!response.ok() && kind === "challenge") console.error(`The site answered ${response.status()} to the login's request for a signature`);
          if (!response.ok() && kind === "auth") {
            // Whether a page could read this refusal: without the header it only sees a request that failed.
            const to = response.headers()["access-control-allow-origin"];
            console.error(`The login service answered ${response.status()}. It lets ${to === "*" || to === origin ? "the page" : to ? "another site" : "no page"} read that`);
          }
          if (!response.ok()) throw new Error();
          return url.href === initiate ? {} : await response.json() as Fields;
        };
        if (kind === "auth") await login.exchange(url.href, body, send);
        else await login.challenge(body, async () => bytes((await send()).signature));
        if (!response || cut.length) throw new Error();
        return await route.fulfill({ response });
      }
      if (login) throw new Error();
      if (kind === "account") {
        active = undefined;
        const id = await session(req);
        const response = await fetchOnce(route);
        if (!response.ok()) throw new Error();
        checkedAccount(await response.json(), wallet.address);
        active = id;
        return await route.fulfill({ response });
      }
      if (kind === "sign") {
        if (!active || await session(req) !== active) throw new Error();
        let response: APIResponse | undefined;
        const before = wallet.wanted.length;
        try {
          await gate.sign(body, async () => {
            response = await fetchOnce(route, body);
            if (!response.ok()) throw new Error();
            return bytes((await response.json()).signature);
          });
        } catch {
          if (wallet.holds && wallet.wanted.length === before + 1 && wallet.wanted[before]?.declined)
            return await route.fulfill({ status: 403, json: { error: "held before signing" } });
          throw new Error();
        }
        if (!response) throw new Error();
        return await route.fulfill({ response });
      }
      if (kind === "broadcast" && rpc(body)) {
        const result = await gate.release(bytes(body.params[0]), async (raw) => {
          const answer = await fetch(limits.rpc, {
            method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [raw] }),
          });
          return (await readJson(answer, "The broadcast failed")).result;
        });
        return await route.fulfill({ json: { jsonrpc: "2.0", id: body.id, result }, headers: { "access-control-allow-origin": origin } });
      }
      if ((kind === "trade" || kind === "rental") && fields(body)) {
        gate.publish(body);
        const response = await fetchOnce(route, body);
        if (!response.ok()) throw new Error();
        if (limits.audit) limits.audit.published = true;
        if (limits.audit?.listing) {
          const { listing } = limits.audit;
          listing.published = true;
          // Only to find it if it stays open: the page reads the answer by itself.
          const answer = await response.json().catch(() => null);
          const id = answer?.data?.id ?? answer?.id;
          if (typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id)) listing.id = id;
        }
        return await route.fulfill({ response });
      }
      if (kind === "typed" && fields(body)) {
        let response: APIResponse | undefined;
        if (wallet.holds) {
          if (["UC-43h", "UC-27c"].includes(limits.caseId)) {
            const step = wallet.allows;
            if (!limits.chain || !step || wallet.chainId() !== SEPOLIA.chain.id) throw new Error();
            await offerTerms(body, wallet.address, limits.caseId).current(limits.chain);
            if (wallet.allows !== step || cut.length) throw new Error();
          }
          const prices = listingPrices(limits.caseId);
          if (prices) {
            const step = wallet.allows;
            if (!limits.chain || !step || wallet.chainId() !== SEPOLIA.chain.id) throw new Error();
            const typed = body.typedData as { message?: { received?: { value?: unknown }[] } } | undefined;
            const price = prices.find(p => String(parseEther(p)) === typed?.message?.received?.[0]?.value);
            await listingTerms(limits.caseId)(body, wallet.address, limits.land, price ?? prices[0]!).current(limits.chain);
            if (wallet.allows !== step || cut.length) throw new Error();
          }
          const before = wallet.wanted.length;
          await wallet.request(askedOfWallet(body), undefined, async () => { throw new Error(); }).catch(() => {});
          if (wallet.wanted.length !== before + 1 || !wallet.wanted[before]?.declined) throw new Error();
          return await route.fulfill({ status: 403, json: { error: "held before signing" } });
        }
        await gate.offer(body, async () => {
          response = await fetchOnce(route, body);
          if (!response.ok()) throw new Error();
          return bytes((await response.json()).signature);
        });
        if (!response || cut.length) throw new Error();
        return await route.fulfill({ response });
      }
      throw new Error();
    } catch (e) {
      const code = e instanceof NeedsFrame ? "email-iframe-required" : "email-denied-" + kind;
      cut.push(code);
      limits.diagnostics?.denied.push(code);
      if (dry) limits.diagnostics?.refused.push(refusedRead(url, origin, method));
      return route.abort();
    }
  });
  await context.route("**/*", route => handlers.track(handle(route)));
  return Object.assign(async () => {
    closed = true;
    await handlers.drain();
    await gate.finish();
    login?.finish();
    if (cut.length) throw new Error("email-policy-violation");
  }, { closing: () => { closing = true; } });
}
