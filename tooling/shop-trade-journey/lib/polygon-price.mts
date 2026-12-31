import { encodeFunctionData, erc20Abi, erc721Abi, parseAbi, parseEther, type Hex } from "viem";
import { CALLS } from "./asked.mts";
import type { StepTools } from "./evidence.mts";
import { loopbackAnvil } from "./funding.mts";
import { AMOY } from "./places.mts";
import { orders } from "./polygon-local.mts";
import { PAGE_MS, type Context } from "./scenarios.mts";
import { buyButton, tokenRecord, tokenUrl, type Token } from "./shop.mts";

export const priceNotice = "On test networks the server doesn't sell old listings. The price is simulated and the server's price was not tested.";
type Order = Token & { seller: string; id: string; expiresAt: number; price: string };
type Line = {
  asset?: { chainId?: number; contract?: string; token?: { kind?: string; tokenId?: string } };
  listing?: { orderId?: string; tradeId?: string; rentalId?: string; name?: string; acquisition?: string };
  quantity?: number;
};

const book = parseAbi(["function orderByAssetId(address, uint256) view returns (bytes32, address, address, uint256, uint256)"]);
const same = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();

async function checkedOrder({ chain, b, sites }: Context, token: Token, expected: bigint): Promise<Order> {
  const address = token.contract as Hex, tokenId = BigInt(token.tokenId);
  const blockNumber = await chain.getBlockNumber({ cacheTime: 0 });
  const [record, holder, [id, seller, nft, price, expiry]] = await Promise.all([
    tokenRecord(sites, token),
    chain.readContract({ address, abi: erc721Abi, functionName: "ownerOf", args: [tokenId], blockNumber }),
    chain.readContract({ address: orders, abi: book, functionName: "orderByAssetId", args: [address, tokenId], blockNumber }),
  ]);
  const row = record?.order as (NonNullable<typeof record>["order"] & {
    id: string; owner: string; expiresAt: number; contractAddress: string; tokenId: string; chainId: number;
    marketplaceAddress: string; tradeId?: string;
  }) | null;
  if (!row || row.status !== "open" || row.tradeId || !same(row.marketplaceAddress, orders) || row.chainId !== AMOY.chain.id ||
      !same(row.contractAddress, address) || !same(nft, address) || row.tokenId !== token.tokenId || !same(row.id, id) || !BigInt(id) ||
      ![holder, record?.owner, row.owner, seller].every(who => same(who, b.address)) || price !== expected ||
      row.price !== String(price) || !Number.isSafeInteger(row.expiresAt) || BigInt(row.expiresAt) !== expiry * 1000n ||
      row.expiresAt <= Date.now()) throw new Error("B's local order and its owner, price or expiry no longer match the fork");
  return { ...token, seller: seller.toLowerCase(), id, price: row.price, expiresAt: row.expiresAt };
}

export function lineMismatch(order: Order, line: Line) {
  const asset = line?.asset, listing = line?.listing;
  if (asset?.chainId !== AMOY.chain.id) return "asset.chainId";
  if (!same(asset.contract, order.contract)) return "asset.contract";
  if (asset.token?.kind !== "token") return "asset.token.kind";
  if (asset.token.tokenId !== order.tokenId) return "asset.token.tokenId";
  if (!same(listing?.orderId, order.id)) return "listing.orderId";
  if (listing?.tradeId) return "listing.tradeId";
  if (listing?.rentalId) return "listing.rentalId";
  if (listing?.name) return "listing.name";
  if (listing?.acquisition && listing.acquisition !== "trade") return "listing.acquisition";
  if ((line.quantity ?? 1) !== 1) return "quantity";
}

export function refusalDetail(answer: unknown) {
  const line = answer as Record<string, unknown> | null;
  const show = (name: string) => {
    const field = line?.[name];
    if (typeof field !== "string") return "absent";
    return field.replace(/0x[\da-f]+|[\w+\/=.-]{48,}/gi, "[redacted]").replace(/\s+/g, " ").slice(0, 250);
  };
  return `error “${show("error")}”, source “${show("source")}”, message “${show("message")}”`;
}

export function quoteWallet(link: string | null, metadata: string | null, buyer: Hex) {
  if (link === null) return;
  const signer = JSON.parse(link);
  if (signer?.type !== "SIGNER" || !same(signer.payload, buyer) || JSON.parse(metadata ?? "{}")?.walletKind !== "web3")
    throw new Error("The quote does not name A's wallet");
  return buyer;
}

// As in mana/quote.rs, a failed estimate keeps the static order budget. Only the authenticated
// buyer gets an estimate and balances. These reads go to the fork, outside the page's overrides.
export async function localCosts(chain: Context["chain"], { call, amount }: { call: { to: Hex; data: Hex }; amount: string }, wallet?: Hex) {
  const price = await chain.getGasPrice();
  let estimate = 250000, source = "static", detail: string | null = null;
  let balances = null;
  if (wallet) {
    try {
      const result = await chain.request({ method: "eth_estimateGas", params: [{ from: wallet, ...call }] });
      const gas = Number(BigInt(result));
      if (!Number.isSafeInteger(gas) || gas <= 0) throw new Error("Invalid gas estimate");
      estimate = gas;
      source = "rpc";
    } catch (e) {
      const why = (e as { details?: string }).details;
      detail = why && /revert/i.test(why) ? "the call would revert as it stands (an allowance or balance short?): " + why :
        "the chain is unavailable: eth_estimateGas failed";
    }
    const token = { abi: erc20Abi, address: AMOY.mana };
    const position = await Promise.all([
      chain.readContract({ ...token, functionName: "balanceOf", args: [wallet] }),
      chain.getBalance({ address: wallet }),
      chain.readContract({ ...token, functionName: "allowance", args: [wallet, call.to] }),
    ]).catch(() => null);
    if (position) {
      const [mana, native, allowance] = position;
      const short = (need: bigint, have: bigint) => String(need > have ? need - have : 0n);
      balances = { wallet, mana: String(mana), native: String(native), allowance: String(allowance),
        manaShortfall: short(BigInt(amount), mana), nativeShortfall: short(price * BigInt(estimate), native) };
    } else detail ??= "the wallet's balances could not be read";
  }
  return { balances, gas: { estimate, source, detail, gasPriceWei: String(price), feeWei: String(price * BigInt(estimate)) } };
}

// mana/facts.rs resolves the order id. The wire exposes the seller and expiry through verify.rs checks.
export function oldPriceLine(order: Order, line: Line, answer: unknown, index: number, quotedAt: number) {
  const error = answer as Record<string, unknown> | null;
  if (lineMismatch(order, line) || !Number.isSafeInteger(quotedAt) || quotedAt >= order.expiresAt ||
      error?.index !== index || error.error !== "Bad Request" ||
      error.message !== "the chain has no legacy marketplace" || Object.keys(error).length !== 3) return;
  const { contract, tokenId, price: amount } = order;
  const chainId = AMOY.chain.id;
  const asset = { chainId, contract, token: { kind: "token", tokenId } };
  const data = encodeFunctionData({ abi: CALLS, functionName: "executeOrder", args: [contract as Hex, BigInt(tokenId), BigInt(amount)] });
  const pass = (name: string, detail: string) => ({ name, ok: true, detail });
  const checks = [pass("open", ""), pass("notExpired", "expires at " + order.expiresAt),
    pass("venue", orders), pass("sellerOwnsToken", order.seller + " holds the token")];
  return {
    asset, kind: "other", sale: "secondary", bundle: false, available: null, unavailable: [], quotedAt,
    eligibility: { allowed: ["mana"], default: "mana", reasons: ["secondarySale", "notDecentralandItem"], guidance: null },
    quotes: [{ method: "mana", amount }],
    settlement: [{ method: "mana", key: { method: "mana", chainId, contract: orders, call: { kind: "one", asset } } }],
    mana: {
      chainId, venue: orders, token: AMOY.mana, amount, nativeGasRequired: true, approval: null,
      allowance: { token: AMOY.mana, spender: orders, amount }, call: { to: orders, data },
      checks, executable: checks.every(c => c.ok !== false), freshness: { source: "nft-index", ready: true, verdict: "open" }, fingerprint: null,
    },
  };
}

export async function watchOldOrder(c: Context, id: "11k" | "11l" | "11m" | "11n" | "11o" | "11p" | "11q", token: Token) {
  const feeChoice = ["11k", "11l", "11m", "11n"].includes(id);
  if ((!feeChoice && !["11o", "11p", "11q"].includes(id)) || c.gas || !/^https:\/\/127\.0\.0\.1(:\d+)?$/.test(c.sites) ||
      !await loopbackAnvil(c.chain, AMOY.chain.id)) throw new Error("The old order price requires the local Shop and Amoy fork without gas");
  const order = await checkedOrder(c, token, parseEther(id === "11l" || id === "11n" ? "0.5" : "1"));
  const page = c.a.page;
  type Visit = { step: StepTools; result?: "priced" | "refused"; reason?: string };
  let active: Visit | undefined;
  await page.route(c.sites + "/shop-api/v1/purchase-offers", async route => {
    const req = route.request();
    if (req.method() !== "POST") return route.fallback();
    const visit = active;
    if (!visit) return route.fallback();
    const lines: Line[] = req.postDataJSON()?.lines;
    if (!Array.isArray(lines)) return route.fallback();
    const misses = lines.map(line => lineMismatch(order, line));
    const i = misses.indexOf(undefined);
    if (i < 0 || misses.lastIndexOf(undefined) !== i) {
      visit.reason = i < 0 ? "Different purchase line fields: " + misses.join(", ") : "Duplicate lines for B's order";
      return route.fallback();
    }
    const response = await route.fetch({ maxRedirects: 0 });
    const body = await response.json().catch(() => null);
    const refuse = async (why: string) => {
      if (feeChoice) c.a.cut.push("The server did not give the expected old order refusal");
      await route.fulfill({ response });
      visit.reason = why;
      visit.result = "refused";
    };
    if (response.status() !== 200 || !Array.isArray(body?.offers) || body.offers.length !== lines.length)
      return refuse("HTTP " + response.status() + ". " + refusalDetail(body?.offers?.[i] ?? body));
    const answer = body.offers[i];
    const replacement = oldPriceLine(order, lines[i]!, answer, i, body.quotedAt);
    if (replacement) {
      try {
        const wallet = quoteWallet(await req.headerValue("x-identity-auth-chain-0"), await req.headerValue("x-identity-metadata"), c.a.address);
        const costs = await localCosts(c.chain, replacement.mana, wallet);
        const guidance = wallet ? null : { chainId: AMOY.chain.id, nativeGasRequired: true, account: null };
        body.offers[i] = { ...replacement, eligibility: { ...replacement.eligibility, guidance }, mana: { ...replacement.mana, ...costs } };
      } catch {
        return refuse("Could not verify the local wallet or read gas. " + refusalDetail(answer));
      }
      await route.fulfill({ response, json: body });
      visit.step.note("The Shop replied “the chain has no legacy marketplace”. " + priceNotice);
    } else if (!feeChoice && Array.isArray(answer?.quotes) && answer.quotes.some((q: { method: string; amount: string }) => q?.method === "mana" && q.amount === order.price)) {
      await route.fulfill({ response });
      visit.step.note("The Shop supplied B's real price of 1 MANA. Used it unchanged.");
    } else return refuse("No matching price for B's order. " + refusalDetail(answer));
    visit.result = "priced";
  });
  return async (step: StepTools) => {
    const visit: Visit = { step };
    active = visit;
    await page.goto(tokenUrl(c.sites, token));
    const result = await step.wait("the Shop's answer for B's order", async () => visit.result, PAGE_MS)
      .catch(error => { throw visit.reason ? new Error(visit.reason) : error; });
    if (result === "refused") throw new Error(visit.reason);
    await step.wait("Buy with MANA to be enabled", async () => {
      const buy = buyButton(page);
      return await buy.isVisible() && await buy.isEnabled() ? true : undefined;
    }, PAGE_MS);
    await buyButton(page).click({ timeout: PAGE_MS });
  };
}
