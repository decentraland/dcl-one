import {
  erc20Abi, erc721Abi, isAddress, keccak256, maxUint256, parseAbi, parseEventLogs, zeroAddress, type Hex,
} from "viem";
import { cancellationKeys, contracts, one, same, type Asset, type Terms } from "./amoy-intent.mts";
import { cardCase, cutoff, limits, Refused, requireAmoy as need, type Action } from "./amoy-limits.mts";
import { gweiNow } from "./fees.mts";
import { checkSite } from "./target.mts";
import { mintsIn, saleIn } from "./chain.mts";
import type { ChainClient } from "./funding.mts";

export type Pins = Terms & {
  origin: string; commit: string; relay: Hex; code: Record<Asset, Hex>;
  manaWei: string; nativeWei: string; freeCents: number;
  store: boolean; market: boolean; operator: boolean;
  storeWei: string; marketWei: string;
};
export const digest = /^0x[\da-f]{64}$/;
export function validate(t: Pins, id: string, origin: string) {
  need(t.id === id && Object.hasOwn(limits, id) && t.origin === origin && new URL(origin).origin === origin &&
    origin.startsWith("https://") && /^[0-9a-f]{10,40}$/.test(t.commit), "site version or origin");
  const values = [t.account, t.other, t.relay, ...Object.values(contracts(t))];
  need(values.every(v => isAddress(v) && v !== zeroAddress) && new Set(values.map(v => v.toLowerCase())).size === values.length, "account or contract pins");
  const number = (v: unknown) => Number.isSafeInteger(v) && Number(v) >= 0;
  const uint = (v: unknown) => typeof v === "string" && /^(0|[1-9]\d{0,77})$/.test(v) && BigInt(v) <= maxUint256;
  need([t.marketIndex, t.signerIndex, t.otherIndex, t.freeCents].every(number) &&
    [t.store, t.market, t.operator].every(b => typeof b === "boolean") &&
    [t.manaWei, t.nativeWei, t.token, t.storeWei, t.marketWei].every(uint), "balance or permission pins");
  // An unlimited grant decreases with each spend. The flag describes the grant, the pin fixes every wei.
  const grant = (on: boolean, wei: string) => on ? BigInt(wei) > maxUint256 / 2n : wei === "0";
  need(grant(t.store, t.storeWei) && grant(t.market, t.marketWei), "allowance pins");
  need(BigInt(t.manaWei) >= BigInt(limits[id].mana) * one, "MANA balance");
  need(Object.keys(t.nonces).length === 5, "contract nonces");
  for (const asset of Object.keys(contracts(t)) as Asset[]) need(number(t.nonces[asset]) && digest.test(t.code[asset]), "contract pins for " + asset);
  need(Array.isArray(t.items) && t.items.length === (id.startsWith("UC-07") ? 2 : 1) &&
    t.items.every(v => uint(v) && BigInt(v) < 1n << 40n) && new Set(t.items).size === t.items.length, "item selection");
  if (id !== "UC-21f" && !["buy", "credits"].includes(limits[id].actions.at(-1)!))
    need(BigInt(t.token) > 0n && String(BigInt(t.token) >> 216n) === t.items[0], "token selection");
  if (["UC-14c", "UC-15c"].includes(id)) need(digest.test(t.orderHash), "listing hash");
  if (cardCase(id)) need(t.freeCents === 0, "Credits balance");
  if (id === "UC-04e" || id === "UC-01i") need(Object.values(t.nonces).every(n => n === 0), "initial contract nonces");
  if (id === "UC-04e") need(!t.store && !t.market && !t.operator && BigInt(t.manaWei) === 0n, "card account permissions or MANA balance");
  if (id === "UC-01i") need(!t.store && !t.market && !t.operator, "initial permissions");
  if (id === "UC-07h" || id === "UC-21f") need(t.store, "Store permission");
  if (id === "UC-11g") need(!t.market, "marketplace permission");
  if (id === "UC-16h" || id === "UC-17c") need(t.market, "marketplace permission");
  if (id === "UC-13f") need(!t.operator, "collection permission");
  if (["UC-14c", "UC-15c", "UC-18c"].includes(id)) need(t.operator, "collection permission");
  return t;
}

const abi = parseAbi([
  "function cancelledSignatures(bytes32) view returns (bool)",
  "function getNonce(address) view returns (uint256)",
  "function contractSignatureIndex() view returns (uint256)",
  "function signerSignatureIndex(address) view returns (uint256)",
]);
export function monitor(t: Pins, chain: ChainClient, maxGwei = 70, siteAt = checkSite, pause = async () => { await new Promise(resolve => setTimeout(resolve, 1000)); },
  options: { dry?: boolean; gas?: (price: bigint) => void } = {}) {
  const { account, relay, collection, other, id } = t;
  const c = contracts(t);
  const erc = { address: c.mana, abi: erc20Abi };
  const nft = { address: collection, abi: erc721Abi };
  let expectedOwner = ["UC-11g", "UC-16h", "UC-17c"].includes(id) ? other : account;
  const mints: string[] = [];
  let lastReceipt: bigint | undefined;
  let cancellation: { keys: Hex[]; block: bigint; hash: Hex } | undefined;
  async function canonical(blockNumber: bigint, expected: Hex) {
    const block = await chain.getBlock({ blockNumber });
    need(block.number === blockNumber && block.hash === expected, "receipt block changed");
  }
  async function cancelled(blockNumber?: bigint) {
    if (!cancellation) return;
    const { block, hash, keys } = cancellation;
    need(blockNumber === undefined || blockNumber >= block, "cancellation block unavailable");
    const flags = await Promise.all(keys.map(key => chain.readContract({ address: c.market, abi, functionName: "cancelledSignatures",
      args: [key], blockNumber })));
    need(flags.every(flag => typeof flag === "boolean") && flags.includes(true), "trade cancellation unconfirmed");
    await canonical(block, hash);
  }
  const initial = BigInt(t.manaWei);
  const readsFor = (block: bigint) => caughtUp(block, () => chain.getBlockNumber({ cacheTime: 0 }), pause);
  async function check(start = true, blockNumber?: bigint): Promise<void> {
    if (blockNumber === undefined && lastReceipt !== undefined) {
      const { head, verify } = await readsFor(lastReceipt);
      return verify(() => check(start, head));
    }
    const at = blockNumber === undefined ? {} : { blockNumber };
    const owner = (token: string) => chain.readContract({ ...at, ...nft, functionName: "ownerOf", args: [BigInt(token)] });
    const balance = (who: Hex) => chain.readContract({ ...at, ...erc, functionName: "balanceOf", args: [who] });
    const permission = (who: Hex, spender: Hex) => chain.readContract({ ...at, ...erc, functionName: "allowance", args: [who, spender] });
    const grant = (who: Hex) => chain.readContract({ ...at, ...nft, functionName: "isApprovedForAll", args: [who, c.market] });
    const index = (who: Hex) => chain.readContract({ ...at, address: c.market, abi, functionName: "signerSignatureIndex", args: [who] });
    if (start) {
      const site = await siteAt(t.origin);
      need(site.commit === t.commit && site.origin === t.origin, "site version");
      need(site.payTo?.toLowerCase() === relay.toLowerCase(), "relay address");
    }
    need(chain.chain.id === 80002 && await chain.getChainId() === 80002, "chain");
    if (start) {
      const [price, funds] = await Promise.all([chain.getGasPrice(), chain.getBalance({ address: relay, ...at })]);
      need(typeof price === "bigint" && price > 0n, "gas price");
      options.gas?.(price);
      if (!options.dry) need(price <= cutoff && await gweiNow(80002, chain) <= Math.min(70, maxGwei), "gas price");
      need(funds >= limits[id].forecast, "relay funds");
    }
    await cancelled(blockNumber);
    const [pending, mined, native, mana, store, market, operator, ci, si] = await Promise.all([
      chain.getTransactionCount({ address: account, blockTag: "pending" }), chain.getTransactionCount({ address: account, ...at }),
      chain.getBalance({ address: account, ...at }), balance(account), permission(account, c.store), permission(account, c.market),
      grant(account), chain.readContract({ ...at, address: c.market, abi, functionName: "contractSignatureIndex" }), index(account),
    ]);
    need(pending === 0 && mined === 0, "account nonce");
    need(native === BigInt(t.nativeWei), "native balance");
    need(mana === BigInt(t.manaWei), "MANA balance");
    need(store === BigInt(t.storeWei), "Store permission");
    need(market === BigInt(t.marketWei), "marketplace permission");
    need(operator === t.operator, "collection permission");
    need(ci === BigInt(t.marketIndex) && si === BigInt(t.signerIndex), "signature index");
    need(!await chain.getCode({ ...at, address: account }), "account code");
    if (id === "UC-20e") need(!await chain.getCode({ ...at, address: other }), "recipient code");
    await Promise.all((Object.keys(c) as Asset[]).map(async asset => {
      const address = c[asset];
      const [code, nonce] = await Promise.all([chain.getCode({ ...at, address }), chain.readContract({ ...at, address, abi, functionName: "getNonce", args: [account] })]);
      need(code && keccak256(code) === t.code[asset], "contract code for " + asset);
      need(nonce === BigInt(t.nonces[asset]), "contract nonce for " + asset);
    }));
    if (["buy", "credits"].includes(limits[id].actions.at(-1)!)) {
      for (const token of mints) need((await owner(token)).toLowerCase() === account.toLowerCase(), "token owner");
    } else if (id !== "UC-21f") need((await owner(t.token)).toLowerCase() === expectedOwner.toLowerCase(), "token owner");
    if (id === "UC-11g" || id === "UC-18c") {
      need(await index(other) === BigInt(t.otherIndex), "counterparty signature index");
      if (id === "UC-11g") need(await grant(other), "seller collection permission");
      if (id === "UC-18c" && expectedOwner === account) {
        need(await balance(other) >= one, "buyer MANA balance");
        need(await permission(other, c.market) >= one, "buyer marketplace permission");
      }
    }
  }

  // One failed answer from the endpoint says nothing about the transaction. Only this read is repeated, never the call.
  async function receiptOf(hash: Hex) {
    const end = performance.now() + 120_000;
    for (let tries = 60; ; tries--) {
      const left = end - performance.now();
      try { return await chain.waitForTransactionReceipt({ hash, timeout: Math.max(1, left), retryCount: 0 }); }
      catch (error) { if (tries <= 1 || end - performance.now() <= 1000) throw error; }
      await pause();
    }
  }

  return {
    check, mints,
    async receipt(hash: Hex, action: Action, asset: Asset, input: Hex, seen: () => void) {
      const r = await receiptOf(hash);
      seen();
      // Wait for the read node, never submit or repeat the call here.
      need(typeof r.blockNumber === "bigint" && digest.test(r.blockHash) && BigInt(r.blockHash) !== 0n, "receipt block");
      const { verify } = await readsFor(r.blockNumber);
      const tx = await verify(async () => {
        const found = await chain.getTransaction({ hash });
        // A node that is behind can have it without its block.
        if (found.blockNumber === null) throw Object.assign(new Error("still pending"), { name: "TransactionNotFoundError" });
        return found;
      });
      need(tx.blockNumber === r.blockNumber && tx.blockHash === r.blockHash, "transaction block");
      await verify(() => canonical(r.blockNumber, r.blockHash));
      need(r.transactionHash === hash && r.status === "success" && tx.hash === hash && tx.chainId === 80002 &&
        tx.input === input && tx.value === 0n && r.gasUsed > 0n && r.effectiveGasPrice > 0n);
      same(tx.from, relay);
      same(r.from, relay);
      same(r.to, c[asset]);
      same(tx.to, c[asset]);
      const moves = parseEventLogs({ abi: erc721Abi, eventName: "Transfer",
        logs: r.logs.filter(l => l.address.toLowerCase() === collection.toLowerCase()) });
      let mana = BigInt(t.manaWei);
      if (action === "buy" || action === "credits") {
        const minted = mintsIn([r], collection, account);
        same(minted.map(m => m.itemId).sort(), [...t.items].sort());
        need(moves.length === minted.length && new Set(minted.map(m => m.tokenId)).size === minted.length);
        mints.push(...minted.map(m => m.tokenId));
        const price = BigInt(limits[id].mana) * one;
        mana -= price;
        if (action === "buy") t.storeWei = String(BigInt(t.storeWei) - price);
      } else if (action === "accept" || action === "resale") {
        const buyer = action === "accept" ? other : account;
        const sale = saleIn([r], { contract: collection, tokenId: t.token }, expectedOwner, buyer, c.mana);
        need(moves.length === 1 && sale?.paid === one && sale.received > 0n && sale.received <= one);
        expectedOwner = buyer;
        mana += action === "accept" ? sale.received : -sale.paid;
        if (action === "resale") t.marketWei = String(BigInt(t.marketWei) - sale.paid);
      } else if (action === "transfer") {
        need(moves.length === 1 && String(moves[0].args.tokenId) === t.token);
        same(moves[0].args.from, account);
        same(moves[0].args.to, other);
        expectedOwner = other;
      } else need(!moves.length);
      t.manaWei = String(mana);
      if (action === "store" || action === "revoke") {
        t.store = action === "store";
        t.storeWei = t.store ? String(maxUint256) : "0";
      }
      if (action === "market") {
        t.market = true;
        t.marketWei = String(maxUint256);
      }
      if (action === "collection") t.operator = true;
      t.nonces[asset]++;
      if (action === "remove" || action === "withdraw") {
        need(asset === "market");
        cancellation = { keys: cancellationKeys(t, input), block: r.blockNumber, hash: r.blockHash };
      }
      await verify(() => check(false, r.blockNumber));
      await verify(() => canonical(r.blockNumber, r.blockHash));
      lastReceipt = r.blockNumber;
      return { status: "success", gas: String(r.gasUsed), costWei: String(r.gasUsed * r.effectiveGasPrice), manaSpentWei: String(initial - mana),
        nonces: { ...t.nonces }, tokensMoved: moves.length };
    },
  };
}

// A second node behind the same RPC endpoint can still lack the block or the transaction reported by the first, or not answer.
function missing(error: unknown) {
  for (let depth = 0; depth < 8 && error instanceof Error; depth++, error = error.cause) {
    if (error instanceof Refused) return false;
    if (["BlockNotFoundError", "TransactionNotFoundError", "HttpRequestError", "TimeoutError"].includes(error.name) ||
        /\b(?:unknown block|(?:header|block)(?: (?:number )?(?:0x[\da-f]+|\d+))? (?:not found|is not available))\b/i.test(error.message))
      return true;
  }
  return false;
}

export async function caughtUp(block: bigint, read: () => Promise<bigint>, pause: () => Promise<void>) {
  const end = performance.now() + 30_000;
  let pauses = 30;
  async function within<T>(probe: () => Promise<T>): Promise<T> {
    const left = end - performance.now();
    need(left > 0, "receipt block unavailable");
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Refused("receipt block unavailable")), left);
    });
    try { return await Promise.race([probe(), timeout]); }
    finally { clearTimeout(timer!); }
  }
  async function wait() {
    need(pauses-- > 0, "receipt block unavailable");
    await within(pause);
  }
  let head = await within(() => read().catch(() => -1n));
  while (head < block) {
    await wait();
    head = await within(() => read().catch(() => -1n));
  }
  async function verify<T>(state: () => Promise<T>) {
    for (;;) {
      try { return await within(state); }
      catch (error) {
        if (!missing(error)) throw error;
        await wait();
      }
    }
  }
  return { head, verify };
}
